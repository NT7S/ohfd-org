-- Migration 0007: Historical NOAA SWPC space-weather snapshots for closed-loop HF propagation ML.
-- Populated every 15 minutes by the Cloudflare Cron Trigger ("*/15 * * * *") with F10.7 solar flux
-- (SFU), planetary Kp index, and running A-index. Retained for 365 days (~500 KB/year) so every
-- OHFD spot and skimmer window can be joined with live ionospheric conditions for model training.

CREATE TABLE IF NOT EXISTS space_weather_log (
  ts            INTEGER PRIMARY KEY,
  sfi           REAL,
  sfi_time_tag  TEXT,
  kp            REAL,
  a_index       INTEGER,
  kp_time_tag   TEXT,
  source        TEXT NOT NULL DEFAULT 'noaa_swpc'
);

CREATE INDEX IF NOT EXISTS idx_space_weather_ts ON space_weather_log(ts DESC);
