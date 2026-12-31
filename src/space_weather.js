/**
 * NOAA SWPC Space Weather Collector (`space_weather_log`).
 *
 * Fetches public, zero-key NOAA SWPC JSON feeds (F10.7 cm solar flux and planetary Kp / A-index)
 * on the 15-minute cron schedule and stores deduplicated snapshots in D1 so every OHFD spot and
 * online-skimmer window can be joined with ground-truth ionospheric conditions for closed-loop
 * propagation ML training and gateway path prediction.
 */

export const NOAA_F107_URL = "https://services.swpc.noaa.gov/json/f107_cm_flux.json";
export const NOAA_KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json";

export const SPACE_WEATHER_RETENTION_DAYS = 365;
export const SPACE_WEATHER_HEARTBEAT_SEC = 3600;
const FETCH_TIMEOUT_MS = 8000;

export function isMissingSpaceWeatherTableError(err) {
  const msg = String(err instanceof Error ? err.message : err || "").toLowerCase();
  return msg.includes("no such table") && msg.includes("space_weather_log");
}

function parseFiniteNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Standard NOAA Kp -> approximate planetary Ap conversion (matches `ohf-app/src/advisor.rs`).
 */
export function kpToApproxA(kp) {
  const tbl = [0, 4, 7, 15, 27, 48, 80, 140, 240, 400];
  const clamped = Math.max(0, Math.min(9, Number(kp) || 0));
  const lo = Math.floor(clamped);
  const hi = Math.min(9, lo + 1);
  const frac = clamped - lo;
  return Math.round(tbl[lo] + frac * (tbl[hi] - tbl[lo]));
}

/**
 * Parse latest F10.7 solar flux (SFU, 50..=400) from NOAA SWPC `f107_cm_flux.json`.
 */
export function parseNoaaF107Json(data) {
  if (!Array.isArray(data)) return null;
  let best = null;
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const flux = parseFiniteNumber(item.flux);
    if (flux === null || flux < 50 || flux > 400) continue;
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (!best || tag >= best.timeTag) {
      best = { sfi: Math.round(flux * 10) / 10, timeTag: tag || null };
    }
  }
  return best;
}

/**
 * Parse latest planetary Kp (0..=9) and running A-index (0..=400) from NOAA SWPC
 * `noaa-planetary-k-index.json`. Supports both the current SCN 26-21 array-of-objects
 * schema and the legacy 2D-array schema.
 */
export function parseNoaaKpJson(data) {
  if (!Array.isArray(data)) return null;

  // 1. Current SCN 26-21 array-of-objects format
  let bestObj = null;
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const kp = parseFiniteNumber(item.Kp ?? item.kp);
    if (kp === null || kp < 0 || kp > 9) continue;
    const aRaw = parseFiniteNumber(item.a_running ?? item.a_index);
    const aIndex =
      aRaw !== null && aRaw >= 0
        ? Math.round(Math.max(0, Math.min(400, aRaw)))
        : kpToApproxA(kp);
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (!bestObj || tag >= bestObj.timeTag) {
      bestObj = { kp: Math.round(kp * 100) / 100, aIndex, timeTag: tag || null };
    }
  }
  if (bestObj) return bestObj;

  // 2. Legacy 2D-array format: [["time_tag","Kp","a_running","station_count"], ...]
  let bestArr = null;
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    if (!Array.isArray(row) || row.length < 2) continue;
    const kp = parseFiniteNumber(row[1]);
    if (kp === null || kp < 0 || kp > 9) continue;
    const aRaw = row.length >= 3 ? parseFiniteNumber(row[2]) : null;
    const aIndex =
      aRaw !== null && aRaw >= 0
        ? Math.round(Math.max(0, Math.min(400, aRaw)))
        : kpToApproxA(kp);
    const tag = typeof row[0] === "string" ? row[0].trim() : "";
    if (!bestArr || tag >= bestArr.timeTag) {
      bestArr = { kp: Math.round(kp * 100) / 100, aIndex, timeTag: tag || null };
    }
  }
  return bestArr;
}

async function fetchJsonWithTimeout(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "User-Agent": "ohfd.org-spaceweather/1.0 (+https://ohfd.org)",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live NOAA SWPC F10.7 + Kp snapshots and store a deduplicated row in D1.
 * Never throws on upstream NOAA outages or pending migration.
 */
export async function fetchAndStoreSpaceWeather({
  env,
  nowSec = Math.floor(Date.now() / 1000),
  fetchImpl = globalThis.fetch,
  logEvent = null,
}) {
  if (!env?.DB || typeof fetchImpl !== "function") {
    return { stored: false, reason: "unavailable" };
  }

  const [f107Res, kpRes] = await Promise.allSettled([
    fetchJsonWithTimeout(NOAA_F107_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_KP_URL, fetchImpl),
  ]);

  let f107 = null;
  let kp = null;
  const errors = [];

  if (f107Res.status === "fulfilled") {
    f107 = parseNoaaF107Json(f107Res.value);
    if (!f107) errors.push("f107_parse_empty");
  } else {
    errors.push(`f107_fetch:${f107Res.reason?.message || f107Res.reason}`);
  }

  if (kpRes.status === "fulfilled") {
    kp = parseNoaaKpJson(kpRes.value);
    if (!kp) errors.push("kp_parse_empty");
  } else {
    errors.push(`kp_fetch:${kpRes.reason?.message || kpRes.reason}`);
  }

  if (!f107 && !kp) {
    logEvent?.("warn", "space_weather_fetch_failed", { errors });
    return { stored: false, reason: "fetch_failed", errors };
  }

  try {
    const prev = await env.DB.prepare(
      "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag FROM space_weather_log ORDER BY ts DESC LIMIT 1"
    ).first();

    const sfiVal = f107 ? f107.sfi : (prev?.sfi ?? null);
    const sfiTag = f107 ? f107.timeTag : (prev?.sfi_time_tag ?? null);
    const kpVal = kp ? kp.kp : (prev?.kp ?? null);
    const aVal = kp ? kp.aIndex : (prev?.a_index ?? null);
    const kpTag = kp ? kp.timeTag : (prev?.kp_time_tag ?? null);

    const unchanged =
      prev &&
      prev.sfi === sfiVal &&
      prev.sfi_time_tag === sfiTag &&
      prev.kp === kpVal &&
      prev.a_index === aVal &&
      prev.kp_time_tag === kpTag &&
      nowSec - Number(prev.ts || 0) < SPACE_WEATHER_HEARTBEAT_SEC;

    if (unchanged) {
      return { stored: false, reason: "unchanged", sfi: sfiVal, kp: kpVal, a_index: aVal, errors };
    }

    await env.DB.prepare(
      "INSERT OR REPLACE INTO space_weather_log (ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, source) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'noaa_swpc')"
    )
      .bind(nowSec, sfiVal, sfiTag, kpVal, aVal, kpTag)
      .run();

    logEvent?.("info", "space_weather_stored", {
      ts: nowSec,
      sfi: sfiVal,
      kp: kpVal,
      a_index: aVal,
      sfi_time_tag: sfiTag,
      kp_time_tag: kpTag,
      partial_errors: errors.length ? errors : undefined,
    });

    return { stored: true, ts: nowSec, sfi: sfiVal, kp: kpVal, a_index: aVal, errors };
  } catch (err) {
    if (isMissingSpaceWeatherTableError(err)) {
      logEvent?.("warn", "space_weather_migration_pending", {});
      return { stored: false, reason: "migration_pending" };
    }
    logEvent?.("warn", "space_weather_store_error", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { stored: false, reason: "db_error" };
  }
}

/**
 * Query latest + recent space-weather snapshots for `GET /api/v1/space-weather`.
 */
export async function querySpaceWeather({ env, nowSec, limit = 24 }) {
  const safeLimit = Math.max(1, Math.min(168, Number(limit) || 24));
  try {
    const res = await env.DB.prepare(
      "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, source " +
        "FROM space_weather_log ORDER BY ts DESC LIMIT ?"
    )
      .bind(safeLimit)
      .all();

    const rows = (res.results || []).map((r) => ({
      ts: Number(r.ts),
      ts_utc: new Date(Number(r.ts) * 1000).toISOString(),
      sfi: r.sfi === null || r.sfi === undefined ? null : Number(r.sfi),
      sfi_time_tag: r.sfi_time_tag || null,
      kp: r.kp === null || r.kp === undefined ? null : Number(r.kp),
      a_index: r.a_index === null || r.a_index === undefined ? null : Number(r.a_index),
      kp_time_tag: r.kp_time_tag || null,
      source: r.source || "noaa_swpc",
    }));

    return {
      ok: true,
      generated_at_utc: new Date(nowSec * 1000).toISOString(),
      latest: rows[0] || null,
      count: rows.length,
      history: rows,
    };
  } catch (err) {
    if (isMissingSpaceWeatherTableError(err)) {
      return {
        ok: true,
        generated_at_utc: new Date(nowSec * 1000).toISOString(),
        migration_pending: true,
        latest: null,
        count: 0,
        history: [],
      };
    }
    throw err;
  }
}
