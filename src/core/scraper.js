import { getMedia } from './anilist.js';
import { providerFetch as fetch } from './network.js';
import { allowMediaUrl } from './media-proxy.js';
import { get as cacheGet, set as cacheSet, isFresh, SHOW_IDENTITY_TTL } from './smartcache.js';

const DOMAINS = ["https://miruro.cx", "https://miruro.tv"];
const ANIZIP = "https://api.ani.zip/mappings";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const LANG_MAP = {
  en: "en", english: "en",
  ja: "ja", japanese: "ja",
  fr: "fr", french: "fr",
  de: "de", german: "de",
  es: "es", spanish: "es", sp: "es",
  pt: "pt", portuguese: "pt", po: "pt",
  mi: "en", eng: "en",
  th: "th", vi: "vi", ms: "ms", id: "id", zh: "zh",
};

// ── Smart Mirror Failover ──
async function mirrorFetchText(path, headers = {}, options = {}) {
  let lastErr = null;
  for (const domain of DOMAINS) {
    if (options.signal?.aborted) throw options.signal.reason || new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error(`Mirror timeout: ${domain}`)), options.timeout || 12000);
    try {
      const signals = [controller.signal, options.signal].filter(Boolean);
      const signal = AbortSignal.any(signals);
      const res = await fetch(`${domain}${path}`, {
        headers: { "User-Agent": UA, Accept: "application/json,text/html,*/*", Referer: `${domain}/`, Origin: domain, ...headers },
        signal,
      });
      if (res.status === 403 || res.status === 404 || res.status >= 500) {
        await res.body?.cancel();
        lastErr = new Error(`Mirror ${domain} HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      if (!text) {
        lastErr = new Error(`Mirror ${domain} empty body`);
        continue;
      }
      if (options.expectJson && !text.trimStart().startsWith('{') && !text.trimStart().startsWith('[')) {
        lastErr = new Error(`Mirror ${domain} returned non-JSON response`);
        continue;
      }
      return { text, status: res.status, url: res.url, domain };
    } catch (e) {
      lastErr = e;
      if (options.signal?.aborted) throw e;
      continue;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastErr || new Error("All mirrors unavailable");
}

// ── SvelteKit __data.json devalue resolver ──
function resolveSvelteData(flatData) {
  if (!Array.isArray(flatData) || flatData.length === 0) return null;
  const cache = new Map();
  function resolve(index) {
    if (typeof index !== 'number') return index;
    if (index === -1) return undefined;
    if (index < -1) return null;
    if (index >= flatData.length) return index;
    if (cache.has(index)) return cache.get(index);
    const val = flatData[index];
    if (val === null || val === undefined || typeof val !== 'object') {
      cache.set(index, val);
      return val;
    }
    if (Array.isArray(val)) {
      const resolved = [];
      cache.set(index, resolved);
      for (const item of val) resolved.push(resolve(item));
      return resolved;
    }
    const resolved = {};
    cache.set(index, resolved);
    for (const [key, idx] of Object.entries(val)) {
      resolved[key] = resolve(idx);
    }
    return resolved;
  }
  return resolve(0);
}

// ── Parse SvelteKit search __data.json into media items ──
function parseSearchItems(text) {
  const items = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (parsed.type !== 'data' || !Array.isArray(parsed.nodes)) continue;
    for (const node of parsed.nodes) {
      if (node?.type !== 'data' || !Array.isArray(node.data)) continue;
      const root = resolveSvelteData(node.data);
      const lists = [root?.items, root?.entityItems].filter(Array.isArray);
      for (const list of lists) {
        for (const item of list) {
          if (!item?.id || seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
      }
    }
  }
  return items;
}

function matchesExtId(extField, targetId) {
  if (extField === undefined || extField === null || !targetId) return false;
  const targetStr = String(targetId);
  if (Array.isArray(extField)) return extField.some(v => String(v) === targetStr);
  return String(extField) === targetStr;
}

async function searchByAnilistId(anilistId, media, signal) {
  const rawKeywords = [media?.title?.english, media?.title?.romaji, ...(media?.synonyms || []).slice(0, 2)].filter(Boolean);
  const shortFallback = rawKeywords[0]?.includes(':') ? rawKeywords[0].split(':')[0].trim() : null;
  if (shortFallback && shortFallback.length >= 3) rawKeywords.push(shortFallback);

  const keywords = [];
  const kwSeen = new Set();
  for (const kw of rawKeywords) {
    const k = kw.trim();
    if (k && !kwSeen.has(k.toLowerCase())) {
      kwSeen.add(k.toLowerCase());
      keywords.push(k);
    }
  }

  let malFallbackId = null;
  for (const kw of keywords) {
    try {
      const { text } = await mirrorFetchText(
        `/search/__data.json?q=${encodeURIComponent(kw)}&x-sveltekit-invalidated=_1`,
        { Accept: "application/json,*/*" },
        { expectJson: true, signal }
      );
      const items = parseSearchItems(text);
      for (const item of items) {
        if (matchesExtId(item.external_ids?.anilist, anilistId)) return item.id;
        if (!malFallbackId && media?.idMal && matchesExtId(item.external_ids?.mal, media.idMal)) {
          malFallbackId = item.id;
        }
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      continue;
    }
  }
  return malFallbackId;
}

async function findMiruroShow(media, signal) {
  const anilistId = media.id;
  const cacheKey = `np:miruro:${anilistId}`;
  const cached = cacheGet(cacheKey);
  if (isFresh(cached) && cached.data?.id) return cached.data;

  const miruroId = await searchByAnilistId(anilistId, media, signal);
  if (!miruroId) throw new Error(`Could not find anime on miruro for AniList ID: ${anilistId}`);

  const show = { id: miruroId, slugPath: null };
  cacheSet(cacheKey, show, SHOW_IDENTITY_TTL);
  return show;
}

function parseWatchResponse(text, domain) {
  const mainNodes = [];
  const chunks = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (parsed.type === 'data' && Array.isArray(parsed.nodes)) {
      for (const node of parsed.nodes) {
        if (node?.type === 'data' && Array.isArray(node.data)) {
          const resolved = resolveSvelteData(node.data);
          if (resolved && typeof resolved === 'object') mainNodes.push(resolved);
        }
      }
    } else if (parsed.type === 'chunk' && parsed.id !== undefined && Array.isArray(parsed.data)) {
      const resolved = resolveSvelteData(parsed.data);
      if (resolved && typeof resolved === 'object') chunks[parsed.id] = resolved;
    }
  }
  return { mainNodes, chunks, domain };
}

function extractRedirectPath(text) {
  const firstLine = text.split('\n').find(l => l.trim().length > 0);
  if (!firstLine) return null;
  try {
    const parsed = JSON.parse(firstLine);
    if (parsed?.type === 'redirect' && parsed.location) {
      return new URL(parsed.location, 'https://dummy.local').pathname.replace(/\/+$/, '');
    }
  } catch {}
  return null;
}

async function fetchWatchData(show, epNum, anilistId, signal) {
  let targetPath = show.slugPath
    ? `${show.slugPath}/__data.json?ep=${epNum}&x-sveltekit-invalidated=_1`
    : `/watch/${show.id}/__data.json?ep=${epNum}&x-sveltekit-invalidated=_1`;

  for (let hop = 0; hop < 3; hop++) {
    const { text, domain } = await mirrorFetchText(
      targetPath,
      { Accept: "application/json,*/*" },
      { expectJson: true, timeout: 15000, signal }
    );
    const redirectPath = extractRedirectPath(text);
    if (redirectPath) {
      if (redirectPath.startsWith(`/watch/${show.id}/`)) {
        show.slugPath = redirectPath;
        if (anilistId) cacheSet(`np:miruro:${anilistId}`, show, SHOW_IDENTITY_TTL);
      }
      targetPath = `${redirectPath}/__data.json?ep=${epNum}&x-sveltekit-invalidated=_1`;
      continue;
    }
    return parseWatchResponse(text, domain);
  }
  throw new Error('Too many SvelteKit redirects');
}

function findEpisodesList(watchData) {
  for (const chunk of Object.values(watchData.chunks)) {
    if (Array.isArray(chunk?.episodes)) return chunk.episodes;
  }
  for (const main of watchData.mainNodes) {
    if (Array.isArray(main?.episodesData?.episodes)) return main.episodesData.episodes;
  }
  return [];
}

function findSourcesData(watchData) {
  for (const chunk of Object.values(watchData.chunks)) {
    if (Array.isArray(chunk?.tracks)) return chunk;
  }
  for (const main of watchData.mainNodes) {
    if (Array.isArray(main?.sourcesData?.tracks)) return main.sourcesData;
  }
  return null;
}

function findMediaNode(watchData) {
  for (const main of watchData.mainNodes) {
    if (main?.media && typeof main.media === 'object') return main.media;
  }
  return null;
}

function normalizeSkipTimes(skipTimes) {
  let intro = { start: 0, end: 0 };
  let outro = { start: 0, end: 0 };
  if (!Array.isArray(skipTimes)) return { intro, outro };
  for (const item of skipTimes) {
    if (!item || typeof item !== 'object') continue;
    const start = Number(item.start) || 0;
    const end = Number(item.end) || 0;
    if (!start && !end) continue;
    if (item.kind === 'intro' && !intro.end) intro = { start, end };
    if (item.kind === 'outro' && !outro.end) outro = { start, end };
  }
  return { intro, outro };
}

function pickTitle(epTitle, azTitle, num) {
  if (typeof epTitle === 'string' && epTitle.trim()) return epTitle.trim();
  if (typeof azTitle === 'string' && azTitle.trim()) return azTitle.trim();
  if (azTitle && typeof azTitle === 'object') {
    const t = azTitle.en || azTitle['x-jat'] || azTitle.ja;
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return `Episode ${num}`;
}

// ── Main exports ──
export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media || await getMedia(anilistId);
  if (!media) throw new Error(`Could not resolve media for AniList ID: ${anilistId}`);

  const [show, anizipRes] = await Promise.all([
    findMiruroShow(media, ctx.signal),
    ctx.anizip
      ? Promise.resolve(ctx.anizip)
      : fetch(`${ANIZIP}?anilist_id=${anilistId}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(4000) })
          .then(r => (r.ok ? r.json() : null))
          .catch(() => null),
  ]);

  const watchData = await fetchWatchData(show, 1, anilistId, ctx.signal);
  const episodesList = findEpisodesList(watchData);
  const mainMedia = findMediaNode(watchData);
  const epCounts = mainMedia?.episodeCounts || { sub: 0, dub: 0 };
  const sources = findSourcesData(watchData);

  let hasSourceSub = false;
  let hasSourceDub = false;
  if (sources?.tracks) {
    for (const t of sources.tracks) {
      if (t?.track === 'dub') hasSourceDub = true;
      else if (t?.track) hasSourceSub = true;
    }
  }

  const subLimit = Number(epCounts?.sub) || (hasSourceSub || episodesList.length > 0 ? episodesList.length : 0);
  const dubLimit = Number(epCounts?.dub) || (hasSourceDub ? episodesList.length : 0);

  const azEpisodes = anizipRes?.episodes || {};
  const sub = [];
  const dub = [];

  for (const ep of episodesList) {
    if (!ep || typeof ep !== 'object') continue;
    const num = Number(ep.number);
    if (!Number.isFinite(num) || num <= 0) continue;

    const azEp = azEpisodes[String(num)] || {};
    const base = {
      number: num,
      title: pickTitle(ep.title, azEp.title, num),
      duration: ep.duration ? Math.round(Number(ep.duration) / 60) : null,
      filler: Boolean(ep.filler),
      uncensored: false,
      description: ep.description || azEp.overview || azEp.summary || null,
      image: ep.image || azEp.image || null,
      airDate: ep.airDate || azEp.airDate || azEp.airdate || null,
    };

    if (num <= subLimit) {
      sub.push({ id: `watch/miruro/${anilistId}/sub/miruro-${num}`, ...base, audio: "sub" });
    }
    if (num <= dubLimit) {
      dub.push({ id: `watch/miruro/${anilistId}/dub/miruro-${num}`, ...base, audio: "dub" });
    }
  }

  sub.sort((a, b) => a.number - b.number);
  dub.sort((a, b) => a.number - b.number);

  const title = mainMedia?.title?.english || mainMedia?.title?.romaji || media.title?.english || media.title?.romaji || `AniList ${anilistId}`;
  return { meta: { title, slug: show.id, malId: media.idMal || null, source: "miruro" }, episodes: { sub, dub } };
}

async function handleWatch(anilistId, audio, epNum, ctx = {}) {
  if (audio !== "sub" && audio !== "dub") return jsonResponse({ error: "audio must be sub or dub" }, 400);
  const media = ctx.media || await getMedia(anilistId);
  if (!media) return jsonResponse({ error: `Could not resolve media for AniList ID: ${anilistId}` }, 400);

  const show = await findMiruroShow(media, ctx.signal);
  const watchData = await fetchWatchData(show, epNum, anilistId, ctx.signal);
  const sources = findSourcesData(watchData);
  if (!sources?.tracks?.length) return jsonResponse({ error: `No streaming data found for episode ${epNum}` }, 404);

  const matchingTracks = audio === 'dub'
    ? sources.tracks.filter(t => t?.track === 'dub')
    : [
        ...sources.tracks.filter(t => t?.track === 'ssub'),
        ...sources.tracks.filter(t => t?.track === 'sub'),
        ...sources.tracks.filter(t => t?.track && t.track !== 'dub' && t.track !== 'ssub' && t.track !== 'sub'),
      ];

  if (!matchingTracks.length) return jsonResponse({ error: `No ${audio} track available for episode ${epNum}` }, 404);

  const streams = [];
  const subtitles = [];
  const downloads = [];
  const streamSeen = new Set();
  const subSeen = new Set();
  const dlSeen = new Set();

  for (const track of matchingTracks) {
    for (const provider of track.providers || []) {
      const { intro: provIntro, outro: provOutro } = normalizeSkipTimes(provider.skipTimes);
      let providerReferer = null;

      for (const server of provider.servers || []) {
        const hdrs = server.headers && typeof server.headers === 'object' ? { ...server.headers } : {};
        const referer = hdrs.Referer || (hdrs.Origin ? `${hdrs.Origin}/` : `${watchData.domain}/`);
        if (!providerReferer && hdrs.Referer) providerReferer = hdrs.Referer;

        const embedUrl = typeof server.embed === 'string'
          ? server.embed
          : (server.embed && typeof server.embed === 'object' ? server.embed.url : null) || null;

        let hasDirectStream = false;
        for (const stream of server.streams || []) {
          if (!stream?.url) continue;
          const isHls = stream.format === 'hls' || stream.url.includes('.m3u8');
          const isMp4 = stream.format === 'mp4';
          if (!isHls && !isMp4) continue;
          hasDirectStream = true;
          if (streamSeen.has(stream.url)) continue;
          streamSeen.add(stream.url);
          allowMediaUrl(stream.url);

          const obj = {
            url: stream.url,
            type: isMp4 ? "mp4" : "hls",
            server: server.server || server.name || provider.provider || "miruro",
            embedUrl,
            referer,
            subtitles: [],
            priority: provider.provider === 'sun' ? 6 : 5,
            isActive: streams.length === 0,
          };
          if (Object.keys(hdrs).length) obj.headers = hdrs;
          if (provIntro.start || provIntro.end) obj.intro = provIntro;
          if (provOutro.start || provOutro.end) obj.outro = provOutro;
          streams.push(obj);
        }

        if (!hasDirectStream && embedUrl && !streamSeen.has(embedUrl)) {
          streamSeen.add(embedUrl);
          const obj = {
            url: embedUrl,
            type: "embed",
            server: server.server || server.name || provider.provider || "embed",
            referer,
            priority: 4,
            isActive: streams.length === 0,
          };
          if (provIntro.start || provIntro.end) obj.intro = provIntro;
          if (provOutro.start || provOutro.end) obj.outro = provOutro;
          streams.push(obj);
        }
      }

      for (const sub of provider.subtitles || []) {
        const subUrl = sub?.file || sub?.url;
        if (!subUrl || sub.kind === 'thumbnails' || sub.kind === 'chapters' || /thumbnails\.vtt(\?|$)/i.test(subUrl) || subSeen.has(subUrl)) continue;
        subSeen.add(subUrl);
        allowMediaUrl(subUrl);
        const rawCode = String(sub.srclang || sub.language || sub.lang || '').toLowerCase().trim();
        subtitles.push({
          url: subUrl,
          label: sub.label || sub.language || sub.lang || 'Unknown',
          srclang: (rawCode && LANG_MAP[rawCode]) || rawCode || '',
          default: sub.default === true,
          source: provider.provider || 'miruro',
          ...(providerReferer ? { referer: providerReferer } : {}),
        });
      }

      for (const dl of provider.downloads || []) {
        const dlUrl = dl?.url;
        if (!dlUrl || dlSeen.has(dlUrl)) continue;
        dlSeen.add(dlUrl);
        downloads.push({ url: dlUrl, label: dl.name || dl.quality || provider.provider || 'download' });
      }

      if (ctx.fast && streams.some(s => s.type === 'hls' || s.type === 'mp4')) break;
    }
    if (ctx.fast && streams.some(s => s.type === 'hls' || s.type === 'mp4')) break;
  }

  return jsonResponse({
    anilistId: parseInt(anilistId, 10),
    malId: media.idMal || null,
    episode: epNum,
    audio,
    streams,
    subtitles,
    downloads,
    headers: { "User-Agent": UA, "Referer": streams[0]?.referer || `${watchData.domain}/` },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }
    try {
      let m = path.match(/^\/watch\/miruro\/(\d+)\/(sub|dub)\/miruro-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], parseInt(m[3], 10), { fast: url.searchParams.get('fast') === 'true', signal: request.signal });
      m = path.match(/^\/episodes\/miruro\/(\d+)\/?$/);
      if (m) return jsonResponse(await getEpisodes(parseInt(m[1], 10), { signal: request.signal }));
      return jsonResponse({ error: "Not found" }, 404);
    } catch (e) {
      return jsonResponse({ error: e?.message || 'Provider request failed' }, 502);
    }
  },
};
