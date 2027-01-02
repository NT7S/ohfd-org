/**
 * Geophysical & Ionospheric Collectors (`space_weather_log`, `ionosonde_log`, `skimmer_presence_log`).
 *
 * Fetches public, zero-key NOAA SWPC JSON feeds (F10.7 cm solar flux, planetary Kp/A-index,
 * DSCOVR solar wind Bz/Bt/speed, GOES X-ray flare flux, GOES >=10/>=100 MeV integral proton flux)
 * plus worldwide GIRO/NOAA ionosonde soundings (`prop.kc2g.com/api/stations.json`) and snapshots
 * live online OHFD skimmer presence on the 15-minute cron schedule so every OHFD spot (and every
 * non-heard online skimmer window) can be joined with ground-truth ionospheric conditions for
 * closed-loop propagation ML training.
 */

export const NOAA_F107_URL = "https://services.swpc.noaa.gov/json/f107_cm_flux.json";
export const NOAA_KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json";
export const NOAA_SW_MAG_URL = "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json";
export const NOAA_SW_SPEED_URL = "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json";
export const NOAA_GOES_XRAY_URL = "https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json";
export const NOAA_GOES_PROTON_URL = "https://services.swpc.noaa.gov/json/goes/primary/integral-protons-6-hour.json";
export const KC2G_IONOSONDE_URL = "https://prop.kc2g.com/api/stations.json";

export const SPACE_WEATHER_RETENTION_DAYS = 365;
export const PRESENCE_RETENTION_DAYS = 14;
export const IONOSONDE_RETENTION_DAYS = 14;
export const SPACE_WEATHER_HEARTBEAT_SEC = 3600;
export const IONOSONDE_MAX_AGE_SEC = 6 * 3600;
export const IONOSONDE_MIN_CONFIDENCE = 25;
const FETCH_TIMEOUT_MS = 8000;

export function isMissingSpaceWeatherTableError(err) {
  const msg = String(err instanceof Error ? err.message : err || "").toLowerCase();
  return msg.includes("no such table") && msg.includes("space_weather_log");
}

function isMissingColumnOrTableError(err) {
  const msg = String(err instanceof Error ? err.message : err || "").toLowerCase();
  return msg.includes("no such table") || msg.includes("no such column") || msg.includes("has no column");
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
 * Convert GOES 0.1-0.8 nm long-wavelength X-ray flux (W/m^2) into standard NOAA flare class
 * (A1.0 .. X99.9). Returns null if flux is non-positive or out of physical range.
 */
export function xrayFluxToClass(fluxWm2) {
  const f = parseFiniteNumber(fluxWm2);
  if (f === null || f <= 0 || f > 1e-1) return null;
  if (f < 1e-7) return `A${(f / 1e-8).toFixed(1)}`;
  if (f < 1e-6) return `B${(f / 1e-7).toFixed(1)}`;
  if (f < 1e-5) return `C${(f / 1e-6).toFixed(1)}`;
  if (f < 1e-4) return `M${(f / 1e-5).toFixed(1)}`;
  return `X${(f / 1e-4).toFixed(1)}`;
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

/**
 * Parse DSCOVR/ACE solar wind magnetic field (`bt`, `bz_gsm`) from
 * `products/summary/solar-wind-mag-field.json` (array of 1 object or single object).
 */
export function parseNoaaSwMagJson(data) {
  const items = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  let best = null;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const bt = parseFiniteNumber(item.bt ?? item.Bt);
    const bz = parseFiniteNumber(item.bz_gsm ?? item.Bz ?? item.bz);
    if (bt === null && bz === null) continue;
    if (bt !== null && (bt < 0 || bt > 200)) continue;
    if (bz !== null && (bz < -200 || bz > 200)) continue;
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (!best || tag >= best.timeTag) {
      best = {
        bt: bt === null ? null : Math.round(bt * 100) / 100,
        bzGsm: bz === null ? null : Math.round(bz * 100) / 100,
        timeTag: tag || null,
      };
    }
  }
  return best;
}

/**
 * Parse solar wind bulk speed (`proton_speed` / `WindSpeed` in km/s) from
 * `products/summary/solar-wind-speed.json`.
 */
export function parseNoaaSwSpeedJson(data) {
  const items = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  let best = null;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const spd = parseFiniteNumber(item.proton_speed ?? item.WindSpeed ?? item.speed);
    if (spd === null || spd < 100 || spd > 3000) continue;
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (!best || tag >= best.timeTag) {
      best = { swSpeed: Math.round(spd * 10) / 10, timeTag: tag || null };
    }
  }
  return best;
}

/**
 * Parse latest GOES primary X-ray flux (`0.1-0.8nm` long + `0.05-0.4nm` short) from
 * `json/goes/primary/xrays-6-hour.json`.
 */
export function parseNoaaGoesXrayJson(data) {
  if (!Array.isArray(data)) return null;
  let bestLong = null;
  let bestShort = null;
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const flux = parseFiniteNumber(item.flux);
    if (flux === null || flux <= 0 || flux > 1e-1) continue;
    const energy = String(item.energy || "").trim().toLowerCase();
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (energy === "0.1-0.8nm") {
      if (!bestLong || tag >= bestLong.timeTag) {
        bestLong = { flux, timeTag: tag || null };
      }
    } else if (energy === "0.05-0.4nm") {
      if (!bestShort || tag >= bestShort.timeTag) {
        bestShort = { flux, timeTag: tag || null };
      }
    }
  }
  if (!bestLong && !bestShort) return null;
  const xrayLong = bestLong ? Number(bestLong.flux.toExponential(3)) : null;
  const xrayShort = bestShort ? Number(bestShort.flux.toExponential(3)) : null;
  return {
    xrayLong,
    xrayShort,
    xrayClass: xrayLong !== null ? xrayFluxToClass(xrayLong) : null,
    timeTag: bestLong?.timeTag || bestShort?.timeTag || null,
  };
}

/**
 * Parse latest GOES primary integral proton flux (`>=10 MeV` and `>=100 MeV` in pfu) from
 * `json/goes/primary/integral-protons-6-hour.json`.
 */
export function parseNoaaGoesProtonJson(data) {
  if (!Array.isArray(data)) return null;
  let best10 = null;
  let best100 = null;
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const flux = parseFiniteNumber(item.flux);
    if (flux === null || flux < 0 || flux > 1e8) continue;
    const energy = String(item.energy || "").trim();
    const tag = typeof item.time_tag === "string" ? item.time_tag.trim() : "";
    if (energy === ">=10 MeV") {
      if (!best10 || tag >= best10.timeTag) {
        best10 = { flux, timeTag: tag || null };
      }
    } else if (energy === ">=100 MeV") {
      if (!best100 || tag >= best100.timeTag) {
        best100 = { flux, timeTag: tag || null };
      }
    }
  }
  if (!best10 && !best100) return null;
  return {
    proton10mev: best10 ? Number(best10.flux.toPrecision(4)) : null,
    proton100mev: best100 ? Number(best100.flux.toPrecision(4)) : null,
    timeTag: best10?.timeTag || best100?.timeTag || null,
  };
}

/**
 * Parse fresh worldwide GIRO / NOAA ionosonde soundings from `prop.kc2g.com/api/stations.json`.
 * Filters out stale (>6h), low-confidence (<25), or empty observations.
 */
export function parseKc2gStationsJson(data, nowSec) {
  if (!Array.isArray(data)) return [];
  const out = [];
  const seen = new Set();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const st = item.station;
    if (!st || typeof st !== "object") continue;
    const code = String(st.code || "").trim().toUpperCase().slice(0, 16);
    if (!code) continue;
    const rawTime = typeof item.time === "string" ? item.time.trim() : "";
    if (!rawTime) continue;
    const isoTime = rawTime.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(rawTime) ? rawTime : `${rawTime}Z`;
    const obsMs = Date.parse(isoTime);
    if (!Number.isFinite(obsMs)) continue;
    const obsSec = Math.floor(obsMs / 1000);
    if (nowSec - obsSec > IONOSONDE_MAX_AGE_SEC || obsSec > nowSec + 1800) continue;

    const lat = parseFiniteNumber(st.latitude);
    let lon = parseFiniteNumber(st.longitude);
    if (lat === null || lon === null || lat < -90 || lat > 90) continue;
    if (lon > 180 && lon <= 360) lon = lon - 360;
    if (lon < -180 || lon > 180) continue;

    const cs = parseFiniteNumber(item.cs);
    if (cs !== null && cs < IONOSONDE_MIN_CONFIDENCE) continue;

    const fof2 = parseFiniteNumber(item.fof2);
    const mufd = parseFiniteNumber(item.mufd);
    const hmf2 = parseFiniteNumber(item.hmf2);
    const foes = parseFiniteNumber(item.foes);
    const tec = parseFiniteNumber(item.tec);
    if (fof2 === null && mufd === null && foes === null) continue;

    const key = `${code}|${isoTime}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      obsTime: isoTime,
      stationCode: code,
      stationName: typeof st.name === "string" ? st.name.trim().slice(0, 80) : null,
      lat: Math.round(lat * 1000) / 1000,
      lon: Math.round(lon * 1000) / 1000,
      fof2: fof2 !== null && fof2 > 0 && fof2 < 30 ? Math.round(fof2 * 1000) / 1000 : null,
      mufd: mufd !== null && mufd > 0 && mufd < 80 ? Math.round(mufd * 1000) / 1000 : null,
      hmf2: hmf2 !== null && hmf2 > 50 && hmf2 < 1000 ? Math.round(hmf2 * 10) / 10 : null,
      foes: foes !== null && foes > 0 && foes < 30 ? Math.round(foes * 1000) / 1000 : null,
      tec: tec !== null && tec >= 0 && tec < 500 ? Math.round(tec * 1000) / 1000 : null,
      cs: cs === null ? null : Math.round(cs * 10) / 10,
      source: typeof item.source === "string" ? item.source.trim().slice(0, 24) : "kc2g",
    });
  }
  return out;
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
 * Fetch live NOAA SWPC geophysical snapshots (F10.7, Kp/A, DSCOVR Bz/Bt/speed, GOES X-ray,
 * GOES >=10/>=100 MeV protons) and store a deduplicated row in D1.
 * Never throws on upstream outages or pending migration.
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

  const [f107Res, kpRes, magRes, spdRes, xrayRes, protRes] = await Promise.allSettled([
    fetchJsonWithTimeout(NOAA_F107_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_KP_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_SW_MAG_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_SW_SPEED_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_GOES_XRAY_URL, fetchImpl),
    fetchJsonWithTimeout(NOAA_GOES_PROTON_URL, fetchImpl),
  ]);

  let f107 = null;
  let kp = null;
  let mag = null;
  let spd = null;
  let xray = null;
  let prot = null;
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

  if (magRes.status === "fulfilled") {
    mag = parseNoaaSwMagJson(magRes.value);
  } else {
    errors.push(`sw_mag_fetch:${magRes.reason?.message || magRes.reason}`);
  }

  if (spdRes.status === "fulfilled") {
    spd = parseNoaaSwSpeedJson(spdRes.value);
  } else {
    errors.push(`sw_speed_fetch:${spdRes.reason?.message || spdRes.reason}`);
  }

  if (xrayRes.status === "fulfilled") {
    xray = parseNoaaGoesXrayJson(xrayRes.value);
  } else {
    errors.push(`xray_fetch:${xrayRes.reason?.message || xrayRes.reason}`);
  }

  if (protRes.status === "fulfilled") {
    prot = parseNoaaGoesProtonJson(protRes.value);
  } else {
    errors.push(`proton_fetch:${protRes.reason?.message || protRes.reason}`);
  }

  if (!f107 && !kp && !mag && !spd && !xray && !prot) {
    logEvent?.("warn", "space_weather_fetch_failed", { errors });
    return { stored: false, reason: "fetch_failed", errors };
  }

  try {
    let prev = null;
    let hasExtendedCols = true;
    try {
      prev = await env.DB.prepare(
        "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, " +
          "bz_gsm, bt, sw_speed, sw_time_tag, " +
          "xray_long, xray_short, xray_class, xray_time_tag, " +
          "proton_10mev, proton_100mev, proton_time_tag " +
          "FROM space_weather_log ORDER BY ts DESC LIMIT 1"
      ).first();
    } catch (colErr) {
      if (!isMissingColumnOrTableError(colErr)) throw colErr;
      if (isMissingSpaceWeatherTableError(colErr)) throw colErr;
      hasExtendedCols = false;
      prev = await env.DB.prepare(
        "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag FROM space_weather_log ORDER BY ts DESC LIMIT 1"
      ).first();
    }

    const sfiVal = f107 ? f107.sfi : (prev?.sfi ?? null);
    const sfiTag = f107 ? f107.timeTag : (prev?.sfi_time_tag ?? null);
    const kpVal = kp ? kp.kp : (prev?.kp ?? null);
    const aVal = kp ? kp.aIndex : (prev?.a_index ?? null);
    const kpTag = kp ? kp.timeTag : (prev?.kp_time_tag ?? null);

    const bzVal = mag ? mag.bzGsm : (prev?.bz_gsm ?? null);
    const btVal = mag ? mag.bt : (prev?.bt ?? null);
    const swSpdVal = spd ? spd.swSpeed : (prev?.sw_speed ?? null);
    const swTag = mag?.timeTag || spd?.timeTag || (prev?.sw_time_tag ?? null);

    const xrLongVal = xray ? xray.xrayLong : (prev?.xray_long ?? null);
    const xrShortVal = xray ? xray.xrayShort : (prev?.xray_short ?? null);
    const xrClassVal = xray ? xray.xrayClass : (prev?.xray_class ?? null);
    const xrTag = xray ? xray.timeTag : (prev?.xray_time_tag ?? null);

    const p10Val = prot ? prot.proton10mev : (prev?.proton_10mev ?? null);
    const p100Val = prot ? prot.proton100mev : (prev?.proton_100mev ?? null);
    const pTag = prot ? prot.timeTag : (prev?.proton_time_tag ?? null);

    const unchanged =
      prev &&
      prev.sfi === sfiVal &&
      prev.sfi_time_tag === sfiTag &&
      prev.kp === kpVal &&
      prev.a_index === aVal &&
      prev.kp_time_tag === kpTag &&
      (!hasExtendedCols ||
        (prev.bz_gsm === bzVal &&
          prev.bt === btVal &&
          prev.sw_speed === swSpdVal &&
          prev.sw_time_tag === swTag &&
          prev.xray_long === xrLongVal &&
          prev.xray_class === xrClassVal &&
          prev.xray_time_tag === xrTag &&
          prev.proton_10mev === p10Val &&
          prev.proton_time_tag === pTag)) &&
      nowSec - Number(prev.ts || 0) < SPACE_WEATHER_HEARTBEAT_SEC;

    if (unchanged) {
      return {
        stored: false,
        reason: "unchanged",
        sfi: sfiVal,
        kp: kpVal,
        a_index: aVal,
        bz_gsm: bzVal,
        xray_class: xrClassVal,
        errors,
      };
    }

    if (hasExtendedCols) {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO space_weather_log " +
          "(ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, " +
          "bz_gsm, bt, sw_speed, sw_time_tag, " +
          "xray_long, xray_short, xray_class, xray_time_tag, " +
          "proton_10mev, proton_100mev, proton_time_tag, source) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'noaa_swpc')"
      )
        .bind(
          nowSec,
          sfiVal,
          sfiTag,
          kpVal,
          aVal,
          kpTag,
          bzVal,
          btVal,
          swSpdVal,
          swTag,
          xrLongVal,
          xrShortVal,
          xrClassVal,
          xrTag,
          p10Val,
          p100Val,
          pTag
        )
        .run();
    } else {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO space_weather_log (ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, source) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'noaa_swpc')"
      )
        .bind(nowSec, sfiVal, sfiTag, kpVal, aVal, kpTag)
        .run();
    }

    logEvent?.("info", "space_weather_stored", {
      snapshot_ts: nowSec,
      sfi: sfiVal,
      kp: kpVal,
      a_index: aVal,
      bz_gsm: bzVal,
      bt: btVal,
      sw_speed: swSpdVal,
      xray_class: xrClassVal,
      proton_10mev: p10Val,
      partial_errors: errors.length ? errors : undefined,
    });

    return {
      stored: true,
      ts: nowSec,
      sfi: sfiVal,
      kp: kpVal,
      a_index: aVal,
      bz_gsm: bzVal,
      bt: btVal,
      sw_speed: swSpdVal,
      xray_long: xrLongVal,
      xray_class: xrClassVal,
      proton_10mev: p10Val,
      errors,
    };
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
 * Fetch fresh GIRO / NOAA ionosonde soundings from `prop.kc2g.com/api/stations.json`
 * and upsert deduplicated rows into `ionosonde_log`. Never throws on upstream outage.
 */
export async function fetchAndStoreIonosonde({
  env,
  nowSec = Math.floor(Date.now() / 1000),
  fetchImpl = globalThis.fetch,
  logEvent = null,
}) {
  if (!env?.DB || typeof fetchImpl !== "function") {
    return { stored: 0, reason: "unavailable" };
  }

  let rawData;
  try {
    rawData = await fetchJsonWithTimeout(KC2G_IONOSONDE_URL, fetchImpl);
  } catch (err) {
    logEvent?.("warn", "ionosonde_fetch_failed", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { stored: 0, reason: "fetch_failed" };
  }

  const stations = parseKc2gStationsJson(rawData, nowSec);
  if (!stations.length) {
    return { stored: 0, parsed: 0, reason: "empty" };
  }

  let inserted = 0;
  try {
    const stmt = env.DB.prepare(
      "INSERT OR IGNORE INTO ionosonde_log " +
        "(fetched_ts, obs_time, station_code, station_name, lat, lon, fof2, mufd, hmf2, foes, tec, cs, source) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const s of stations) {
      const r = await stmt
        .bind(
          nowSec,
          s.obsTime,
          s.stationCode,
          s.stationName,
          s.lat,
          s.lon,
          s.fof2,
          s.mufd,
          s.hmf2,
          s.foes,
          s.tec,
          s.cs,
          s.source
        )
        .run();
      inserted += Number(r.meta?.changes || 0);
    }
    logEvent?.("info", "ionosonde_stored", {
      snapshot_ts: nowSec,
      fresh_parsed: stations.length,
      newly_inserted: inserted,
    });
    return { stored: inserted, parsed: stations.length };
  } catch (err) {
    if (isMissingColumnOrTableError(err)) {
      logEvent?.("warn", "ionosonde_migration_pending", {});
      return { stored: 0, reason: "migration_pending" };
    }
    logEvent?.("warn", "ionosonde_store_error", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { stored: inserted, reason: "db_error" };
  }
}

/**
 * Snapshot all currently online OHFD skimmers & their active listening bands into
 * `skimmer_presence_log` (provides ML negative examples: who was listening and did NOT hear a spot).
 */
export async function snapshotSkimmerPresence({
  env,
  nowSec = Math.floor(Date.now() / 1000),
  onlineWindowSec = 1500,
  parseBandTsMap,
  sortBandsCanonical,
  safeJsonArray,
  logEvent = null,
}) {
  if (!env?.DB) return { stored: 0, reason: "unavailable" };

  try {
    const cutoff = nowSec - onlineWindowSec;
    const res = await env.DB.prepare(
      "SELECT callsign, grid, lat, lon, bands_json, band_ts_json, last_seen_ts " +
        "FROM skimmers WHERE last_seen_ts >= ? ORDER BY callsign ASC LIMIT 500"
    )
      .bind(cutoff)
      .all();

    const rows = res.results || [];
    if (!rows.length) return { stored: 0, online: 0 };

    const stmt = env.DB.prepare(
      "INSERT OR REPLACE INTO skimmer_presence_log (ts, callsign, grid, lat, lon, bands_json) " +
        "VALUES (?, ?, ?, ?, ?, ?)"
    );
    let stored = 0;
    for (const r of rows) {
      let bands;
      if (typeof parseBandTsMap === "function") {
        const bandTsMap = parseBandTsMap(r.band_ts_json, r.bands_json, r.last_seen_ts);
        const active = Object.entries(bandTsMap)
          .filter(([, info]) => nowSec - info.ts <= onlineWindowSec)
          .map(([b]) => b);
        bands = active.length > 0
          ? (sortBandsCanonical ? sortBandsCanonical(active) : active.sort())
          : (safeJsonArray ? safeJsonArray(r.bands_json) : []);
      } else {
        bands = safeJsonArray ? safeJsonArray(r.bands_json) : [];
      }
      if (!bands.length) continue;
      await stmt
        .bind(nowSec, r.callsign, r.grid, r.lat, r.lon, JSON.stringify(bands))
        .run();
      stored++;
    }

    logEvent?.("info", "skimmer_presence_snapshotted", { snapshot_ts: nowSec, online_skimmers: stored });
    return { stored, online: rows.length };
  } catch (err) {
    if (isMissingColumnOrTableError(err)) {
      logEvent?.("warn", "skimmer_presence_migration_pending", {});
      return { stored: 0, reason: "migration_pending" };
    }
    logEvent?.("warn", "skimmer_presence_error", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { stored: 0, reason: "db_error" };
  }
}

function numOrNull(v) {
  return v === null || v === undefined ? null : Number(v);
}

/**
 * Query latest + recent space-weather snapshots for `GET /api/v1/space-weather`.
 */
export async function querySpaceWeather({ env, nowSec, limit = 24 }) {
  const safeLimit = Math.max(1, Math.min(168, Number(limit) || 24));
  try {
    let res;
    try {
      res = await env.DB.prepare(
        "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, " +
          "bz_gsm, bt, sw_speed, sw_time_tag, " +
          "xray_long, xray_short, xray_class, xray_time_tag, " +
          "proton_10mev, proton_100mev, proton_time_tag, source " +
          "FROM space_weather_log ORDER BY ts DESC LIMIT ?"
      )
        .bind(safeLimit)
        .all();
    } catch (colErr) {
      if (!isMissingColumnOrTableError(colErr) || isMissingSpaceWeatherTableError(colErr)) throw colErr;
      res = await env.DB.prepare(
        "SELECT ts, sfi, sfi_time_tag, kp, a_index, kp_time_tag, source " +
          "FROM space_weather_log ORDER BY ts DESC LIMIT ?"
      )
        .bind(safeLimit)
        .all();
    }

    const rows = (res.results || []).map((r) => ({
      ts: Number(r.ts),
      ts_utc: new Date(Number(r.ts) * 1000).toISOString(),
      sfi: numOrNull(r.sfi),
      sfi_time_tag: r.sfi_time_tag || null,
      kp: numOrNull(r.kp),
      a_index: numOrNull(r.a_index),
      kp_time_tag: r.kp_time_tag || null,
      bz_gsm: numOrNull(r.bz_gsm),
      bt: numOrNull(r.bt),
      sw_speed: numOrNull(r.sw_speed),
      sw_time_tag: r.sw_time_tag || null,
      xray_long: numOrNull(r.xray_long),
      xray_short: numOrNull(r.xray_short),
      xray_class: r.xray_class || null,
      xray_time_tag: r.xray_time_tag || null,
      proton_10mev: numOrNull(r.proton_10mev),
      proton_100mev: numOrNull(r.proton_100mev),
      proton_time_tag: r.proton_time_tag || null,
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
