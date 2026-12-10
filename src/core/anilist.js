import { providerFetch as fetch } from './network.js';

function cacheMedia(id, media) {
  resolved.set(id, { data: media, expiresAt: Date.now() + (media.status === 'FINISHED' ? 86400000 : 300000) });
  if (resolved.size > 500) resolved.delete(resolved.keys().next().value);
}

const resolved = new Map();
const inflight = new Map();
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ANIZIP = 'https://api.ani.zip/mappings';
const AL_STATUS_MAP = { RELEASING: "RELEASING", FINISHED: "FINISHED", NOT_YET_RELEASED: "NOT_YET_RELEASED", CANCELLED: "FINISHED", HIATUS: "HIATUS" };

async function fetchFromAniList(id) {
  const q = `query($id:Int){Media(id:$id,type:ANIME){id idMal title{english romaji native userPreferred} coverImage{extraLarge large medium color} bannerImage description(asHtml:false) genres duration averageScore isAdult countryOfOrigin status format episodes seasonYear startDate{year month day} synonyms nextAiringEpisode{episode airingAt timeUntilAiring}}}`;
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
    body: JSON.stringify({ query: q, variables: { id } }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const json = await res.json();
  return json.data?.Media ?? null;
}

async function fetchFromAniZip(id) {
  const res = await fetch(`${ANIZIP}?anilist_id=${id}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  const data = await res.json();
  if (data.mappings?.anilist_id != null && Number(data.mappings.anilist_id) !== id) return null;
  const title = { english: data.titles?.en || null, romaji: data.titles?.['x-jat'] || null, native: data.titles?.ja || null };
  if (!Object.values(title).some(v => typeof v === 'string' && v.trim())) return null;
  const poster = data.images?.find(i => i.coverType === 'Poster')?.url || null;
  return {
    id, idMal: Number(data.mappings?.mal_id) || null, title,
    coverImage: { extraLarge: poster, large: poster, medium: poster },
    bannerImage: poster, description: null, genres: [], duration: null, averageScore: null,
    characters: { edges: [] }, recommendations: { nodes: [] }, relations: { edges: [] }, studios: { nodes: [] },
    type: 'ANIME', status: 'RELEASING', format: data.mappings?.type?.toUpperCase() || null,
    episodes: Number(data.episodeCount) || null, seasonYear: null, startDate: null, nextAiringEpisode: null,
    synonyms: [...new Set(Object.values(title).filter(Boolean))],
  };
}

export async function getMedia(anilistId) {
  const id = Number(anilistId);
  if (resolved.has(id) && resolved.get(id).expiresAt > Date.now()) return resolved.get(id).data;
  resolved.delete(id);
  if (inflight.has(id)) return inflight.get(id);
  const promise = (async () => {
    const primary = await fetchFromAniList(id);
    if (primary) { const media = { ...primary, id, status: AL_STATUS_MAP[primary.status] || 'RELEASING', synonyms: primary.synonyms || [] }; cacheMedia(id, media); return media; }
    const mapped = await fetchFromAniZip(id).catch(() => null);
    if (mapped) { cacheMedia(id, mapped); return mapped; }
    throw new Error(`No data found for AniList ID ${id}`);
  })().finally(() => inflight.delete(id));
  inflight.set(id, promise);
  return promise;
}

export function forgetMedia(anilistId) { resolved.delete(Number(anilistId)); }
