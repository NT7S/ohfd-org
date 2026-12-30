-- Closed-loop RF Spot-ACK queue (OHFD Schema 7.0 PageAck).
-- Spotter bridges enqueue confirmed/rejected outcomes here; authenticated opt-in TX gateways
-- atomically lease one item per band, transmit an OHFD30 Schema 7.0 frame, and mark completion.

CREATE TABLE IF NOT EXISTS spot_ack_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key      TEXT NOT NULL UNIQUE,
  created_ts      INTEGER NOT NULL,
  expires_ts      INTEGER NOT NULL,
  target_call     TEXT NOT NULL,
  reason          INTEGER NOT NULL,
  band            TEXT NOT NULL,
  rx_call_best    TEXT NOT NULL,
  rx_snr_db       REAL,
  tx_grid         TEXT,
  tx_lat          REAL,
  tx_lon          REAL,
  reference       TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  leased_by       TEXT,
  leased_ts       INTEGER,
  lease_until_ts  INTEGER,
  last_failed_by  TEXT,
  sent_ts         INTEGER,
  detail          TEXT
);

CREATE INDEX IF NOT EXISTS idx_spot_ack_queue_status_band
  ON spot_ack_queue(status, band, created_ts);
CREATE INDEX IF NOT EXISTS idx_spot_ack_queue_expires
  ON spot_ack_queue(expires_ts);
CREATE INDEX IF NOT EXISTS idx_spot_ack_queue_created
  ON spot_ack_queue(created_ts DESC);
CREATE INDEX IF NOT EXISTS idx_spot_ack_queue_target_band_ts
  ON spot_ack_queue(target_call, band, reason, created_ts DESC);
