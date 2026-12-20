import { randomUUID } from 'node:crypto';
import { promises as fs, watch } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const day=24*60*60*1000;
const missing=error=>error.code==='ENOENT'||error.code==='ENOTDIR';
const order='ORDER BY created DESC, id';
const subtree='id = ? OR (id >= ? AND id < ?)';
const scope=id=>[id,id+'/',id+'0'];

export class ComparisonIndex {
  constructor(root, filename, {validId,validSegment,readManifest}) {
    this.root=root;
    this.filename=filename;
    this.validId=validId;
    this.validSegment=validSegment;
    this.readManifest=readManifest;
    this.revision=randomUUID();
    this.stopped=false;
    this.work=Promise.resolve();
    this.watchers=new Map();
    this.pending=new Map();
    this.db=new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS comparisons (
        id TEXT PRIMARY KEY,
        created TEXT NOT NULL,
        created_at INTEGER,
        summary TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS comparisons_order ON comparisons(created DESC, id);
      CREATE INDEX IF NOT EXISTS comparisons_age ON comparisons(created_at);
    `);
    const prepare=sql=>this.db.prepare(sql);
    this.count=prepare('SELECT count(*) AS total FROM comparisons');
    this.allRows=prepare(`SELECT summary FROM comparisons ${order}`);
    this.pageRows=prepare(`SELECT summary FROM comparisons ${order} LIMIT ? OFFSET ?`);
    this.find=prepare('SELECT created FROM comparisons WHERE id = ?');
    this.rank=prepare('SELECT count(*) AS total FROM comparisons WHERE created > ? OR (created = ? AND id < ?)');
    this.oldRows=prepare(`SELECT summary FROM comparisons WHERE created_at < ? ${order}`);
    this.ids=prepare('SELECT id FROM comparisons');
    this.scopeIds=prepare(`SELECT id FROM comparisons WHERE ${subtree}`);
    this.deleteById=prepare('DELETE FROM comparisons WHERE id = ?');
    this.upsert=prepare(`
      INSERT INTO comparisons (id, created, created_at, summary) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET created=excluded.created, created_at=excluded.created_at, summary=excluded.summary
      WHERE comparisons.summary <> excluded.summary
    `);
  }

  start() {
    const startup=this.#enqueue(()=>this.#scan('','startup'));
    this.dailyTimer=setInterval(()=>this.#enqueue(()=>this.#scan('','daily')),day).unref();
    return startup;
  }

  get size() {return this.count.get().total}

  stopWatching() {
    this.stopped=true;
    clearInterval(this.dailyTimer);
    clearTimeout(this.watchTimer);
    for(const watcher of this.watchers.values())watcher.close();
    this.watchers.clear();
  }

  async close() {
    await this.work;
    this.db.close();
  }

  all() {return this.allRows.all().map(row=>JSON.parse(row.summary))}
  olderThan(cutoff) {return this.oldRows.all(cutoff).map(row=>JSON.parse(row.summary))}
  has(id) {return Boolean(this.find.get(id))}

  page({offset,limit,anchor,lead}) {
    const total=this.count.get().total;
    const found=anchor?this.find.get(anchor):null;
    const anchorIndex=found?this.rank.get(found.created,found.created,anchor).total:-1;
    const start=Math.max(0,Math.min(anchorIndex<0?offset:anchorIndex-lead,Math.max(0,total-limit)));
    return {items:this.pageRows.all(limit,start).map(row=>JSON.parse(row.summary)),total,offset:start,anchorIndex};
  }

  remove(id) {return this.#enqueue(()=>this.#replace([id],[],true))}

  #enqueue(task) {
    const next=this.work.then(task);
    this.work=next.catch(error=>console.warn('Comparison index update failed:',error.message));
    return next;
  }

  #replace(previous, jobs, complete) {
    if(!previous.length&&!jobs.length)return;
    const remaining=new Set(previous);
    let changes=0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for(const job of jobs){
        remaining.delete(job.id);
        const date=typeof job.created==='string'?Date.parse(job.created):NaN;
        changes+=this.upsert.run(job.id,String(job.created),Number.isFinite(date)?date:null,JSON.stringify(job)).changes;
      }
      if(complete)for(const id of remaining)changes+=this.deleteById.run(id).changes;
      this.db.exec('COMMIT');
    } catch(error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if(changes)this.revision=randomUUID();
  }

  #watchDirectory(id, directory) {
    if(this.watchers.has(id)||this.stopped)return;
    try {
      const watcher=watch(directory,{persistent:false},(event,name)=>{
        if(this.stopped)return;
        if(name==='manifest.json'||(!name&&this.validId(id))){
          if(this.validId(id))this.#queueChange(id,'manifest');
        }else if(event==='rename'&&name&&this.validSegment(name)&&name!=='manifest.tmp'&&
                 !/^(original|encoded)-[1-9][0-9]*\.png$/.test(name)){
          const target=id?id+'/'+name:name;
          const file=path.join(this.root,target);
          if(file!==this.filename&&!['-journal','-wal','-shm'].some(suffix=>file===this.filename+suffix)){
            this.#queueChange(target,'directory');
          }
        }
      });
      this.watchers.set(id,watcher);
      watcher.on('error',error=>{
        this.#warnWatcher(error);
        if(this.watchers.get(id)===watcher)this.#unwatch(id);
      });
      watcher.on('close',()=>{
        if(this.watchers.get(id)===watcher)this.watchers.delete(id);
      });
    } catch(error) {this.#warnWatcher(error)}
  }

  #unwatch(id) {
    const watcher=this.watchers.get(id);
    this.watchers.delete(id);
    if(watcher)watcher.close();
  }

  #warnWatcher(error) {
    const reason=error.code||error.message;
    if(this.watchError===reason)return;
    this.watchError=reason;
    console.warn('Comparison folder watch unavailable:',error.message);
  }

  #queueChange(id, kind) {
    if(this.pending.get(id)!=='directory')this.pending.set(id,kind);
    if(this.watchTimer)return;
    this.watchTimer=setTimeout(()=>{
      this.watchTimer=null;
      const pending=this.pending;
      this.pending=new Map();
      this.#enqueue(async()=>{
        for(const [target,type] of pending){
          if(this.stopped)break;
          try {
            if(type==='manifest'){
              const job=await this.#readJob(target);
              this.#replace([target],job?[job]:[],true);
            }else await this.#scanChangedDirectory(target);
          } catch(error) {console.warn('Could not index changed comparison:',target,error.message)}
        }
      }).catch(()=>{});
    },100).unref();
  }

  async #readJob(id) {
    try {
      const m=await this.readManifest(id);
      return {id,title:m.title,created:m.created,originalBytes:m.originalBytes,encodedBytes:m.encodedBytes,
        sampleCount:m.samples.length,relativePath:m.relativePath};
    } catch(error) {
      if(missing(error)||!error.code)return null;
      throw error;
    }
  }

  async #scanChangedDirectory(id) {
    const directory=path.join(this.root,id);
    try {
      const stat=await fs.lstat(directory);
      if(stat.isDirectory()&&await fs.realpath(directory)===directory){
        await this.#scan(id);
        return;
      }
    } catch(error) {if(!missing(error))throw error}
    this.#replace(this.scopeIds.all(...scope(id)).map(row=>row.id),[],true);
    for(const key of this.watchers.keys()){
      if(key===id||key.startsWith(id+'/'))this.#unwatch(key);
    }
  }

  async #scan(id, reason) {
    const jobs=[],pending=[id],visited=new Set();
    let complete=true;
    if(reason)console.log('Comparison index scan started:',reason);
    while(pending.length&&!this.stopped){
      const batch=await Promise.allSettled(pending.splice(-16).map(async key=>{
        const directory=path.join(this.root,key);
        this.#watchDirectory(key,directory);
        const entries=await fs.readdir(directory,{withFileTypes:true});
        visited.add(key);
        if(this.validId(key)&&entries.some(e=>e.name==='manifest.json'&&e.isFile())){
          const job=await this.#readJob(key);
          if(job)jobs.push(job);
          return;
        }
        for(const entry of entries){
          if(entry.isDirectory()&&this.validSegment(entry.name))pending.push(key?key+'/'+entry.name:entry.name);
        }
      }));
      for(const result of batch){
        if(result.status==='rejected'&&!missing(result.reason)){
          complete=false;
          console.warn('Comparison folder could not be indexed:',result.reason.message);
        }
      }
    }
    if(this.stopped)return;
    if(reason&&!visited.has(''))complete=false;
    const previous=id?this.scopeIds.all(...scope(id)):this.ids.all();
    this.#replace(previous.map(row=>row.id),jobs,complete);
    if(complete){
      for(const key of this.watchers.keys()){
        if((!id||key===id||key.startsWith(id+'/'))&&!visited.has(key))this.#unwatch(key);
      }
    }
    if(reason)console.log('Comparison index scan finished:',reason,this.count.get().total,'comparisons');
  }
}
