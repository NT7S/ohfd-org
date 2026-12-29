-- Spotter Bridges (POTA v1; SOTAwatch / WWFF ready)
-- Adds skimmer origin verification, cached park validation, atomic cross-skimmer
-- deduplication claims, persistent circuit-breaker state, and structured audit log.

ALTER TABLE skimmers ADD COLUMN last_ip_hash TEXT;

CREATE TABLE IF NOT EXISTS pota_park_cache (
  reference      TEXT PRIMARY KEY,
  exists_in_pota INTEGER NOT NULL DEFAULT 0,
  active         INTEGER NOT NULL DEFAULT 0,
  name           TEXT NOT NULL DEFAULT '',
  grid6          TEXT,
  lat            REAL,
  lon            REAL,
  location_desc  TEXT NOT NULL DEFAULT '',
  fetched_ts     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pota_park_cache_fetched ON pota_park_cache(fetched_ts);

CREATE TABLE IF NOT EXISTS spot_bridge_claims (
  claim_key        TEXT PRIMARY KEY,
  bridge           TEXT NOT NULL,
  activator        TEXT NOT NULL,
  reference        TEXT NOT NULL,
  last_freq_khz    TEXT NOT NULL,
  last_mode        TEXT NOT NULL,
  last_op_mode     TEXT NOT NULL,
  first_ts         INTEGER NOT NULL,
  last_ts          INTEGER NOT NULL,
  skimmer_count    INTEGER NOT NULL DEFAULT 1,
  status           TEXT NOT NULL DEFAULT 'claimed',
  upstream_spot_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_spot_bridge_claims_last_ts ON spot_bridge_claims(last_ts);

CREATE TABLE IF NOT EXISTS bridge_state (
  bridge             TEXT PRIMARY KEY,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  open_until_ts      INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  updated_ts         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS spot_bridge_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  bridge       TEXT NOT NULL,
  bridge_mode  TEXT NOT NULL,
  tx_call      TEXT NOT NULL,
  rx_call      TEXT NOT NULL,
  reference    TEXT NOT NULL,
  freq_khz     TEXT,
  spot_mode    TEXT,
  outcome      TEXT NOT NULL,
  http_status  INTEGER,
  detail       TEXT,
  payload_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_spot_bridge_log_ts ON spot_bridge_log(ts DESC);
CREATE INDEX IF NOT EXISTS idx_spot_bridge_log_bridge_ts ON spot_bridge_log(bridge, ts DESC);
CREATE INDEX IF NOT EXISTS idx_spot_bridge_log_bridge_id ON spot_bridge_log(bridge, id DESC);
