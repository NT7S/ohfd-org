/**
 * Strict input validation, bounded JSON reading, sanitization, and Web Crypto helpers.
 */

import { VALID_BAND_SET, freqHzToBand, gridToLatLon, normalizeGrid } from "./geo.js";

const PLACEHOLDER_CALLS = new Set([
  "N0CALL",
  "NOCALL",
  "MYCALL",
  "TEST",
  "CALLSIGN",
  "XXXX",
  "W1AW-TEST",
]);

// Strict ITU Article 19 amateur callsign structure:
// Core callsign = prefix ([A-Z]{1,2} | [0-9][A-Z]{1,2} | [A-Z][0-9]) + 1..4 digits + 1..5 letters.
// Allows optional slash prefix/portable modifiers (e.g. NT7S/P, VE7/NT7S/P, W1AW/7) and -SSID (0..15).
// Rejects random false-decode garbage like RGT9IW5P (3-letter prefix / interleaved digits).
const ITU_CORE_CALLSIGN_RE = /^(?:[A-Z]{1,2}|[0-9][A-Z]{1,2}|[A-Z][0-9])[0-9]{1,4}[A-Z]{1,5}$/;
const SLASH_MOD_RE = /^[A-Z0-9]{1,5}$/;
const SSID_SUFFIX_RE = /-(?:[0-9]|1[0-5])$/;
const VALID_TIERS = new Set(["OHFD30", "OHFD60", "OHFD120"]);

/**
 * Read a JSON request body safely with a hard byte cap (never buffers unbounded streams).
 */
export async function readJsonBody(request, maxBytes) {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} byte limit` };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "Empty request body" };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} byte limit` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(merged));
  } catch {
    return { ok: false, status: 400, error: "Invalid UTF-8 or malformed JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "JSON body must be an object" };
  }
  return { ok: true, data: parsed };
}

/**
 * Strip control characters and angle brackets, collapse whitespace, and cap length.
 */
export function cleanText(raw, maxLen = 80) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Validate and normalize an amateur radio callsign (rejecting placeholder defaults).
 */
export function validateCallsign(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  if (s.length < 3 || s.length > 16) return null;
  const base = s.replace(SSID_SUFFIX_RE, "");
  if (base.includes("-")) return null;
  if (PLACEHOLDER_CALLS.has(s) || PLACEHOLDER_CALLS.has(base)) return null;
  const parts = base.split("/");
  if (parts.length < 1 || parts.length > 3) return null;
  if (parts.some((p) => !p || (!SLASH_MOD_RE.test(p) && !ITU_CORE_CALLSIGN_RE.test(p)))) return null;
  if (!parts.some((p) => ITU_CORE_CALLSIGN_RE.test(p))) return null;
  if (parts.some((p) => PLACEHOLDER_CALLS.has(p))) return null;
  return s;
}

/**
 * Validate an optional public station URL (strictly https:// only to prevent XSS/SSRF links).
 */
export function validateWebUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: "" };
  if (typeof raw !== "string") return { ok: false, error: "web_url must be a string" };
  const trimmed = raw.trim();
  if (trimmed.length > 200) return { ok: false, error: "web_url exceeds 200 chars" };
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") {
      return { ok: false, error: "web_url must use https://" };
    }
    if (!u.hostname || u.hostname === "localhost" || u.hostname.endsWith(".local")) {
      return { ok: false, error: "web_url must be a public hostname" };
    }
    return { ok: true, value: u.toString() };
  } catch {
    return { ok: false, error: "web_url is not a valid URL" };
  }
}

/**
 * SHA-256 hex digest using Web Crypto.
 */
export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time comparison of two equal-length hex digests.
 */
export function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

/**
 * Validate a POST /api/v1/heartbeat payload.
 */
export function validateHeartbeat(body) {
  const callsign = validateCallsign(body.callsign);
  if (!callsign) {
    return { ok: false, error: "Invalid or placeholder callsign" };
  }
  const grid = normalizeGrid(body.grid);
  if (!grid) {
    return { ok: false, error: "grid must be a valid 4- or 6-character Maidenhead locator" };
  }
  const coords = gridToLatLon(grid);

  // Accept bands[] directly and/or derive from dials_hz[]
  const bandSet = new Set();
  if (Array.isArray(body.bands)) {
    for (const rawBand of body.bands.slice(0, 16)) {
      if (typeof rawBand === "string") {
        const b = rawBand.trim().toLowerCase();
        if (VALID_BAND_SET.has(b)) bandSet.add(b);
      }
    }
  }
  const dials = [];
  if (Array.isArray(body.dials_hz)) {
    for (const rawDial of body.dials_hz.slice(0, 16)) {
      const hz = Math.round(Number(rawDial));
      if (Number.isFinite(hz) && hz >= 1800000 && hz <= 71000000) {
        dials.push(hz);
        const derived = freqHzToBand(hz);
        if (derived) bandSet.add(derived);
      }
    }
  }
  if (bandSet.size === 0) {
    return { ok: false, error: "At least one valid HF/6m/4m band or dial_hz is required" };
  }

  const webUrl = validateWebUrl(body.web_url);
  if (!webUrl.ok) return { ok: false, error: webUrl.error };

  let spots24h = 0;
  if (body.spots_24h !== undefined && body.spots_24h !== null) {
    const n = Number(body.spots_24h);
    if (!Number.isInteger(n) || n < 0 || n > 1000000) {
      return { ok: false, error: "spots_24h must be a non-negative integer" };
    }
    spots24h = n;
  }

  let token = null;
  if (body.token !== undefined && body.token !== null && body.token !== "") {
    if (typeof body.token !== "string" || body.token.length < 8 || body.token.length > 128) {
      return { ok: false, error: "token must be 8..128 characters if provided" };
    }
    token = body.token;
  }

  return {
    ok: true,
    value: {
      callsign,
      grid,
      lat: coords.lat,
      lon: coords.lon,
      bands: [...bandSet],
      dials_hz: dials,
      software: cleanText(body.software, 48) || "ohfd-decode",
      rig: cleanText(body.rig, 64),
      antenna: cleanText(body.antenna, 64),
      web_url: webUrl.value,
      spots_24h: spots24h,
      token,
    },
  };
}

/**
 * Validate optional telemetry sub-object for a decoded OHFD spot.
 */
function sanitizeTelemetry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const numFields = [
    ["voltage_v", 0, 30],
    ["temp_c", -80, 100],
    ["pressure_hpa", 850, 1100],
    ["humidity_pct", 0, 100],
    ["wind_kt", 0, 200],
    ["altitude_m", -500, 50000],
    ["speed_kt", 0, 300],
    ["course_deg", 0, 360],
    ["alarm_flags", 0, 63],
    ["caps", 0, 255],
    ["digital_bits", 0, 63],
    ["status_bits", 0, 3],
    ["category", 0, 15],
    ["lat", -90, 90],
    ["lon", -180, 180],
    ["gps_even_sec", 0, 58],
    ["grid8_suffix", 0, 99],
    ["freq_hz", 1800000, 450000000],
    ["activity_ref", 0, 0x7ffff],
    ["check_in_status", 0, 8],
    ["lat_sub7", 0, 127],
    ["lon_sub7", 0, 127],
    ["sub_id", 0, 7],
    ["reason", 0, 7],
    ["severity", 0, 15],
    ["needs_mask", 0, 15],
    ["headcount_bucket", 0, 15],
    ["battery_v", 0, 15],
    ["net_freq_hz", 1800000, 450000000],
    ["aux11", 0, 2047],
  ];
  const intOnlyKeys = new Set([
    "gps_even_sec",
    "grid8_suffix",
    "freq_hz",
    "activity_ref",
    "check_in_status",
    "lat_sub7",
    "lon_sub7",
    "sub_id",
    "reason",
    "severity",
    "needs_mask",
    "headcount_bucket",
    "net_freq_hz",
    "aux11",
  ]);
  for (const [key, min, max] of numFields) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n >= min && n <= max) {
        if (intOnlyKeys.has(key)) {
          if (Number.isInteger(n) && (key !== "gps_even_sec" || n % 2 === 0)) {
            out[key] = n;
          }
        } else {
          out[key] = key === "lat" || key === "lon"
            ? Math.round(n * 1e4) / 1e4
            : Math.round(n * 100) / 100;
        }
      }
    }
  }
  const strFields = [
    ["tag", 12],
    ["text", 24],
    ["band", 8],
    ["mode", 12],
    ["activity", 20],
    ["check_in_status_label", 16],
    ["kind", 24],
    ["target_call", 12],
    ["reason_label", 20],
    ["net_band", 8],
    ["net_mode_label", 12],
    ["call_suffix", 6],
  ];
  for (const [key, maxLen] of strFields) {
    if (typeof raw[key] === "string") {
      const t = cleanText(raw[key], maxLen);
      if (t) out[key] = t;
    }
  }
  if (typeof raw.bits38 === "string" && /^[0-9a-fA-F]{1,12}$/.test(raw.bits38.trim())) {
    out.bits38 = raw.bits38.trim().toLowerCase();
  }
  if (typeof raw.gps_live === "boolean") {
    out.gps_live = raw.gps_live;
  }
  if (typeof raw.gps_stale === "boolean") {
    out.gps_stale = raw.gps_stale;
  }
  if (Array.isArray(raw.channels) && raw.channels.length === 4) {
    const ch = raw.channels.map((v) => Math.round(Number(v)));
    if (ch.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
      out.channels = ch;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Validate a POST /api/v1/spot payload.
 */
export function validateSpot(body, nowSec) {
  const txCall = validateCallsign(body.tx_call ?? body.callsign);
  if (!txCall) return { ok: false, error: "Invalid tx_call" };

  const rxCall = validateCallsign(body.rx_call);
  if (!rxCall) return { ok: false, error: "Invalid rx_call" };

  const rxGrid = normalizeGrid(body.rx_grid);
  if (!rxGrid) return { ok: false, error: "Invalid rx_grid" };

  let txGrid = null;
  const rawTxGrid = body.tx_grid ?? body.grid;
  if (rawTxGrid !== undefined && rawTxGrid !== null && rawTxGrid !== "" && rawTxGrid !== "NO_FIX") {
    txGrid = normalizeGrid(rawTxGrid);
    if (!txGrid) return { ok: false, error: "Invalid tx_grid" };
  }

  let txSsid = 0;
  if (body.tx_ssid !== undefined && body.tx_ssid !== null) {
    const n = Number(body.tx_ssid);
    if (!Number.isInteger(n) || n < 0 || n > 15) {
      return { ok: false, error: "tx_ssid must be an integer 0..15" };
    }
    txSsid = n;
  }

  let txPwrDbm = null;
  const rawPwr = body.tx_pwr_dbm ?? body.power_dbm;
  if (rawPwr !== undefined && rawPwr !== null) {
    const n = Number(rawPwr);
    if (!Number.isInteger(n) || n < -30 || n > 60) {
      return { ok: false, error: "tx_pwr_dbm must be an integer -30..60 or null" };
    }
    txPwrDbm = n;
  }

  const tier = typeof body.tier === "string" ? body.tier.trim().toUpperCase() : "";
  if (!VALID_TIERS.has(tier)) {
    return { ok: false, error: "tier must be OHFD30, OHFD60, or OHFD120" };
  }

  let schemaId = 0;
  const rawSchema = body.schema_id ?? body.schema;
  if (rawSchema !== undefined && rawSchema !== null) {
    const n = Number(rawSchema);
    if (!Number.isInteger(n) || n < 0 || n > 7) {
      return { ok: false, error: "schema_id must be an integer 0..7" };
    }
    schemaId = n;
  }

  const freqHz = Math.round(Number(body.freq_hz));
  if (!Number.isFinite(freqHz) || freqHz < 1800000 || freqHz > 71000000) {
    return { ok: false, error: "freq_hz must be within 1.8..71.0 MHz" };
  }
  const band = freqHzToBand(freqHz);
  if (!band) {
    return { ok: false, error: "freq_hz is outside supported OHFD amateur bands" };
  }

  const snrDb = Number(body.snr_db);
  if (!Number.isFinite(snrDb) || snrDb < -45 || snrDb > 60) {
    return { ok: false, error: "snr_db must be between -45 and +60 dB" };
  }

  let ts = nowSec;
  if (body.ts_utc !== undefined && body.ts_utc !== null) {
    const parsedTs =
      typeof body.ts_utc === "number"
        ? Math.floor(body.ts_utc)
        : Math.floor(Date.parse(String(body.ts_utc)) / 1000);
    if (!Number.isFinite(parsedTs) || Math.abs(parsedTs - nowSec) > 3600) {
      return { ok: false, error: "ts_utc must be within +/- 1 hour of current UTC time" };
    }
    ts = parsedTs;
  }

  let token = null;
  if (body.token !== undefined && body.token !== null && body.token !== "") {
    if (typeof body.token !== "string" || body.token.length < 8 || body.token.length > 128) {
      return { ok: false, error: "token must be 8..128 characters if provided" };
    }
    token = body.token;
  }

  return {
    ok: true,
    value: {
      ts,
      tx_call: txCall,
      tx_ssid: txSsid,
      tx_grid: txGrid,
      tx_pwr_dbm: txPwrDbm,
      tier,
      schema_id: schemaId,
      telemetry: sanitizeTelemetry(body.telemetry),
      rx_call: rxCall,
      rx_grid: rxGrid,
      band,
      freq_hz: freqHz,
      snr_db: Math.round(snrDb * 10) / 10,
      token,
    },
  };
}
