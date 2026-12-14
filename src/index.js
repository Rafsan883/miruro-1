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

const CODE_TO_NAME = {
  eng: "English", en: "English", english: "English",
  jpn: "Japanese", ja: "Japanese", japanese: "Japanese",
  spa: "Spanish", es: "Spanish", spanish: "Spanish",
  fre: "French", fr: "French", fra: "French", french: "French",
  ger: "German", de: "German", deu: "German", german: "German",
  por: "Portuguese", pt: "Portuguese", portuguese: "Portuguese",
  ita: "Italian", it: "Italian", italian: "Italian",
  ara: "Arabic", ar: "Arabic", arabic: "Arabic",
  rus: "Russian", ru: "Russian", russian: "Russian",
  kor: "Korean", ko: "Korean", korean: "Korean",
  chi: "Chinese", zh: "Chinese", zho: "Chinese", chinese: "Chinese",
  hin: "Hindi", hi: "Hindi", hindi: "Hindi",
  tur: "Turkish", tr: "Turkish", turkish: "Turkish",
  pol: "Polish", pl: "Polish", polish: "Polish",
  dut: "Dutch", nl: "Dutch", nld: "Dutch", dutch: "Dutch",
  vie: "Vietnamese", vi: "Vietnamese", vietnamese: "Vietnamese",
  tha: "Thai", th: "Thai", thai: "Thai",
  ind: "Indonesian", id: "Indonesian", indonesian: "Indonesian",
  may: "Malay", ms: "Malay", msa: "Malay", malay: "Malay",
  rum: "Romanian", ro: "Romanian", ron: "Romanian", romanian: "Romanian",
  hun: "Hungarian", hu: "Hungarian", hungarian: "Hungarian",
  gre: "Greek", el: "Greek", ell: "Greek", greek: "Greek",
  heb: "Hebrew", he: "Hebrew", hebrew: "Hebrew",
  swe: "Swedish", sv: "Swedish", swedish: "Swedish",
  cze: "Czech", cs: "Czech", ces: "Czech", czech: "Czech",
  fin: "Finnish", fi: "Finnish", finnish: "Finnish",
  fil: "Filipino", tl: "Filipino", tagalog: "Filipino", filipino: "Filipino",
  ukr: "Ukrainian", uk: "Ukrainian", ukrainian: "Ukrainian",
  nor: "Norwegian", no: "Norwegian", norwegian: "Norwegian",
  dan: "Danish", da: "Danish", danish: "Danish",
};

const NAME_TO_ISO = {
  english: "en", en: "en", eng: "en",
  japanese: "ja", ja: "ja", jpn: "ja",
  spanish: "es", es: "es", spa: "es", espanol: "es",
  french: "fr", fr: "fr", fre: "fr", fra: "fr", francais: "fr",
  german: "de", de: "de", ger: "de", deu: "de", deutsch: "de",
  portuguese: "pt", pt: "pt", por: "pt", portugues: "pt",
  italian: "it", it: "it", ita: "it", italiano: "it",
  arabic: "ar", ar: "ar", ara: "ar",
  russian: "ru", ru: "ru", rus: "ru",
  korean: "ko", ko: "ko", kor: "ko",
  chinese: "zh", zh: "zh", chi: "zh", zho: "zh",
  hindi: "hi", hi: "hi", hin: "hi",
  turkish: "tr", tr: "tr", tur: "tr",
  polish: "pl", pl: "pl", pol: "pl",
  dutch: "nl", nl: "nl", dut: "nl", nld: "nl",
  vietnamese: "vi", vi: "vi", vie: "vi",
  thai: "th", th: "th", tha: "th",
  indonesian: "id", id: "id", ind: "id",
  malay: "ms", ms: "ms", may: "ms", msa: "ms",
  romanian: "ro", ro: "ro", rum: "ro", ron: "ro",
  hungarian: "hu", hu: "hu", hun: "hu",
  greek: "el", el: "el", gre: "el", ell: "el",
  hebrew: "he", he: "he", heb: "he",
  swedish: "sv", sv: "sv", swe: "sv",
  czech: "cs", cs: "cs", cze: "cs", ces: "cs",
  finnish: "fi", fi: "fi", fin: "fi",
  filipino: "tl", tagalog: "tl", fil: "tl", tl: "tl",
  ukrainian: "uk", uk: "uk", ukr: "uk",
  norwegian: "no", no: "no", nor: "no",
  danish: "da", da: "da", dan: "da",
};

function inferIsoFromText(value) {
  const words = String(value || "").toLowerCase().replace(/[^a-z]+/g, " ").trim().split(/\s+/);
  for (const w of words) {
    if (NAME_TO_ISO[w]) return NAME_TO_ISO[w];
  }
  return null;
}

function normalizeSubEntry(sub) {
  const url = sub.url || sub.file || "";
  const rawLabel = (sub.label && sub.label !== "Unknown") ? String(sub.label).trim() : "";
  const rawLang = (sub.lang && sub.lang !== "Unknown") ? String(sub.lang).trim() : "";
  let label = rawLabel || (rawLang.length > 2 ? rawLang : "");
  let srclang = inferIsoFromText(label || rawLang);

  if (!srclang && sub.srclang) {
    const code = String(sub.srclang).toLowerCase().trim();
    if (NAME_TO_ISO[code]) srclang = NAME_TO_ISO[code];
    else if (/^[a-z]{2}$/.test(code) && code !== "mi") srclang = code;
  }

  if (!label) {
    if (srclang && CODE_TO_NAME[srclang]) label = CODE_TO_NAME[srclang];
    else {
      const filename = url.split("/").pop() || "";
      const langMatch = filename.match(/[_.-]([a-z]{2,3})[_.-]?\d*\.[a-z]{2,4}$/i);
      const urlCode = langMatch?.[1]?.toLowerCase();
      if (urlCode && CODE_TO_NAME[urlCode]) {
        label = CODE_TO_NAME[urlCode];
        srclang = srclang || NAME_TO_ISO[urlCode];
      } else {
        const urlLower = url.toLowerCase();
        for (const [code, name] of Object.entries(CODE_TO_NAME)) {
          if (code.length >= 3 && (urlLower.includes(`_${code}`) || urlLower.includes(`/${code}/`) || urlLower.includes(`-${code}.`) || urlLower.includes(`-${code}_`))) {
            label = name;
            srclang = srclang || NAME_TO_ISO[code];
            break;
          }
        }
      }
    }
  }

  const finalLabel = label || (rawLang || "Unknown");
  const finalIso = srclang || "und";
  return {
    label: finalLabel,
    lang: finalLabel,
    srclang: finalIso,
    url,
    ...(sub.default ? { default: true } : {}),
    ...(sub.referer ? { referer: sub.referer } : {}),
  };
}

function normalizeMiruro(rawRes, mode = 'embed') {
  const data = rawRes;
  const nativeStreams = [];
  const embedStreams = [];
  const subtitles = [];
  let intro = { start: 0, end: 0 };
  let outro = { start: 0, end: 0 };

  const captureSkip = (s) => {
    if (s.intro && (s.intro.start || s.intro.end) && !intro.end) {
      intro = { start: Number(s.intro.start) || 0, end: Number(s.intro.end) || 0 };
    }
    if (s.outro && (s.outro.start || s.outro.end) && !outro.end) {
      outro = { start: Number(s.outro.start) || 0, end: Number(s.outro.end) || 0 };
    }
  };

  if (Array.isArray(data.streams)) {
    for (const s of data.streams) {
      if (!s?.url) continue;
      if (s.type === "hls" || s.url.includes(".m3u8")) {
        nativeStreams.push({ ...s, type: "hls", url: s.url });
        captureSkip(s);
      } else if (s.type === "mp4") {
        nativeStreams.push({ ...s, type: "mp4", url: s.url });
        captureSkip(s);
      } else if (s.type === "embed") {
        embedStreams.push({ ...s, type: "embed", url: s.url });
        captureSkip(s);
      }
    }
  }
  if (Array.isArray(data.subtitles)) {
    for (const s of data.subtitles) {
      const u = s?.url || s?.file;
      if (u && s.kind !== 'thumbnails' && s.kind !== 'chapters' && !/thumbnails\.vtt(\?|$)/i.test(u)) {
        subtitles.push(normalizeSubEntry(s));
      }
    }
  }

  // Keep native HLS/MP4 ahead of embeds so TenZora never promotes an iframe over AnikoPlayer;
  // only return embed fallbacks in non-hls mode when no native stream exists.
  const streams = mode === 'hls'
    ? nativeStreams
    : (nativeStreams.length > 0 ? nativeStreams : embedStreams);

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

function playbackProviders(anilistId, audio, ep, embedOnly = false, mode = 'embed') {
  return [
    {
      name: "miruro",
      handler: miruroHandler,
      path: `/watch/miruro/${anilistId}/${audio}/miruro-${ep}${embedOnly ? '' : '?fast=true'}`,
      normalize: (data) => normalizeMiruro(data, mode),
    },
  ];
}

app.get('/api/watch/:anilistId/:lang/:ep', async (c) => {
  const { anilistId, lang, ep } = c.req.param();
  const audio = lang === 'dub' ? 'dub' : 'sub';
  const origin = new URL(c.req.url).origin;
  const mode = c.req.query('mode') || 'embed';
  const embedOnly = mode === 'embed';
  c.header('Cache-Control', 'no-store');
  c.header('X-Playback-Mode', embedOnly ? 'embed' : 'native');

  const providers = playbackProviders(anilistId, audio, ep, embedOnly, mode);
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
  const providers = playbackProviders(anilistId, audio, ep, false, 'hls');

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
    let targetRef;
    try { targetRef = `${new URL(targetUrl).origin}/`; } catch {}
    const candidateRefs = explicitRef ? [explicitRef] : [undefined, 'https://miruro.cx/', 'https://miruro.tv/', 'https://ultracloud.cc/', 'https://megaplay.buzz/', 'https://krussdomi.com/', 'https://vidtube.site/', 'https://flixcloud.cc/', ...(targetRef ? [targetRef] : [])];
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