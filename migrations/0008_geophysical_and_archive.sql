-- Migration 0008: Enriched NOAA SWPC geophysical fields, live KC2G/GIRO ionosonde snapshots,
-- skimmer online-presence log (for ML negative path examples), and R2 permanent archive watermarks.
--
-- D1 holds a rolling hot window (90d spots, 365d space weather, 14d presence & ionosonde) while
-- every completed UTC day is permanently exported as gzipped NDJSON to the `ohfd-archive` R2 bucket
-- BEFORE any D1 retention prune is allowed to delete those rows.

-- 1. Enrich space_weather_log with DSCOVR solar wind (Bz/Bt/speed), GOES X-ray flare flux,
--    and GOES >=10/>=100 MeV integral proton flux (PCA / radio blackout indicators).
ALTER TABLE space_weather_log ADD COLUMN bz_gsm REAL;
ALTER TABLE space_weather_log ADD COLUMN bt REAL;
ALTER TABLE space_weather_log ADD COLUMN sw_speed REAL;
ALTER TABLE space_weather_log ADD COLUMN sw_time_tag TEXT;
ALTER TABLE space_weather_log ADD COLUMN xray_long REAL;
ALTER TABLE space_weather_log ADD COLUMN xray_short REAL;
ALTER TABLE space_weather_log ADD COLUMN xray_class TEXT;
ALTER TABLE space_weather_log ADD COLUMN xray_time_tag TEXT;
ALTER TABLE space_weather_log ADD COLUMN proton_10mev REAL;
ALTER TABLE space_weather_log ADD COLUMN proton_100mev REAL;
ALTER TABLE space_weather_log ADD COLUMN proton_time_tag TEXT;

-- 2. Periodic online skimmer presence snapshots (15-min cadence).
--    Essential for propagation ML: tells us which receivers were actively listening on which bands
--    and did NOT hear a transmission (true negative examples alongside `spots`).
CREATE TABLE IF NOT EXISTS skimmer_presence_log (
  ts          INTEGER NOT NULL,
  callsign    TEXT NOT NULL,
  grid        TEXT NOT NULL,
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  bands_json  TEXT NOT NULL,
  PRIMARY KEY (ts, callsign)
);

CREATE INDEX IF NOT EXISTS idx_skimmer_presence_ts ON skimmer_presence_log(ts DESC);

-- 3. Worldwide GIRO / NOAA ionosonde snapshots via prop.kc2g.com (foF2, MUF(3000)F2, hmF2, foEs, TEC).
--    Deduplicated by (station_code, obs_time) so hourly polls never store duplicate soundings.
CREATE TABLE IF NOT EXISTS ionosonde_log (
  fetched_ts    INTEGER NOT NULL,
  obs_time      TEXT NOT NULL,
  station_code  TEXT NOT NULL,
  station_name  TEXT,
  lat           REAL NOT NULL,
  lon           REAL NOT NULL,
  fof2          REAL,
  mufd          REAL,
  hmf2          REAL,
  foes          REAL,
  tec           REAL,
  cs            REAL,
  source        TEXT,
  PRIMARY KEY (station_code, obs_time)
);

CREATE INDEX IF NOT EXISTS idx_ionosonde_fetched_ts ON ionosonde_log(fetched_ts DESC);

-- 4. Permanent R2 archive watermarks (tracks every UTC day verified written to `ohfd-archive`).
--    The daily retention prune refuses to delete any day from D1 until its watermark exists here.
CREATE TABLE IF NOT EXISTS archive_watermarks (
  dataset      TEXT NOT NULL,
  day_utc      TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  row_count    INTEGER NOT NULL,
  bytes_gz     INTEGER NOT NULL,
  archived_ts  INTEGER NOT NULL,
  PRIMARY KEY (dataset, day_utc)
);

CREATE INDEX IF NOT EXISTS idx_archive_watermarks_day ON archive_watermarks(dataset, day_utc DESC);
