/**
 * Permanent R2 Dataset Archiver & Safe Archive-Before-Prune Engine (`ohfd-archive`).
 *
 * Exports every completed UTC day from D1 into immutable gzipped NDJSON files in R2:
 *   v1/spots/YYYY/MM/spots-YYYY-MM-DD.ndjson.gz
 *   v1/space_weather/YYYY/MM/space_weather-YYYY-MM-DD.ndjson.gz
 *   v1/skimmer_presence/YYYY/MM/skimmer_presence-YYYY-MM-DD.ndjson.gz
 *   v1/ionosonde/YYYY/MM/ionosonde-YYYY-MM-DD.ndjson.gz
 *   v1/manifest.json
 *
 * Invariant: when `env.ARCHIVE` is bound, retention pruning NEVER deletes a D1 row whose UTC day
 * has not been verified written to R2 (`env.ARCHIVE.head`) and recorded in `archive_watermarks`.
 */

import {
  IONOSONDE_RETENTION_DAYS,
  PRESENCE_RETENTION_DAYS,
  SPACE_WEATHER_RETENTION_DAYS,
} from "./space_weather.js";

const PAGE_SIZE = 2000;

export const ARCHIVE_DATASETS = [
  {
    name: "spots",
    table: "spots",
    tsCol: "ts",
    orderBy: "ts ASC, id ASC",
    selectCols:
      "id, dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, " +
      "rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw",
  },
  {
    name: "space_weather",
    table: "space_weather_log",
    tsCol: "ts",
    orderBy: "ts ASC",
    selectCols:
      "ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, " +
      "bz_gsm, bt, sw_speed, sw_time_tag, " +
      "xray_long, xray_short, xray_class, xray_time_tag, " +
      "proton_10mev, proton_100mev, proton_time_tag, source",
  },
  {
    name: "skimmer_presence",
    table: "skimmer_presence_log",
    tsCol: "ts",
    orderBy: "ts ASC, callsign ASC",
    selectCols: "ts, callsign, grid, lat, lon, bands_json",
  },
  {
    name: "ionosonde",
    table: "ionosonde_log",
    tsCol: "fetched_ts",
    orderBy: "fetched_ts ASC, station_code ASC, obs_time ASC",
    selectCols:
      "fetched_ts, obs_time, station_code, station_name, lat, lon, fof2, mufd, hmf2, foes, tec, cs, source",
  },
];

function isMissingSchemaError(err) {
  const msg = String(err instanceof Error ? err.message : err || "").toLowerCase();
  return msg.includes("no such table") || msg.includes("no such column");
}

export function dayUtcToBoundsSec(dayUtc) {
  const startMs = Date.parse(`${dayUtc}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return null;
  const startSec = Math.floor(startMs / 1000);
  return { startSec, endSec: startSec + 86400 };
}

export function buildArchiveKey(datasetName, dayUtc) {
  const [yyyy, mm] = dayUtc.split("-");
  return `v1/${datasetName}/${yyyy}/${mm}/${datasetName}-${dayUtc}.ndjson.gz`;
}

export async function gzipString(text) {
  const input = new TextEncoder().encode(text);
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  await writer.write(input);
  await writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return { bytes: new Uint8Array(buf), rawBytes: input.byteLength };
}

function normalizeRowForArchive(datasetName, row) {
  if (datasetName === "spots") {
    let telemetry = null;
    if (typeof row.telemetry_json === "string" && row.telemetry_json) {
      try {
        telemetry = JSON.parse(row.telemetry_json);
      } catch {
        telemetry = row.telemetry_json;
      }
    }
    return {
      id: Number(row.id),
      dedupe_key: row.dedupe_key,
      ts: Number(row.ts),
      ts_utc: new Date(Number(row.ts) * 1000).toISOString(),
      tx_call: row.tx_call,
      tx_ssid: Number(row.tx_ssid || 0),
      tx_grid: row.tx_grid ?? null,
      tx_pwr_dbm: row.tx_pwr_dbm === null || row.tx_pwr_dbm === undefined ? null : Number(row.tx_pwr_dbm),
      tier: row.tier,
      schema_id: Number(row.schema_id || 0),
      telemetry,
      rx_call: row.rx_call,
      rx_grid: row.rx_grid,
      band: row.band,
      freq_hz: Number(row.freq_hz),
      snr_db: Number(row.snr_db),
      distance_km: row.distance_km === null || row.distance_km === undefined ? null : Number(row.distance_km),
      km_per_mw: row.km_per_mw === null || row.km_per_mw === undefined ? null : Number(row.km_per_mw),
    };
  }
  if (datasetName === "skimmer_presence") {
    let bands = [];
    if (typeof row.bands_json === "string") {
      try {
        bands = JSON.parse(row.bands_json);
      } catch {
        bands = [];
      }
    }
    return {
      ts: Number(row.ts),
      ts_utc: new Date(Number(row.ts) * 1000).toISOString(),
      callsign: row.callsign,
      grid: row.grid,
      lat: Number(row.lat),
      lon: Number(row.lon),
      bands,
    };
  }
  if (datasetName === "space_weather") {
    return {
      ...row,
      ts: Number(row.ts),
      ts_utc: new Date(Number(row.ts) * 1000).toISOString(),
    };
  }
  return {
    ...row,
    fetched_ts: Number(row.fetched_ts),
    fetched_utc: new Date(Number(row.fetched_ts) * 1000).toISOString(),
  };
}

async function fetchDayRows(db, ds, startSec, endSec) {
  const rows = [];
  let offset = 0;
  while (true) {
    const res = await db
      .prepare(
        `SELECT ${ds.selectCols} FROM ${ds.table} ` +
          `WHERE ${ds.tsCol} >= ? AND ${ds.tsCol} < ? ` +
          `ORDER BY ${ds.orderBy} LIMIT ? OFFSET ?`
      )
      .bind(startSec, endSec, PAGE_SIZE, offset)
      .all();
    const batch = res.results || [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return rows;
}

/**
 * Archive every completed UTC day (`< today_utc`) not yet in `archive_watermarks` into R2.
 * Verifies each object with `ARCHIVE.head(key)` before recording its watermark.
 */
export async function archiveCompletedDays({
  env,
  nowSec = Math.floor(Date.now() / 1000),
  maxDaysPerDataset = 14,
  logEvent = null,
}) {
  if (!env?.DB || !env?.ARCHIVE) {
    return { archived: 0, skipped: true, reason: !env?.ARCHIVE ? "no_archive_binding" : "no_db" };
  }

  const todayStartSec = Math.floor(nowSec / 86400) * 86400;
  const results = [];
  let totalArchived = 0;

  for (const ds of ARCHIVE_DATASETS) {
    let pendingDays = [];
    try {
      const res = await env.DB.prepare(
        `SELECT DISTINCT strftime('%Y-%m-%d', ${ds.tsCol}, 'unixepoch') AS day_utc ` +
          `FROM ${ds.table} ` +
          `WHERE ${ds.tsCol} < ? ` +
          `AND strftime('%Y-%m-%d', ${ds.tsCol}, 'unixepoch') NOT IN ` +
          `(SELECT day_utc FROM archive_watermarks WHERE dataset = ?) ` +
          `ORDER BY day_utc ASC LIMIT ?`
      )
        .bind(todayStartSec, ds.name, maxDaysPerDataset)
        .all();
      pendingDays = (res.results || []).map((r) => r.day_utc).filter(Boolean);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        logEvent?.("warn", "archive_schema_pending", { dataset: ds.name });
        continue;
      }
      logEvent?.("warn", "archive_query_error", {
        dataset: ds.name,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const dayUtc of pendingDays) {
      const bounds = dayUtcToBoundsSec(dayUtc);
      if (!bounds) continue;
      try {
        const rows = await fetchDayRows(env.DB, ds, bounds.startSec, bounds.endSec);
        if (!rows.length) continue;

        const ndjson =
          rows.map((r) => JSON.stringify(normalizeRowForArchive(ds.name, r))).join("\n") + "\n";
        const { bytes: gzBytes, rawBytes } = await gzipString(ndjson);
        const key = buildArchiveKey(ds.name, dayUtc);
        const archivedUtc = new Date(nowSec * 1000).toISOString();

        await env.ARCHIVE.put(key, gzBytes, {
          httpMetadata: {
            contentType: "application/x-ndjson",
            contentEncoding: "gzip",
          },
          customMetadata: {
            dataset: ds.name,
            day_utc: dayUtc,
            row_count: String(rows.length),
            bytes_raw: String(rawBytes),
            bytes_gz: String(gzBytes.byteLength),
            archived_utc: archivedUtc,
          },
        });

        // Verify the object landed in R2 before recording the watermark.
        const head = await env.ARCHIVE.head(key);
        if (!head || Number(head.size) !== gzBytes.byteLength) {
          throw new Error(`R2 head verification mismatch for ${key}`);
        }

        await env.DB.prepare(
          "INSERT OR REPLACE INTO archive_watermarks (dataset, day_utc, r2_key, row_count, bytes_gz, archived_ts) " +
            "VALUES (?, ?, ?, ?, ?, ?)"
        )
          .bind(ds.name, dayUtc, key, rows.length, gzBytes.byteLength, nowSec)
          .run();

        totalArchived++;
        results.push({
          dataset: ds.name,
          day_utc: dayUtc,
          r2_key: key,
          row_count: rows.length,
          bytes_gz: gzBytes.byteLength,
        });
      } catch (err) {
        logEvent?.("error", "archive_day_failed", {
          dataset: ds.name,
          day_utc: dayUtc,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (totalArchived > 0) {
    try {
      const summary = await env.DB.prepare(
        "SELECT dataset, COUNT(*) AS days, SUM(row_count) AS total_rows, SUM(bytes_gz) AS total_bytes_gz, " +
          "MIN(day_utc) AS first_day_utc, MAX(day_utc) AS last_day_utc " +
          "FROM archive_watermarks GROUP BY dataset ORDER BY dataset ASC"
      ).all();
      const manifest = {
        schema_version: 1,
        updated_utc: new Date(nowSec * 1000).toISOString(),
        datasets: Object.fromEntries(
          (summary.results || []).map((r) => [
            r.dataset,
            {
              days: Number(r.days || 0),
              total_rows: Number(r.total_rows || 0),
              total_bytes_gz: Number(r.total_bytes_gz || 0),
              first_day_utc: r.first_day_utc || null,
              last_day_utc: r.last_day_utc || null,
            },
          ])
        ),
      };
      await env.ARCHIVE.put("v1/manifest.json", JSON.stringify(manifest, null, 2) + "\n", {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
    } catch (err) {
      logEvent?.("warn", "archive_manifest_update_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
    }

    logEvent?.("info", "archive_completed_days", {
      archived_files: totalArchived,
      files: results,
    });
  }

  return { archived: totalArchived, files: results };
}

/**
 * Safely prune D1 rows older than retention cutoffs.
 *
 * When `env.ARCHIVE` is bound, ONLY deletes rows whose UTC day is explicitly confirmed in
 * `archive_watermarks` AND verified present in R2 (`env.ARCHIVE.head`). If R2 archiving failed
 * for a day, those rows remain safely in D1 until archiving succeeds.
 */
export async function pruneRetainedTablesSafely({
  env,
  nowSec = Math.floor(Date.now() / 1000),
  spotRetentionDays = 90,
  logEvent = null,
}) {
  const specs = [
    { name: "spots", table: "spots", tsCol: "ts", retentionDays: Math.max(1, spotRetentionDays) },
    { name: "space_weather", table: "space_weather_log", tsCol: "ts", retentionDays: SPACE_WEATHER_RETENTION_DAYS },
    { name: "skimmer_presence", table: "skimmer_presence_log", tsCol: "ts", retentionDays: PRESENCE_RETENTION_DAYS },
    { name: "ionosonde", table: "ionosonde_log", tsCol: "fetched_ts", retentionDays: IONOSONDE_RETENTION_DAYS },
  ];

  const deleted = {};

  for (const sp of specs) {
    const cutoffSec = nowSec - sp.retentionDays * 86400;
    const cutoffDayUtc = new Date(cutoffSec * 1000).toISOString().slice(0, 10);
    let count = 0;

    try {
      if (!env?.ARCHIVE) {
        // Fallback for unit-test environments without an R2 binding
        const r = await env.DB.prepare(`DELETE FROM ${sp.table} WHERE ${sp.tsCol} < ?`)
          .bind(cutoffSec)
          .run();
        count = Number(r.meta?.changes || 0);
      } else {
        // Only prune UTC days strictly older than cutoffDayUtc that are verified in BOTH
        // `archive_watermarks` and R2 itself.
        const wmRes = await env.DB.prepare(
          "SELECT day_utc, r2_key FROM archive_watermarks " +
            "WHERE dataset = ? AND day_utc < ? ORDER BY day_utc ASC"
        )
          .bind(sp.name, cutoffDayUtc)
          .all();

        for (const wm of wmRes.results || []) {
          const bounds = dayUtcToBoundsSec(wm.day_utc);
          if (!bounds || bounds.endSec > cutoffSec) continue;
          const head = await env.ARCHIVE.head(wm.r2_key);
          if (!head || Number(head.size) <= 0) {
            logEvent?.("warn", "prune_skipped_missing_r2_object", {
              dataset: sp.name,
              day_utc: wm.day_utc,
              r2_key: wm.r2_key,
            });
            continue;
          }
          const r = await env.DB.prepare(
            `DELETE FROM ${sp.table} WHERE ${sp.tsCol} >= ? AND ${sp.tsCol} < ?`
          )
            .bind(bounds.startSec, bounds.endSec)
            .run();
          count += Number(r.meta?.changes || 0);
        }
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) {
        logEvent?.("warn", "safe_prune_error", {
          dataset: sp.name,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    deleted[sp.name] = count;
  }

  return deleted;
}
