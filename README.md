# miruro-1

Cloudflare Workers anime streaming API scraper.

## Domains
| Priority | URL |
|----------|-----|
| Primary  | `https://miruro.cx` |
| Fallback | `https://miruro.tv` |

## Endpoints
| Route | Description |
|-------|-------------|
| `GET /` | API info & routes |
| `GET /metadata/:id?source=anilist\|mal` | Anime metadata |
| `GET /map/:anilistId` | Cross-platform ID mappings |
| `GET /episodes/:anilistId` | Episode list (sub/dub) |
| `GET /watch/miruro/:id/:audio/miruro-:ep` | Direct stream extraction |
| `GET /api/watch/:anilistId/:lang/:ep` | Unified playback endpoint |
| `GET /api/hls/:anilistId/:lang/:ep` | Resolved HLS playlist |
| `GET /api/subtitles?url=` | Subtitle converter (ASS/SRT→WebVTT) |
| `GET /api/proxy?url=&referer=` | Media CORS proxy |

## Setup
```bash
npm install
npm run dev      # local dev
npm run deploy   # deploy to Cloudflare
```

## GitHub Upload
```bash
git init && git add . && git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/miruro-1.git
git push -u origin main
```