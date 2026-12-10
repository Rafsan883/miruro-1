import { providerFetch as fetch } from './network.js';
import { getMedia } from './anilist.js';

const ARM = "https://arm.haglund.dev/api/v2/ids";

function hashFranchiseId(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h << 5) - h + str.charCodeAt(i) | 0; return h >>> 0; }

async function fetchARM(anilistId) {
  const res = await fetch(`${ARM}?source=anilist&id=${anilistId}`, { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } }).catch(() => null);
  if (!res || !res.ok) return null;
  return res.json().catch(() => null);
}

async function fetchAniListRelations(anilistId) {
  const q = `query($id:Int){Media(id:$id,type:ANIME){id synonyms relations{edges{relationType(version:2) node{id type format title{romaji english native} relations{edges{relationType(version:2) node{id type format title{romaji english native}}}}}}}}}`;
  try {
    const res = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ query: q, variables: { id: Number(anilistId) } }) });
    if (!res.ok) return null;
    return (await res.json()).data?.Media ?? null;
  } catch { return null; }
}

export async function mapAnimeIds(anilistId) {
  const [arm, media, alRel] = await Promise.all([fetchARM(anilistId), getMedia(anilistId).catch(() => null), fetchAniListRelations(anilistId)]);
  const malId = media?.idMal ?? arm?.myanimelist ?? null;
  const synonyms = [...(media?.synonyms ?? [])];
  if (alRel?.synonyms) for (const s of alRel.synonyms) if (!synonyms.includes(s)) synonyms.push(s);
  const franchiseMap = new Map();
  if (alRel?.relations?.edges) {
    for (const e1 of alRel.relations.edges) {
      if (!franchiseMap.has(e1.node.id)) franchiseMap.set(e1.node.id, { relation: e1.relationType, anilistId: e1.node.id, title: e1.node.title.romaji || e1.node.title.english, type: e1.node.type, format: e1.node.format });
      if (e1.node.relations?.edges) for (const e2 of e1.node.relations.edges) { if (e2.node.id !== Number(anilistId) && !franchiseMap.has(e2.node.id)) franchiseMap.set(e2.node.id, { relation: e2.relationType, anilistId: e2.node.id, title: e2.node.title.romaji || e2.node.title.english, type: e2.node.type, format: e2.node.format }); }
    }
  }
  const thetvdbId = arm?.thetvdb ?? null;
  return { mappings: { id: Number(anilistId), title: media?.title?.english || media?.title?.romaji, type: arm?.media ?? null, format: media?.format ?? null, episodes: media?.episodes ?? null, malId, aniId: Number(anilistId), anidbId: arm?.anidb ?? null, kitsuId: arm?.kitsu ?? null, imdbId: arm?.imdb ?? null, themoviedbId: arm?.themoviedb ?? null, thetvdbId, livechartId: arm?.livechart ?? null, franchiseAnchor: thetvdbId ? `tvdb:${thetvdbId}` : null, franchiseId: thetvdbId ? hashFranchiseId(`tvdb:${thetvdbId}`) : null, synonyms, franchise: Array.from(franchiseMap.values()) } };
}
