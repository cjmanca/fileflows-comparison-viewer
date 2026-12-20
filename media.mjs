const services = new Map([
  ['sonarr', {name:'Sonarr', resource:'series', records:[], expires:0}],
  ['radarr', {name:'Radarr', resource:'movie', records:[], expires:0}]
]);
const mediaRequests = new AbortController();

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
      service.expires = Date.now() + 600_000;
      service.failed = false;
    }, () => {
      service.expires = Date.now() + 30_000;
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

export async function browseComparisons(jobs) {
  const records = (await Promise.all([...services].map(([key, service]) => catalog(key, service)))).flat();
  const folderIndex = indexPaths(records, 'folder');
  const fileIndex = indexPaths(records, 'file');
  const makeFolder = (name, key = `folder:${name}`) => ({name, key, folders:new Map(), jobs:[]});
  const root = makeFolder('Browse');
  for (const {relativePath, ...job} of jobs) {
    const original = parts(relativePath);
    const hasRelativePath = original.length && !/^(?:[\\/]|[A-Za-z]:)/.test(relativePath) &&
      original.every(segment => segment !== '.' && segment !== '..');
    const folders = hasRelativePath ? original.slice(0, -1) : job.id.split('/').slice(0, -1);
    const location = normalized(hasRelativePath ? original : [...folders, String(job.title || '')]);
    const fileMedia = matchPath(fileIndex, location, location.length).media;
    let best = {length:0, media:null};
    let current = root;
    for (let i = 0; i < folders.length; i++) {
      const name = folders[i];
      const key = `folder:${name}`;
      if (!current.folders.has(key)) current.folders.set(key, makeFolder(name));
      current = current.folders.get(key);
      const match = matchPath(folderIndex, location, i + 1);
      if (match.media && match.length > best.length && (!fileMedia || match.media === fileMedia)) {
        best = {...match, folder:current};
      }
    }
    if (best.folder) {
      if (best.folder.media === undefined) best.folder.media = best.media;
      else if (best.folder.media !== best.media) best.folder.media = null;
    } else if (fileMedia) {
      // Movies stored directly in a library folder still get their own Browse entry.
      if (!current.folders.has(fileMedia.key)) {
        current.folders.set(fileMedia.key, {...makeFolder(fileMedia.title, fileMedia.key), media:fileMedia});
      }
      current = current.folders.get(fileMedia.key);
    }
    current.jobs.push(hasRelativePath ? {...job, filename:original.at(-1)} : job);
  }
  function serialize({name, key, folders, jobs, media}) {
    return {name, key, media, folders:[...folders.values()].map(serialize), jobs};
  }
  const unavailable = [...services.values()].filter(s => s.configured && (!s.base || s.failed)).map(s => s.name);
  return {root:serialize(root), unavailable};
}

export async function fetchSeasonEpisodes(seriesId, season) {
  const service=services.get('sonarr');
  const records=await catalog('sonarr',service);
  if(!records.some(record=>record.id===seriesId))return null;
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

export async function fetchPoster(key, id) {
  const service = services.get(key);
  const records = await catalog(key, service);
  if (!records.some(record => record.id === id && record.media.poster)) return null;
  const response = await request(service, `mediacover/${id}/poster.jpg`);
  if (response.ok && response.body && /^image\/(jpeg|png|webp|gif|avif)$/i.test(response.headers.get('content-type') || '')) return response;
  await response.body?.cancel();
  return null;
}
