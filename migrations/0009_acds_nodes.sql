-- Live ACDS Responder Nodes directory (shared with ohf2800.org /api/v1/nodes)
CREATE TABLE IF NOT EXISTS acds_nodes (
  callsign       TEXT PRIMARY KEY,
  grid           TEXT NOT NULL DEFAULT '',
  lat            REAL,
  lon            REAL,
  band           TEXT NOT NULL DEFAULT '',
  dial_hz        INTEGER NOT NULL DEFAULT 0,
  mode           TEXT NOT NULL DEFAULT 'wide',
  state          TEXT NOT NULL DEFAULT 'idle',
  commands_json  TEXT NOT NULL DEFAULT '[]',
  schedule_note  TEXT NOT NULL DEFAULT '',
  station_note   TEXT NOT NULL DEFAULT '',
  software       TEXT NOT NULL DEFAULT '',
  qso_count_24h  INTEGER NOT NULL DEFAULT 0,
  last_qso_utc   TEXT NOT NULL DEFAULT '',
  token_hash     TEXT NOT NULL DEFAULT '',
  first_seen_ts  INTEGER NOT NULL,
  last_seen_ts   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_acds_nodes_last_seen ON acds_nodes(last_seen_ts DESC);
