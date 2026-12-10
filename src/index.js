import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { getMedia }                from "./core/anilist.js";
import { mapAnimeIds }             from "./core/mapper.js";
import miruroHandler, { getEpisodes } from "./core/scraper.js";
import { mediaProxy, fetchMedia, readPlaylist, resolveHLS } from './core/media-proxy.js';
import { toWebVTT } from './core/subtitles.js';
import { withDeadline, withRequestBudget, providerFetch } from './core/network.js';
import { getAsync, setAsync, isFresh, mapTTL, WATCH_TTL, _CACHE_ENABLED, configureCache } from "./core/smartcache.js";

const app = new Hono();
app.use('*', async (c, next) => {
  configureCache(c.env);
  const edge = typeof WebSocketPair !== 'undefined';
  await withRequestBudget(next, edge ? 40 : 150, edge ? c.executionCtx.waitUntil.bind(c.executionCtx) : undefined, c.req.raw.signal);
});

app.use('*', cors({
  origin: '*',
  allowHeaders: ['*'],
  allowMethods: ['GET', 'OPTIONS'],
}));

function json(c, data, status = 200) {
  c.header("Cache-Control", status >= 400 ? 'no-store' : 'public, max-age=300');
  return c.json(data, status);
}

function rewriteRequest(request, newPath) {
  const u = new URL(request.url);
  u.pathname = newPath;
  return new Request(u.toString(), { method: request.method, headers: request.headers });
}

const watchInflight = new Map();

async function cachedWatch(c, cacheKey, handlerFn) {
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(c, entry.data);

  if (watchInflight.has(cacheKey)) {
    await watchInflight.get(cacheKey).catch(() => {});
    const warm = await getAsync(cacheKey);
    if (warm && isFresh(warm)) return json(c, warm.data);
    const res = await handlerFn();
    c.header("Cache-Control", "no-store");
    return new Response(res.body, res);
  }

  const promise = (async () => {
    const response = await handlerFn();
    if (response.status === 200) {
      try {
        const data = await response.clone().json();
        if (!data?.error) await setAsync(cacheKey, data, Math.min(WATCH_TTL, 5 * 60 * 1000));
      } catch {}
    }
    return response;
  })();

  watchInflight.set(cacheKey, promise);
  try {
    const res = await promise;
    c.header("Cache-Control", "no-store");
    return new Response(res.body, res);
  } finally {
    watchInflight.delete(cacheKey);
  }
}

app.get('/metadata/:id{[0-9]+}', async c => {
  const id = Number(c.req.param('id'));
  const source = c.req.query('source') || 'anilist';
  if (!Number.isSafeInteger(id) || id <= 0 || !['anilist', 'mal'].includes(source)) return json(c, { error: 'Invalid metadata parameters' }, 400);
  try {
    const data = await withDeadline(async () => {
      let anilistId = id;
      if (source === 'mal') {
        const response = await providerFetch(`https://api.ani.zip/mappings?mal_id=${id}`);
        if (!response.ok) throw new Error('ID mapping unavailable');
        const mapping = await response.json();
        if (Number(mapping.mappings?.mal_id) !== id) throw new Error('ID mapping mismatch');
        anilistId = Number(mapping.mappings?.anilist_id);
        if (!Number.isSafeInteger(anilistId) || anilistId <= 0) throw new Error('AniList mapping unavailable');
      }
      const media = await getMedia(anilistId);
      if (source === 'mal' && Number(media.idMal) !== id) throw new Error('ID mapping mismatch');
      return {
        ...media, anilistId, isMAL: false, type: 'ANIME',
        genres: media.genres || [], tags: media.tags || [],
        coverImage: media.coverImage || { extraLarge: null, large: null, medium: null },
        characters: media.characters || { edges: [] },
        studios: media.studios || { nodes: [] },
        recommendations: media.recommendations || { nodes: [] },
        relations: media.relations || { edges: [] },
      };
    }, 6000);
    return json(c, data);
  } catch {
    return json(c, { error: 'Anime metadata is unavailable' }, 502);
  }
});

app.get('/map/:anilistId', async (c) => {
  const anilistId = c.req.param('anilistId');
  const cacheKey  = `map:${anilistId}`;
  const entry     = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(c, entry.data);

  try {
    const [data, media] = await Promise.all([
      mapAnimeIds(anilistId),
      getMedia(anilistId).catch(() => null),
    ]);
    await setAsync(cacheKey, data, mapTTL(media?.status ?? "RELEASING"));
    return json(c, data);
  } catch (e) {
    if (entry) return json(c, entry.data);
    return json(c, { error: e.message }, 500);
  }
});

app.get('/episodes/:anilistId{[0-9]+}', async (c) => {
  const anilistId = c.req.param('anilistId');
  try {
    return json(c, await getEpisodes(parseInt(anilistId)));
  } catch (e) {
    return json(c, { error: e.message }, 500);
  }
});

app.get('/watch/miruro/:id/:audio/:ep{miruro-[0-9]+}', async (c) => {
  const { id, audio, ep } = c.req.param();
  const variant = c.req.query('fast') === 'true' ? ':fast' : '';
  return cachedWatch(c, `watch:miruro:${id}:${audio}:${ep}${variant}`, () => miruroHandler.fetch(c.req.raw));
});

const LANG_CODES = {
  eng: "English", en: "English", english: "English",
  jpn: "Japanese", ja: "Japanese", japanese: "Japanese",
  spa: "Spanish", es: "Spanish", spanish: "Spanish",
  fre: "French", fr: "French", french: "French",
  ger: "German", de: "German", german: "German",
  por: "Portuguese", pt: "Portuguese", portuguese: "Portuguese",
  ita: "Italian", it: "Italian", italian: "Italian",
  ara: "Arabic", ar: "Arabic", arabic: "Arabic",
  rus: "Russian", ru: "Russian", russian: "Russian",
  kor: "Korean", ko: "Korean", korean: "Korean",
  chi: "Chinese", zh: "Chinese", chinese: "Chinese",
  hin: "Hindi", hi: "Hindi", hindi: "Hindi",
  tur: "Turkish", tr: "Turkish", turkish: "Turkish",
  pol: "Polish", pl: "Polish", polish: "Polish",
  dut: "Dutch", nl: "Dutch", dutch: "Dutch",
  vie: "Vietnamese", vi: "Vietnamese", vietnamese: "Vietnamese",
  tha: "Thai", th: "Thai", thai: "Thai",
  ind: "Indonesian", id: "Indonesian", indonesian: "Indonesian",
  may: "Malay", ms: "Malay", malay: "Malay",
  rum: "Romanian", ro: "Romanian", romanian: "Romanian",
  hun: "Hungarian", hu: "Hungarian", hungarian: "Hungarian",
  gre: "Greek", el: "Greek", greek: "Greek",
  heb: "Hebrew", he: "Hebrew", hebrew: "Hebrew",
  swe: "Swedish", sv: "Swedish", swedish: "Swedish",
  cze: "Czech", cs: "Czech", czech: "Czech",
  fin: "Finnish", fi: "Finnish", finnish: "Finnish",
};

function detectSubLang(sub) {
  if (sub.lang && sub.lang !== "Unknown") return sub.lang;
  if (sub.label) return sub.label;
  if (sub.srclang) {
    const mapped = LANG_CODES[sub.srclang.toLowerCase()];
    if (mapped) return mapped;
    return sub.srclang;
  }
  const url = sub.url || sub.file || "";
  const filename = url.split("/").pop() || "";
  const langMatch = filename.match(/[_.-]([a-z]{2,3})[_.-]?\d*\.[a-z]{2,4}$/i);
  if (langMatch) {
    const code = langMatch[1].toLowerCase();
    if (LANG_CODES[code]) return LANG_CODES[code];
  }
  const urlLower = url.toLowerCase();
  for (const [code, name] of Object.entries(LANG_CODES)) {
    if (code.length >= 3 && urlLower.includes(`_${code}`) || urlLower.includes(`/${code}/`) || urlLower.includes(`-${code}.`) || urlLower.includes(`-${code}_`)) {
      return name;
    }
  }
  return "Unknown";
}

function normalizeMiruro(rawRes) {
  const data = rawRes;
  const streams = [];
  const subtitles = [];
  let intro = { start: 0, end: 0 };
  let outro = { start: 0, end: 0 };

  if (Array.isArray(data.streams)) {
    for (const s of data.streams) {
      if (s.url && (s.type === "hls" || s.url.includes(".m3u8"))) {
        streams.push({ ...s, type: "hls", url: s.url });
        if (s.intro && (s.intro.start || s.intro.end) && !intro.end) {
          intro = { start: Number(s.intro.start) || 0, end: Number(s.intro.end) || 0 };
        }
        if (s.outro && (s.outro.start || s.outro.end) && !outro.end) {
          outro = { start: Number(s.outro.start) || 0, end: Number(s.outro.end) || 0 };
        }
      }
    }
  }
  if (Array.isArray(data.subtitles)) {
    for (const s of data.subtitles) {
      subtitles.push({ lang: detectSubLang(s), url: s.url || "" });
    }
  }

  if (streams.length === 0) return null;
  return { streams, subtitles, intro, outro };
}

async function tryProvider(provider, origin, signal) {
  const fakeReq = new Request(new URL(provider.path, origin), { method: 'GET', signal });
  const res = await provider.handler.fetch(fakeReq);
  if (!res.ok) { await res.body?.cancel(); return null; }
  const data = await res.json();
  return data?.error ? null : provider.normalize(data);
}

function playbackProviders(anilistId, audio, ep, embedOnly = false) {
  return [
    {
      name: "miruro",
      handler: miruroHandler,
      path: `/watch/miruro/${anilistId}/${audio}/miruro-${ep}${embedOnly ? '' : '?fast=true'}`,
      normalize: normalizeMiruro,
    },
  ];
}

app.get('/api/watch/:anilistId/:lang/:ep', async (c) => {
  const { anilistId, lang, ep } = c.req.param();
  const audio = lang === 'dub' ? 'dub' : 'sub';
  const origin = new URL(c.req.url).origin;
  const mode = c.req.query('mode');
  const embedOnly = mode === 'embed';
  c.header('Cache-Control', 'no-store');
  c.header('X-Playback-Mode', embedOnly ? 'embed' : 'native');

  const providers = playbackProviders(anilistId, audio, ep, embedOnly);
  for (const provider of providers) {
    try {
      const normalized = await withDeadline(async (signal) => {
        return tryProvider(provider, origin, signal);
      }, 20000, c.req.raw.signal);
      if (normalized?.streams.length) {
        if (mode === 'hls' && !normalized.streams.some(s => ['hls', 'mp4'].includes(s.type))) continue;
        for (const stream of normalized.streams) stream.url = new URL(stream.url, c.req.url).href;
        c.header('X-Provider', provider.name);
        return c.json({ [`ep_${ep}`]: normalized });
      }
    } catch { /* try next */ }
  }

  return c.json({ error: "No streams found from any provider", anilistId, episode: ep, audio }, 404);
});

app.get('/api/hls/:anilistId/:lang/:ep', async (c) => {
  const { anilistId, lang, ep } = c.req.param();
  const audio = lang === 'dub' ? 'dub' : 'sub';
  const origin = new URL(c.req.url).origin;
  const providers = playbackProviders(anilistId, audio, ep);

  for (const provider of providers) {
    try {
      const paths = [provider.path, provider.path.split('?')[0]];
      const attempted = new Set();
      for (const path of paths) {
        c.req.raw.signal.throwIfAborted();
        const normalized = await tryProvider({ ...provider, path }, origin, c.req.raw.signal);
        if (!normalized?.streams.length) continue;
        for (const stream of normalized.streams.filter(s => s.type === 'hls' || s.url?.includes('.m3u8'))) {
          c.req.raw.signal.throwIfAborted();
          const url = new URL(stream.url, c.req.url).href;
          if (attempted.has(url)) continue;
          attempted.add(url);
          try {
            const result = await resolveHLS(url, `${origin}/api/proxy`, stream.referer || stream.headers?.Referer || '', c.env);
            result.headers.set('X-Provider', provider.name);
            return result;
          } catch { /* try next stream */ }
        }
      }
    } catch { /* try next provider */ }
  }

  return json(c, { error: 'No accessible HLS playlist was found' }, 502);
});

app.get('/api/subtitles', async c => {
  try {
    const targetUrl = c.req.query('url');
    const explicitRef = c.req.query('referer');
    const candidateRefs = explicitRef ? [explicitRef] : [undefined, 'https://ultracloud.cc/', 'https://megaplay.buzz/', 'https://krussdomi.com/', 'https://vidtube.site/'];
    let response = null;
    for (const ref of candidateRefs) {
      const headers = { Accept: '*/*', 'User-Agent': 'Mozilla/5.0' };
      if (ref) {
        headers.Referer = ref;
        try { headers.Origin = new URL(ref).origin; } catch {}
      }
      const res = await fetchMedia(targetUrl, { headers }, c.env);
      if (res.ok) { response = res; break; }
      await res.body?.cancel();
      if (res.status !== 403 && res.status !== 401) break;
    }
    if (!response) return json(c, { error: 'Subtitles are unavailable' }, 502);
    return new Response(toWebVTT(await readPlaylist(response)), { headers: { 'Content-Type': 'text/vtt; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
  } catch { return json(c, { error: 'Could not load subtitles' }, 502); }
});

app.get('/api/proxy', async (c) => {
  try {
    return await mediaProxy(c.req.raw, c.env);
  } catch (e) {
    return c.json({ error: e.message }, e instanceof TypeError || /allowed|blocked|Private/.test(e.message) ? 400 : 502);
  }
});

app.get('/', (c) => {
  return json(c, {
    name: "miruro-1 API (Hono Edition)",
    cache: _CACHE_ENABLED,
    providers: ["miruro"],
    routes: [
      "/metadata/:id?source=anilist|mal",
      "/map/:anilistId",
      "/episodes/:anilistId",
      "/watch/miruro/:id/sub|dub/miruro-:ep",
      "/api/watch/:anilistId/:lang/:ep",
      "/api/hls/:anilistId/:lang/:ep",
      "/api/subtitles?url=",
      "/api/proxy?url=&referer=",
    ],
  });
});

export default app;