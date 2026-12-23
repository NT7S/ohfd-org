-- OHFD Live (ohfd.org) D1 schema — v1
-- Skimmer directory heartbeats, decoded telemetry spots, and stateless rate limits.

CREATE TABLE IF NOT EXISTS skimmers (
  callsign      TEXT PRIMARY KEY,
  grid          TEXT NOT NULL,
  lat           REAL NOT NULL,
  lon           REAL NOT NULL,
  region        TEXT NOT NULL,
  bands_json    TEXT NOT NULL,
  dials_json    TEXT NOT NULL DEFAULT '[]',
  software      TEXT NOT NULL DEFAULT '',
  rig           TEXT NOT NULL DEFAULT '',
  antenna       TEXT NOT NULL DEFAULT '',
  web_url       TEXT NOT NULL DEFAULT '',
  spots_24h     INTEGER NOT NULL DEFAULT 0,
  token_hash    TEXT,
  first_seen_ts INTEGER NOT NULL,
  last_seen_ts  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skimmers_last_seen ON skimmers(last_seen_ts DESC);

CREATE TABLE IF NOT EXISTS spots (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key     TEXT NOT NULL UNIQUE,
  ts             INTEGER NOT NULL,
  tx_call        TEXT NOT NULL,
  tx_ssid        INTEGER NOT NULL DEFAULT 0,
  tx_grid        TEXT,
  tx_pwr_dbm     INTEGER,
  tier           TEXT NOT NULL,
  schema_id      INTEGER NOT NULL DEFAULT 0,
  telemetry_json TEXT,
  rx_call        TEXT NOT NULL,
  rx_grid        TEXT NOT NULL,
  band           TEXT NOT NULL,
  freq_hz        INTEGER NOT NULL,
  snr_db         REAL NOT NULL,
  distance_km    REAL,
  km_per_mw      REAL
);

CREATE INDEX IF NOT EXISTS idx_spots_ts ON spots(ts DESC);
CREATE INDEX IF NOT EXISTS idx_spots_band_ts ON spots(band, ts DESC);
CREATE INDEX IF NOT EXISTS idx_spots_submw ON spots(tx_pwr_dbm, km_per_mw DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  key       TEXT PRIMARY KEY,
  count     INTEGER NOT NULL DEFAULT 1,
  window_ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_ts);
