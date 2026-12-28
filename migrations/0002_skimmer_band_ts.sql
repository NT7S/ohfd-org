-- Track per-band heartbeat timestamps so multi-process skimmers (e.g. separate
-- ohfd-decode instances for 40m, 30m, 20m under the same callsign) merge cleanly
-- instead of overwriting each other.
ALTER TABLE skimmers ADD COLUMN band_ts_json TEXT NOT NULL DEFAULT '{}';
