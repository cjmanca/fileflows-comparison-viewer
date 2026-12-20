const services = new Map([
  ['sonarr', {name:'Sonarr', resource:'series', records:[], expires:0}],
  ['radarr', {name:'Radarr', resource:'movie', records:[], expires:0}]
]);
const mediaRequests = new AbortController();
const episodeCache = new Map();
const metadataLifetime = 600_000;
const metadataRetryDelay = 30_000;

export function stopMediaRequests() {
  mediaRequests.abort();
}

for (const [key, service] of services) {
  const prefix = key.toUpperCase();
  const address = process.env[`${prefix}_URL`]?.trim();
  service.apiKey = process.env[`${prefix}_API_KEY`]?.trim();
  service.configured = Boolean(address || service.apiKey);
  if (!address || !service.apiKey) continue;
  try {
    const base = new URL(address);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) continue;
    base.pathname = base.pathname.replace(/\/+$/, '') + '/api/v3/';
    service.base = base;
  } catch { /* An invalid optional service configuration does not stop the viewer. */ }
}

function request(service, endpoint) {
  return fetch(new URL(endpoint, service.base), {
    headers: {'X-Api-Key': service.apiKey},
    redirect: 'error',
    signal: AbortSignal.any([mediaRequests.signal, AbortSignal.timeout(5000)])
  });
}

const parts = value => typeof value === 'string' ? value.split(/[\\/]+/).filter(Boolean) : [];
const normalized = segments => segments.map(part => part.normalize('NFC').toLowerCase());

async function loadCatalog(key, service) {
  const response = await request(service, service.resource);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Catalog request failed');
  }
  const items = await response.json();
  if (!Array.isArray(items)) throw new Error('Invalid catalog');

  const records = [];
  for (const item of items) {
    if (!Number.isSafeInteger(item?.id) || item.id < 1 || !item.title) continue;
    const folder = normalized(parts(item.path));
    const movieFile = item.movieFile;
    const file = movieFile?.path ? parts(movieFile.path) :
      movieFile?.relativePath ? [...parts(item.path), ...parts(movieFile.relativePath)] : [];
    const root = normalized(parts(item.rootFolderPath));
    const hasPoster = Array.isArray(item.images) && item.images.some(image => image?.coverType === 'poster');
    records.push({
      id: item.id,
      folder: root.length && folder.join('/') === root.join('/') ? [] : folder,
      file: normalized(file),
      media: {
        key: `${key}:${item.id}`,
        title: String(item.title),
        year: Number.isInteger(item.year) && item.year > 0 ? item.year : null,
        overview: typeof item.overview === 'string' ? item.overview.trim() : '',
        poster: hasPoster ? `/api/posters/${key}/${item.id}` : null
      }
    });
  }
  return records;
}

async function catalog(key, service) {
  if (!service.base || Date.now() < service.expires) return service.records;
  if (!service.pending) {
    service.pending = loadCatalog(key, service).then(records => {
      service.records = records;
      service.expires = Date.now() + metadataLifetime;
      service.failed = false;
    }, () => {
      service.expires = Date.now() + metadataRetryDelay;
      service.failed = true;
    }).finally(() => { service.pending = null; });
  }
  await service.pending;
  return service.records;
}

function indexPaths(records, field) {
  const index = new Map();
  for (const record of records) {
    const segments = record[field];
    if (!segments.length) continue;
    const last = segments.at(-1);
    if (!index.has(last)) index.set(last, []);
    index.get(last).push({segments, media:record.media});
  }
  return index;
}

// Compare suffixes so FileFlows and the media managers can use different mount roots.
function matchPath(index, location, depth) {
  let best = {length:0, media:null};
  for (const {segments, media} of index.get(location[depth - 1]) || []) {
    let length = 1;
    while (length < depth && length < segments.length &&
           location[depth - 1 - length] === segments[segments.length - 1 - length]) length++;
    if (length > best.length) best = {length, media};
    else if (length === best.length) best.media = null;
  }
  return best;
}

let indexedCatalogs=[], indexes=null,metadataVersion=0;
async function mediaIndexes() {
  const catalogs=await Promise.all([...services].map(([key, service]) => catalog(key, service)));
  if(!indexes||catalogs.some((records,i)=>records!==indexedCatalogs[i])){
    indexedCatalogs=catalogs;
    const records=catalogs.flat();
    indexes={folders:indexPaths(records,'folder'),files:indexPaths(records,'file'),version:++metadataVersion};
  }
  return indexes;
}

function matchComparison({relativePath, id, title}, indexes) {
  const original = parts(relativePath);
  const hasRelativePath = original.length && !/^(?:[\\/]|[A-Za-z]:)/.test(relativePath) &&
    original.every(segment => segment !== '.' && segment !== '..');
  const folders = hasRelativePath ? original.slice(0, -1) : id.split('/').slice(0, -1);
  const location = normalized(hasRelativePath ? original : [...folders, String(title || '')]);
  const fileMedia = matchPath(indexes.files, location, location.length).media;
  let folderMatch = {length:0, media:null, index:-1};
  for (let i = 0; i < folders.length; i++) {
    const match = matchPath(indexes.folders, location, i + 1);
    if (match.media && match.length > folderMatch.length && (!fileMedia || match.media === fileMedia)) {
      folderMatch = {...match, index:i};
    }
  }
  return {folders, fileMedia, folderMatch, filename:hasRelativePath ? original.at(-1) : null};
}

function seasonNumber(name) {
  if (/^specials$/i.test(name)) return 0;
  const match = name.match(/^(?:season[ ._-]+|s)(\d{1,3})(?:\s+-\s+.+)?$/i);
  return match ? Number(match[1]) : null;
}

function comparisonFolders({folders, fileMedia, folderMatch}) {
  const trail = folders.map((name,index) => ({name, key:`folder:${name}`, media:index===folderMatch.index ? folderMatch.media : undefined}));
  // Movies stored directly in a library folder still get their own Browse entry.
  if (!folderMatch.media && fileMedia) trail.push({name:fileMedia.title, key:fileMedia.key, media:fileMedia});
  return trail;
}

function comparisonSummary({relativePath, ...job}, indexes) {
  const match = matchComparison({...job, relativePath}, indexes);
  const {folders, fileMedia, folderMatch, filename} = match;
  const media = fileMedia || folderMatch.media;
  const seriesId = media?.key.startsWith('sonarr:') ? Number(media.key.slice(7)) : null;
  const seasonFolder = seriesId ? folders.findLast(name => seasonNumber(name) !== null) : null;
  return {...job,
    filename:filename || job.title || job.id.split('/').at(-1).replace(/ -- [a-f0-9-]+$/i,''),
    folder:media ? null : folders.join('/'),
    browseFolders:comparisonFolders(match).map(({name,key,media}) => ({
      name,key,media:media ? {title:media.title,year:media.year} : undefined
    })),
    mediaTitle:media?.title || null,
    seriesId,
    season:seasonFolder ? seasonNumber(seasonFolder) : null,
    poster:media?.poster || null
  };
}

export async function listComparisons(jobs) {
  if (!jobs.length) return jobs;
  const indexes = await mediaIndexes();
  return jobs.map(job=>comparisonSummary(job,indexes));
}

function enrichPage(page, lookup) {
  return {...page,items:page.items.map(job=>comparisonSummary(job,lookup)),metadataVersion:lookup.version};
}

export async function enrichComparisonPage(page,cachedMetadata) {
  if(!page.total)return {...page,metadataVersion:0};
  const lookup=cachedMetadata&&indexes?indexes:await mediaIndexes();
  return enrichPage(page,lookup);
}

export async function pageComparisons(jobs,{query,offset,limit,anchor,lead,cachedMetadata}) {
  if(!jobs.length)return {items:[],total:0,offset:0,anchorIndex:-1,metadataVersion:0};
  const lookup=cachedMetadata&&indexes?indexes:await mediaIndexes();
  const matched=query?jobs.filter(job=>{
    if([job.title,job.id,job.relativePath].some(value=>String(value||'').toLowerCase().includes(query)))return true;
    const {fileMedia,folderMatch}=matchComparison(job,lookup);
    return (fileMedia||folderMatch.media)?.title.toLowerCase().includes(query);
  }):jobs;
  const anchorIndex=anchor?matched.findIndex(job=>job.id===anchor):-1;
  const start=Math.max(0,Math.min(anchorIndex<0?offset:anchorIndex-lead,Math.max(0,matched.length-limit)));
  return enrichPage({items:matched.slice(start,start+limit),total:matched.length,offset:start,anchorIndex},lookup);
}

export async function browseComparisons(jobs) {
  const indexes = await mediaIndexes();
  const makeFolder = (name, key = `folder:${name}`) => ({name, key, folders:new Map(), jobs:[]});
  const root = makeFolder('Browse');
  for (const {relativePath, ...job} of jobs) {
    const match = matchComparison({...job, relativePath}, indexes);
    let current = root;
    for (const {name,key,media} of comparisonFolders(match)) {
      if (!current.folders.has(key)) current.folders.set(key, makeFolder(name,key));
      current = current.folders.get(key);
      if (media) {
        if (current.media === undefined) current.media = media;
        else if (current.media !== media) current.media = null;
      }
    }
    current.jobs.push(match.filename ? {...job, filename:match.filename} : job);
  }
  function serialize({name, key, folders, jobs, media}) {
    return {name, key, media, season:seasonNumber(name), folders:[...folders.values()].map(serialize), jobs};
  }
  const unavailable = [...services.values()].filter(s => s.configured && (!s.base || s.failed)).map(s => s.name);
  return {root:serialize(root), unavailable};
}

async function loadSeasonEpisodes(service, seriesId, season) {
  const query=new URLSearchParams({seriesId,seasonNumber:season,includeEpisodeFile:'true'});
  const response=await request(service,`episode?${query}`);
  if(!response.ok){
    await response.body?.cancel();
    throw new Error('Sonarr episode request failed');
  }
  const episodes=await response.json();
  if(!Array.isArray(episodes))throw new Error('Invalid Sonarr episode data');
  return episodes.filter(episode=>episode?.seasonNumber===season&&Number.isSafeInteger(episode.episodeNumber))
    .map(episode=>({
      number:episode.episodeNumber,
      title:typeof episode.title==='string'?episode.title.trim():'',
      absoluteNumber:Number.isSafeInteger(episode.absoluteEpisodeNumber)?episode.absoluteEpisodeNumber:null,
      filename:parts(episode.episodeFile?.relativePath||episode.episodeFile?.path).at(-1)||''
    }));
}

export async function fetchSeasonEpisodes(seriesId, season) {
  const service=services.get('sonarr');
  const records=await catalog('sonarr',service);
  if(!records.some(record=>record.id===seriesId))return null;

  const key=`${seriesId}/${season}`;
  const cached=episodeCache.get(key);
  if(cached&&Date.now()<cached.expires)return cached.result;
  const entry={expires:Infinity,episodes:cached?.episodes};
  entry.result=loadSeasonEpisodes(service,seriesId,season).then(episodes=>{
    entry.expires=Date.now()+metadataLifetime;
    entry.episodes=episodes;
    return episodes;
  },error=>{
    entry.expires=Date.now()+metadataRetryDelay;
    if(entry.episodes)return entry.episodes;
    throw error;
  });
  // Bound the number of cached seasons on long-running viewers.
  episodeCache.delete(key);
  episodeCache.set(key,entry);
  if(episodeCache.size>256)episodeCache.delete(episodeCache.keys().next().value);
  return entry.result;
}

export async function fetchPoster(key, id) {
  const service = services.get(key);
  const records = await catalog(key, service);
  if (!records.some(record => record.id === id && record.media.poster)) return null;
  const response = await request(service, `mediacover/${id}/poster.jpg`);
  if (response.ok && response.body && /^image\/(jpeg|png|webp|gif|avif)$/i.test(response.headers.get('content-type') || '')) return response;
  await response.body?.cancel();
  return null;
}
