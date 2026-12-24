## Add / Update Skimmer Station Listing

If you are adding or updating a static skimmer in `data/static_skimmers.json`, fill out the details below (or delete this section for code/docs PRs).

- **Callsign:** `YOURCALL`
- **Maidenhead Grid (4 or 6 char):** `e.g. CN85kc or JO60`
- **Monitored OHFD Bands:** `e.g. 40m, 30m, 20m`
- **Receiver / Decoder Software:** `e.g. IonoSpotter / KiwiSDR + ohfd-decode / OpenWebRX+`
- **Public Station URL (optional, `https://` only):** `https://...`

### Checklist
- [ ] Added one valid JSON object to the array in `data/static_skimmers.json` (watch for trailing commas!)
- [ ] `callsign` is my real amateur callsign (not a placeholder like `N0CALL`)
- [ ] `grid` is a valid 4- or 6-character Maidenhead locator
- [ ] `bands` uses canonical lowercase band names (`160m`, `80m`, `60m`, `40m`, `30m`, `20m`, `17m`, `15m`, `12m`, `10m`, `6m`, `4m`)
- [ ] `web_url` (if provided) uses `https://` and points to a public host
- [ ] Station is actively monitoring canonical OHFD Narrow calling frequencies (2500–2700 Hz in USB-DATA)

### Example Entry (`data/static_skimmers.json`)
```json
{
  "callsign": "YOURCALL",
  "grid": "CN85kc",
  "bands": ["40m", "30m", "20m"],
  "software": "IonoSpotter",
  "rig": "KiwiSDR / Broadband SDR",
  "antenna": "EFHW 40-10m",
  "web_url": "https://your-station.example/",
  "notes": "24/7 OHFD30/60/120 skimmer (City, Region)"
}
```
