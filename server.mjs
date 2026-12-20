import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { browseComparisons, enrichComparisonPage, fetchPoster, fetchSeasonEpisodes, listComparisons, pageComparisons, stopMediaRequests } from './media.mjs';
import { ComparisonIndex } from './comparison-index.mjs';
const root = await fs.realpath(process.env.COMPARISON_ROOT || '/data/comparisons');
const html = await fs.readFile(new URL('./index.html', import.meta.url));
const settingsFile = path.join(root,'.viewer-settings.json');
const hour = 3600000;
let stopping=false;
const guidRE = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|[a-f0-9]{32})$/i;
function validSegment(part) {
  return part && part !== '.' && part !== '..' &&
    Buffer.byteLength(part,'utf8') <= 255 && !/[\\\x00-\x1f<>:"|?*]/.test(part);
}
function jobLeaf(name) {
  if (guidRE.test(name)) return true;
  const cut = name.lastIndexOf(' -- ');
  const suffix = name.slice(cut + 4);
  return cut > 0 && (guidRE.test(suffix) || /^[a-f0-9]{8}$/i.test(suffix));
}
function validId(id) {
  if(typeof id !== 'string' || Buffer.byteLength(id,'utf8') > 4000) return false;
  const parts = id.split('/');
  return parts.every(validSegment) && jobLeaf(parts[parts.length-1]);
}
const imageRE = /^(original|encoded)-[1-9][0-9]*\.png$/;
async function safeFile(id, name) {
  if (!validId(id)) throw new Error('Invalid comparison ID');
  const file = await fs.realpath(path.join(root,id,name));
  if (!file.startsWith(root + path.sep)) throw new Error('Invalid comparison path');
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('Not a file');
  return {file, stat};
}
async function manifest(id, source) {
  const {file, stat}=source||await safeFile(id,'manifest.json');
  if (stat.size > 256 * 1024) throw new Error('Manifest too large');
  const m=JSON.parse(await fs.readFile(file,'utf8'));
  if (!Array.isArray(m.samples) || !m.samples.length) throw new Error('Invalid manifest');
  return {...m,id};
}
async function indexedManifest(id){
  const source=await safeFile(id,'manifest.json');
  if(source.file!==path.join(root,id,'manifest.json'))throw new Error('Noncanonical comparison manifest');
  return manifest(id,source);
}
const comparisonIndex=new ComparisonIndex(root,path.resolve(process.env.COMPARISON_DB||path.join(root,'.viewer-index.sqlite')),
  {validSegment,validId,readManifest:indexedManifest});
const hasSavedIndex=comparisonIndex.size>0;
const startupScan=comparisonIndex.start().catch(()=>{});
const indexReady=hasSavedIndex?Promise.resolve():startupScan;
function pageNumber(value,fallback,max){
  const number=value===null?fallback:Number(value);
  return Number.isSafeInteger(number)&&number>=0?Math.min(number,max):fallback;
}
const defaults={enabled:false,retentionHours:720};
function validateSettings(s) {
  if(typeof s?.enabled!=='boolean' || !Number.isInteger(s.retentionHours) ||
      s.retentionHours<1 || s.retentionHours>876000) throw new Error('Retention must be between 1 and 876000 whole hours');
  return {enabled:s.enabled,retentionHours:s.retentionHours};
}
let settings={...defaults},lastPrune=null,settingsWarning='';
try {
  const stat=await fs.lstat(settingsFile);
  if(!stat.isFile()||stat.size>16384) throw new Error('Invalid settings file');
  settings=validateSettings(JSON.parse(await fs.readFile(settingsFile,'utf8')));
} catch(e) {
  if(e.code!=='ENOENT') {
    settingsWarning='Could not read saved retention settings: automatic pruning is disabled until valid settings are saved.';
    console.warn(settingsWarning,e.message);
  }
}
async function saveSettings(value) {
  const next=validateSettings(value);
  const temp=path.join(root,'.viewer-settings-'+randomUUID()+'.tmp');
  try {
    await fs.writeFile(temp,JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600});
    await fs.rename(temp,settingsFile);
  } catch(e) {
    await fs.unlink(temp).catch(()=>{});
    throw e;
  }
  settings=next;
  settingsWarning='';
  return settings;
}
// All jobs are published by FileFlows only after manifest.json is written.
// Never delete an arbitrary directory, symlink, parent directory or media file.
async function deleteJob(id) {
  if(!validId(id)) throw new Error('Invalid comparison ID');
  const directory=path.resolve(root,id);
  if(!directory.startsWith(root+path.sep) || await fs.realpath(directory)!==directory)
    throw new Error('Refusing noncanonical or symlinked comparison path');
  const entries=await fs.readdir(directory,{withFileTypes:true});
  if(!entries.some(e=>e.name==='manifest.json'&&e.isFile()))
    throw new Error('No completed comparison manifest');
  if(entries.some(e=>!e.isFile() || (e.name!=='manifest.json' && !imageRE.test(e.name))))
    throw new Error('Unexpected files or subdirectories; refusing to delete');
  const m=await manifest(id);
  if(!m.samples.every(s=>imageRE.test(s.original||'')&&imageRE.test(s.encoded||'')))
    throw new Error('Invalid manifest image names');
  for(const e of entries) {
    if(e.name==='manifest.json') continue;
    await fs.unlink(path.join(directory,e.name));
  }
  await fs.unlink(path.join(directory,'manifest.json'));
  await comparisonIndex.remove(id);
  // rmdir, not recursive rm: any unexpected new content is preserved.
  await fs.rmdir(directory);
}
function oldEnough(job,cutoff) {
  if(typeof job.created!=='string') return false;
  const when=Date.parse(job.created);
  return Number.isFinite(when) && when<cutoff;
}
async function previewPrune(retentionHours=settings.retentionHours) {
  const cutoff=Date.now()-retentionHours*hour;
  await indexReady;
  const candidates=comparisonIndex.olderThan(cutoff);
  return {candidates,cutoff:new Date(cutoff).toISOString(),retentionHours};
}
async function prune(reason) {
  const plan=await previewPrune();
  let deleted=0,failed=0;
  const errors=[];
  for(const j of plan.candidates) {
    if(stopping) break;
    try {
      // Recheck current age before deleting.
      const current=await manifest(j.id);
      if(stopping) break;
      if(!oldEnough(current,Date.parse(plan.cutoff))) continue;
      await deleteJob(j.id);
      deleted++;
    } catch(e) {
      failed++;
      if(errors.length<10) errors.push({id:j.id,error:e.message});
      console.warn('Prune skipped',j.id,e.message);
    }
  }
  lastPrune={reason,at:new Date().toISOString(),cutoff:plan.cutoff,deleted,failed,errors};
  console.log('Prune',reason,'deleted',deleted,'failed',failed);
  return lastPrune;
}
// Serialize manual deletion, pruning, and setting changes within this process.
let mutationQueue=Promise.resolve();
function mutate(task) {
  const next=mutationQueue.then(task);
  mutationQueue=next.catch(()=>{});
  return next;
}
function automaticPrune() {
  if(stopping||!settings.enabled)return;
  mutate(async()=>{if(!stopping&&settings.enabled)await prune('automatic')}).catch(e=>console.error('Automatic prune error',e.message));
}
const headers = {
  'X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy':'no-referrer',
  'Cache-Control':'no-store'
};
function send(res,status,type,data,extra={}) {
  res.writeHead(status,{...headers,'Content-Type':type,...extra});
  res.end(data);
}
const json=(res,status,data)=>send(res,status,'application/json; charset=utf-8',JSON.stringify(data));
// No cross-origin mutation: custom header requires a preflight cross-origin,
// which is not supported. Check browser Origin/Fetch Metadata as well.
function allowedMutation(req) {
  if(req.headers['x-comparison-request']!=='1' ||
      !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'') ||
      req.headers['sec-fetch-site']==='cross-site') return false;
  try {
    if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host) return false;
  } catch { return false; }
  return true;
}
async function requestJson(req) {
  const chunks=[];let size=0;
  for await(const chunk of req) {
    size+=chunk.length;
    if(size>16384) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const server=http.createServer(async(req,res)=>{
  const socket=req.socket;
  res.once('finish',()=>{
    if(stopping&&!socket.writableEnded) socket.end();
  });
  try {
    if(stopping) return send(res,503,'text/plain','Viewer is shutting down',{'Connection':'close'});
    const {pathname:p,searchParams:params}=new URL(req.url,'http://localhost');
    if(req.method==='POST') {
      if(!allowedMutation(req)) return json(res,403,{error:'Mutation requires a same-origin JSON request'});
      let body;
      try { body=await requestJson(req); }
      catch { return json(res,400,{error:'Invalid request body'}); }
      if(stopping) return send(res,503,'text/plain','Viewer is shutting down',{'Connection':'close'});
      try {
        if(p==='/api/settings') return json(res,200,await mutate(()=>saveSettings(body)));
        if(p==='/api/delete') {
          await mutate(()=>deleteJob(body?.id));
          return json(res,200,{deleted:true});
        }
        if(p==='/api/prune') {
          if(body?.confirm!==true) return json(res,400,{error:'Explicit confirmation required'});
          const result=await mutate(async()=>{
            if(body.retentionHours!==settings.retentionHours) throw new Error('Retention changed; refresh the preview');
            return prune('manual');
          });
          return json(res,200,result);
        }
        return json(res,404,{error:'Not found'});
      } catch(e) {
        console.warn('Mutation failed',e.message);
        return json(res,400,{error:e.message});
      }
    }
    if(req.method!=='GET') return json(res,405,{error:'Method not allowed'});
    if(p==='/') return send(res,200,'text/html; charset=utf-8',html);
    if(p==='/api/jobs') {
      await indexReady;
      const paged=params.has('limit');
      if(!paged)return json(res,200,await listComparisons(comparisonIndex.all()));
      const revision=comparisonIndex.revision;
      const selected=params.get('selected'),selectedExists=selected?comparisonIndex.has(selected):null;
      const options={
        query:(params.get('q')||'').trim().toLowerCase(),
        offset:pageNumber(params.get('offset'),0,Number.MAX_SAFE_INTEGER),
        limit:Math.max(1,pageNumber(params.get('limit'),50,250)),
        anchor:params.get('anchor'),lead:pageNumber(params.get('lead'),0,250),cachedMetadata:params.get('cached')==='1'
      };
      const {metadataVersion,...page}=options.query
        ?await pageComparisons(comparisonIndex.all(),options)
        :await enrichComparisonPage(comparisonIndex.page(options),options.cachedMetadata);
      return json(res,200,{...page,revision:`${revision}:${metadataVersion}`,selectedExists});
    }
    if(p==='/api/browse') {
      await indexReady;
      return json(res,200,await browseComparisons(comparisonIndex.all()));
    }
    const season=p.match(/^\/api\/episodes\/sonarr\/([1-9][0-9]*)\/(0|[1-9][0-9]{0,2})$/);
    if(season) {
      try {
        const episodes=await fetchSeasonEpisodes(Number(season[1]),Number(season[2]));
        return episodes?json(res,200,episodes):json(res,404,{error:'Series unavailable'});
      } catch { return json(res,502,{error:'Sonarr episodes unavailable'}); }
    }
    const poster=p.match(/^\/api\/posters\/(sonarr|radarr)\/([1-9][0-9]*)$/);
    if(poster) {
      const image=await fetchPoster(poster[1],Number(poster[2]));
      if(!image) return send(res,404,'text/plain','Poster unavailable');
      res.writeHead(200,{...headers,'Content-Type':image.headers.get('content-type'),'Cache-Control':'private, max-age=3600'});
      const stream=Readable.fromWeb(image.body);
      stream.on('error',()=>res.destroy());
      res.on('close',()=>stream.destroy());
      stream.pipe(res);
      return;
    }
    if(p==='/api/settings') return json(res,200,{...settings,lastPrune,warning:settingsWarning});
    if(p==='/api/prune-preview') {
      const plan=await previewPrune();
      return json(res,200,{count:plan.candidates.length,cutoff:plan.cutoff,retentionHours:plan.retentionHours});
    }
    const meta=p.match(/^\/api\/jobs\/(.+)$/);
    if(meta){
      const job=await manifest(decodeURIComponent(meta[1]));
      const [summary]=await listComparisons([job]);
      return json(res,200,{...job,filename:summary.filename,browseFolders:summary.browseFolders});
    }
    const img=p.match(/^\/images\/(.+)\/([^/]+)$/);
    if(img && imageRE.test(img[2])) {
      const id=decodeURIComponent(img[1]);
      const m=await manifest(id);
      if(!m.samples.some(s=>s.original===img[2]||s.encoded===img[2])) return send(res,404,'text/plain','Not found');
      const {file,stat}=await safeFile(id,img[2]);
      res.writeHead(200,{...headers,'Content-Type':'image/png','Content-Length':stat.size});
      const stream=createReadStream(file);
      stream.on('error',()=>res.destroy());
      res.on('close',()=>stream.destroy());
      stream.pipe(res);
      return;
    }
    send(res,404,'text/plain','Not found');
  } catch(e) {
    if(!res.headersSent) send(res,404,'text/plain','Resource missing or unreadable');
    else res.destroy();
  }
});
server.listen(Number(process.env.PORT||8080),'0.0.0.0',()=>{
  console.log('Comparison viewer ready; auto-prune',settings.enabled?'enabled':'disabled');
  automaticPrune();
});
const pruneTimer=setInterval(automaticPrune,hour).unref();

async function shutdown(signal) {
  if(stopping)return;
  stopping=true;
  clearInterval(pruneTimer);
  comparisonIndex.stopWatching();
  console.log('Comparison viewer shutting down after',signal);

  const closed=new Promise(resolve=>server.close(resolve));
  const drainTimer=setTimeout(()=>{
    server.closeAllConnections();
    stopMediaRequests();
  },2000).unref();

  // Let queued writes and any deletion already in progress settle before exiting.
  await Promise.all([closed,mutationQueue]);
  await comparisonIndex.close();
  clearTimeout(drainTimer);
  stopMediaRequests();
  console.log('Comparison viewer stopped');
}

process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
