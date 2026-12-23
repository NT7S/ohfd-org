# OHFD.ORG — OHFD Live Skimmer Directory, Telemetry & WASM TX Hub

Community portal for [`open-hf-2800`](https://github.com/NT7S/open-hf-2800) **OHFD30 / OHFD60 / OHFD120** asynchronous deep-SNR weak-signal HF beacons and telemetry, hosted on Cloudflare Workers + Static Assets + D1.

## Features

- **QRSS-Plus–Style Skimmer Directory (`/`):** Live band matrix (`160m`–`4m`), self-hosted SVG world map, automatic green/amber/offline heartbeat aging, plus PR-editable `data/static_skimmers.json` for IonoSpotter / KiwiSDR / OpenWebRX+ stations.
- **Browser WASM Audio Generator (`/tx/`):** 100% client-side `6.2 KB` `ohfd_encode.wasm` supporting all 3 tiers and 8 schemas, live WebAudio playback, `.wav` export with SNR/drift simulation, and Arduino `Etherkit JTEncode v1.6.0` code generation.
- **Live Telemetry & Sub-Milliwatt Club (`/spots`):** Opt-in spot feed (`POST /api/v1/spot`) with server-side deduplication, Maidenhead great-circle distance, solar/weather/balloon/POTA telemetry chips, and the `≤ 0 dBm` (`km/mW`) leaderboard.
- **Quickstart & Calling Dials (`/start`):** Copyable USB dial frequencies (`160m`–`4m`), 10-minute `ohfd-decode` skimmer recipes, and links to `JTEncode v1.6.0` and the **Sundial** solar beacon.

## Adding Your Skimmer (Static Listing)

If you run IonoSpotter, a KiwiSDR, or OpenWebRX+ and aren't sending automatic heartbeats via `ohfd-decode --directory-url https://ohfd.org`, open a PR adding an entry to [`data/static_skimmers.json`](data/static_skimmers.json):

```json
{
  "callsign": "YOURCALL",
  "grid": "CN85kc",
  "bands": ["20m", "30m", "40m"],
  "software": "IonoSpotter",
  "rig": "KiwiSDR",
  "antenna": "EFHW 40-10m",
  "web_url": "https://your-station-url.example",
  "notes": "24/7 Pacific NW monitor"
}
```

## Public API

- `GET /api/v1/health` — Liveness check
- `GET /api/v1/bands` — Canonical OHFD calling frequencies (`160m`–`4m`)
- `GET /api/v1/skimmers[?band=20m]` — Merged live + static skimmer directory (`Cache-Control: max-age=30`)
- `POST /api/v1/heartbeat` — Opt-in 10-minute skimmer heartbeat (`≤ 2 KB` JSON, optional soft `token` ownership)
- `GET /api/v1/spots[?band=20m&tier=OHFD30&submw=1&limit=50]` — Recent spots + Sub-Milliwatt Club leaderboard
- `POST /api/v1/spot` — Opt-in decoded spot ingestion (`≤ 4 KB` JSON, 25s server-side deduplication)

## Local Testing & Deployment

```bash
# Run unit & API integration tests (Node 20+, zero dependencies)
npm test

# Apply D1 migrations & deploy via Wrangler
npx wrangler d1 migrations apply ohfd-db --remote
npx wrangler deploy
```

## License

MIT License — Copyright (c) 2026 Jason Milldrum (`NT7S`) and `open-hf-2800` contributors.
