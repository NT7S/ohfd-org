/**
 * OHFD -> POTA (pota.app) Self-Spot Bridge
 *
 * Defense-in-depth bridge converting decoded OHFD Schema 5 (SelfSpot) frames
 * into POTA spot submissions with:
 *   1. Explicit POTA park-reference parsing (US-0001..65535 + Top-12 entities 0001..16383)
 *   2. Spot freshness check (rejects buffered/replayed spots >180s old)
 *   3. Active skimmer IP-hash origin verification + anti-Sybil age floor
 *   4. Persistent atomic circuit breaker with half-open single-probe lease (401/403/429 / 3x 5xx)
 *   5. Atomic D1 cross-skimmer deduplication BEFORE park GET & POST (5 min same spot, 60 s QSY/QRT)
 *   6. Cached GET /park/{ref} validation with dedicated uncached GET rate caps & strict cache hygiene
 *   7. Atomic per-activator (6/hr) & global (30/hr) rate caps (namespaced for dry_run)
 *   8. Operating modes: off | dry_run | sink | canary | live
 */

import { distanceKm, gridToLatLon } from "../geo.js";
import { validateCallsign } from "../validate.js";

export const POTA_BRIDGE_NAME = "pota";

const VALID_MODES = new Set(["off", "dry_run", "sink", "canary", "live"]);

const POTA_TOP12_LIST = [
  "CA", "GB", "DE", "AU", "JP", "FR", "IT", "ES", "PL", "NL", "SE", "NZ",
];
const POTA_TOP12_ENTITIES = new Set(POTA_TOP12_LIST);

const POTA_DIRECT_MODES = new Set([
  "CW", "SSB", "FM", "AM", "FT8", "FT4", "JS8", "RTTY", "PSK", "OLIVIA",
]);

const POTA_DATA_MODES = new Set(["OHF500", "OHF2800", "JTTY", "OTHER"]);

const DEFAULT_SAME_COOLDOWN_SEC = 300;        // 5 min for identical (activator, ref, freq, mode)
const DEFAULT_QSY_COOLDOWN_SEC = 60;          // 60 s for QSY or QRT transition
const DEFAULT_SKIMMER_ONLINE_SEC = 3600;      // skimmer must have heartbeated within 60 min
const DEFAULT_PARK_HIT_TTL_SEC = 24 * 3600;   // 24 h cache for existing parks
const DEFAULT_PARK_MISS_TTL_SEC = 3600;       // 1 h negative cache for 404/null parks
const DEFAULT_CB_ERROR_THRESHOLD = 3;         // 3 consecutive 5xx/network errors trips breaker
const DEFAULT_CB_COOLDOWN_SEC = 15 * 60;      // 15 min circuit breaker open window
const HALF_OPEN_PROBE_LEASE_SEC = 15;         // single-probe lease when breaker expires
const DEFAULT_HTTP_TIMEOUT_MS = 4000;
const MAX_SPOT_PAST_AGE_SEC = 180;            // reject buffered spots >3 min old
const MAX_SPOT_FUTURE_SKEW_SEC = 60;          // reject future-skewed spots >60 s ahead
const QRT_INHERIT_MAX_AGE_SEC = 6 * 3600;     // QRT may inherit freq/mode only from activations <=6h old
const DEFAULT_PARK_GET_GLOBAL_PER_HOUR = 60;  // hard cap on uncached GET /park/{ref} globally
const DEFAULT_PARK_GET_RX_PER_HOUR = 10;      // hard cap on uncached GET /park/{ref} per skimmer

const PARK_DIST_WARN_KM = 250;

function parsePositiveInt(raw, fallback, min = 1, max = 100000) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function parseNonNegativeInt(raw, fallback, max = 86400) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) return fallback;
  return n;
}

export function getPotaConfig(env) {
  const rawMode = String(env?.POTA_BRIDGE_MODE || "off").trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : "off";

  const canaryCalls = new Set(
    String(env?.POTA_CANARY_CALLS || "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
  );

  const trustedSkimmers = new Set(
    String(env?.POTA_TRUSTED_SKIMMERS || "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
  );

  const forceTestParkRaw = String(env?.POTA_FORCE_TEST_PARK || "0").trim().toUpperCase();
  const forceTestPark =
    forceTestParkRaw === "1" || forceTestParkRaw === "TRUE" || forceTestParkRaw === "K-TEST";

  const apiBase = String(env?.POTA_API_BASE || "https://api.pota.app").replace(/\/+$/, "");
  const sinkUrl = String(env?.POTA_BRIDGE_URL || "").trim();

  const defaultMinAge = mode === "live" ? 1800 : 0;

  return {
    mode,
    apiBase,
    sinkUrl,
    canaryCalls,
    trustedSkimmers,
    forceTestPark,
    sameCooldownSec: parsePositiveInt(env?.POTA_SAME_COOLDOWN_SEC, DEFAULT_SAME_COOLDOWN_SEC, 10, 3600),
    qsyCooldownSec: parsePositiveInt(env?.POTA_QSY_COOLDOWN_SEC, DEFAULT_QSY_COOLDOWN_SEC, 5, 3600),
    maxPerActivatorPerHour: parsePositiveInt(env?.POTA_MAX_PER_ACTIVATOR_PER_HOUR, 6, 1, 60),
    maxGlobalPerHour: parsePositiveInt(env?.POTA_MAX_GLOBAL_PER_HOUR, 30, 1, 600),
    maxParkGetsGlobalPerHour: parsePositiveInt(
      env?.POTA_MAX_PARK_GETS_GLOBAL_PER_HOUR,
      DEFAULT_PARK_GET_GLOBAL_PER_HOUR,
      1,
      600
    ),
    maxParkGetsRxPerHour: parsePositiveInt(
      env?.POTA_MAX_PARK_GETS_RX_PER_HOUR,
      DEFAULT_PARK_GET_RX_PER_HOUR,
      1,
      120
    ),
    minSkimmerAgeSec: parseNonNegativeInt(env?.POTA_MIN_SKIMMER_AGE_SEC, defaultMinAge, 86400),
    skimmerOnlineSec: parsePositiveInt(env?.POTA_SKIMMER_ONLINE_SEC, DEFAULT_SKIMMER_ONLINE_SEC, 60, 86400),
    cbErrorThreshold: parsePositiveInt(env?.POTA_CB_ERROR_THRESHOLD, DEFAULT_CB_ERROR_THRESHOLD, 1, 20),
    cbCooldownSec: parsePositiveInt(env?.POTA_CB_COOLDOWN_SEC, DEFAULT_CB_COOLDOWN_SEC, 30, 86400),
    httpTimeoutMs: parsePositiveInt(env?.POTA_HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS, 500, 15000),
  };
}

/**
 * Parse an explicit POTA park reference from Schema 5 `activity` / `activity_ref`.
 * Rejects park number 0 (US-0000, etc.) and non-explicit/non-POTA ranges.
 */
export function extractExplicitPotaRef(telemetry) {
  if (!telemetry || typeof telemetry !== "object") return null;

  if (Number.isInteger(telemetry.activity_ref)) {
    const raw = telemetry.activity_ref;
    if (raw >= 1 && raw <= 0xffff) {
      return `US-${String(raw).padStart(4, "0")}`;
    }
    if (raw >= 0x10000 && raw <= 0x3ffff) {
      const entityIdx = (raw - 0x10000) >> 14;
      const num = raw & 0x3fff;
      const code = POTA_TOP12_LIST[entityIdx];
      if (code && num >= 1) return `${code}-${String(num).padStart(4, "0")}`;
    }
    return null;
  }

  if (typeof telemetry.activity === "string") {
    const act = telemetry.activity.trim().toUpperCase();
    const m = act.match(/^([A-Z]{2})-(\d{4,5})$/);
    if (!m) return null;
    const prefix = m[1];
    const num = Number(m[2]);
    if (prefix === "US" && num >= 1 && num <= 65535) {
      return `US-${String(num).padStart(4, "0")}`;
    }
    if (POTA_TOP12_ENTITIES.has(prefix) && num >= 1 && num <= 16383) {
      return `${prefix}-${String(num).padStart(4, "0")}`;
    }
  }
  return null;
}

/**
 * Format operating frequency in Hz as canonical POTA kHz string (e.g. 14062300 -> "14062.3", 14062000 -> "14062").
 */
export function formatFreqKhz(freqHz) {
  if (!Number.isFinite(freqHz) || freqHz < 1800000 || freqHz > 450000000) return null;
  const tenthsKhz = Math.round(freqHz / 100);
  if (tenthsKhz % 10 === 0) {
    return String(tenthsKhz / 10);
  }
  return (tenthsKhz / 10).toFixed(1);
}

function inferFallbackMode(freqHz) {
  if (!Number.isFinite(freqHz)) return "CW";
  if (freqHz >= 144000000) return "FM";
  if (
    (freqHz >= 3500000 && freqHz < 3600000) ||
    (freqHz >= 7000000 && freqHz < 7125000) ||
    (freqHz >= 10100000 && freqHz < 10150000) ||
    (freqHz >= 14000000 && freqHz < 14150000) ||
    (freqHz >= 18068000 && freqHz < 18110000) ||
    (freqHz >= 21000000 && freqHz < 21200000) ||
    (freqHz >= 24890000 && freqHz < 24930000) ||
    (freqHz >= 28000000 && freqHz < 28300000)
  ) {
    return "CW";
  }
  return "SSB";
}

/**
 * Normalize activator callsign for POTA: strip APRS SSID (-0..-15), keep portable modifiers (/P, /M, etc.).
 */
export function normalizeActivatorCall(txCall) {
  if (typeof txCall !== "string") return null;
  const stripped = txCall.trim().toUpperCase().replace(/-(?:[0-9]|1[0-5])$/, "");
  return validateCallsign(stripped);
}

/**
 * Map OHFD Schema 5 mode label to POTA mode + optional comment note.
 */
export function mapOhfdModeToPota(rawMode, priorOpMode, freqHz) {
  const m = String(rawMode || "").trim().toUpperCase();
  if (!m || m === "RESERVED") return null;
  if (m === "QRT") {
    return {
      isQrt: true,
      potaMode:
        priorOpMode && (POTA_DIRECT_MODES.has(priorOpMode) || priorOpMode === "DATA")
          ? priorOpMode
          : inferFallbackMode(freqHz),
      modeNote: null,
    };
  }
  if (POTA_DIRECT_MODES.has(m)) {
    return { isQrt: false, potaMode: m, modeNote: null };
  }
  if (POTA_DATA_MODES.has(m)) {
    return { isQrt: false, potaMode: "DATA", modeNote: m === "OTHER" ? null : m };
  }
  return null;
}

/**
 * Build Option A POTA spot JSON payload (activator self-spot attribution).
 */
export function buildPotaPayload({ activator, reference, freqKhz, potaMode, isQrt, modeNote, spot }) {
  const snrStr =
    typeof spot.snr_db === "number" && Number.isFinite(spot.snr_db)
      ? `${spot.snr_db >= 0 ? "+" : ""}${Math.round(spot.snr_db * 10) / 10} dB`
      : null;
  const gridSuffix = spot.tx_grid ? ` [${spot.tx_grid}]` : "";
  const tier = spot.tier || "OHFD";

  let comments;
  if (isQrt) {
    comments = `QRT (${tier} self-spot via ${spot.rx_call}${snrStr ? ` ${snrStr}` : ""})`;
  } else {
    const modePrefix = modeNote ? `[${modeNote}] ` : "";
    comments = `${modePrefix}${tier} self-spot via ${spot.rx_call}${snrStr ? ` (${snrStr})` : ""}${gridSuffix}`;
  }

  return {
    activator,
    spotter: activator,
    reference,
    frequency: freqKhz,
    mode: potaMode,
    source: "OHFD",
    comments: comments.slice(0, 120),
  };
}

/**
 * Validate sink URL to prevent accidental SSRF or pointing sink mode at pota.app.
 */
export function isSafeSinkUrl(urlStr) {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host || host === "pota.app" || host.endsWith(".pota.app")) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (host === "127.0.0.1" || host === "localhost")) return true;
    return false;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(fetcher, url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function cancelBodyQuietly(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    // ignore
  }
}

/**
 * Atomic single-statement SQLite/D1 fixed-window rate limiter.
 * Returns { allowed: boolean, bucketStart: number }.
 */
async function consumeAtomicRateLimit(db, key, limit, windowSec, nowSec) {
  const bucketStart = nowSec - (nowSec % windowSec);
  const res = await db
    .prepare(
      "INSERT INTO rate_limits (key, count, window_ts) VALUES (?, 1, ?) " +
        "ON CONFLICT(key) DO UPDATE SET " +
        "  count = CASE WHEN rate_limits.window_ts < excluded.window_ts THEN 1 ELSE rate_limits.count + 1 END, " +
        "  window_ts = CASE WHEN rate_limits.window_ts < excluded.window_ts THEN excluded.window_ts ELSE rate_limits.window_ts END " +
        "WHERE rate_limits.window_ts < excluded.window_ts OR rate_limits.count < ?"
    )
    .bind(key, bucketStart, limit)
    .run();
  return { allowed: (res.meta?.changes ?? 0) > 0, bucketStart };
}

async function refundRateLimit(db, key, bucketStart) {
  await db
    .prepare(
      "UPDATE rate_limits SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END WHERE key = ? AND window_ts = ?"
    )
    .bind(key, bucketStart)
    .run();
}

async function recordBridgeLog(db, entry) {
  await db
    .prepare(
      "INSERT INTO spot_bridge_log " +
        "(ts, bridge, bridge_mode, tx_call, rx_call, reference, freq_khz, spot_mode, outcome, http_status, detail, payload_json) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(
      entry.ts,
      POTA_BRIDGE_NAME,
      entry.bridge_mode,
      entry.tx_call,
      entry.rx_call,
      entry.reference,
      entry.freq_khz ?? null,
      entry.spot_mode ?? null,
      entry.outcome,
      entry.http_status ?? null,
      entry.detail ?? null,
      entry.payload ? JSON.stringify(entry.payload) : null
    )
    .run();
}

/**
 * Gate 2: Verify reporting skimmer is active in D1, matches heartbeated IP hash,
 * and meets anti-Sybil age floor (or is a token-claimed trusted skimmer).
 */
async function verifySkimmerTrust(db, rxCall, ipHash, cfg, nowSec) {
  const row = await db
    .prepare(
      "SELECT callsign, token_hash, first_seen_ts, last_seen_ts, last_ip_hash FROM skimmers WHERE callsign = ?"
    )
    .bind(rxCall)
    .first();

  if (!row) {
    return { ok: false, reason: "skimmer not registered in directory" };
  }
  if (nowSec - Number(row.last_seen_ts || 0) > cfg.skimmerOnlineSec) {
    return {
      ok: false,
      reason: `skimmer heartbeat stale (>${Math.round(cfg.skimmerOnlineSec / 60)}m)`,
    };
  }
  if (!row.last_ip_hash || !ipHash || row.last_ip_hash !== ipHash) {
    return { ok: false, reason: "spot origin IP does not match skimmer heartbeat" };
  }
  const isClaimedTrusted = Boolean(row.token_hash) && cfg.trustedSkimmers.has(rxCall);
  if (
    cfg.minSkimmerAgeSec > 0 &&
    !isClaimedTrusted &&
    nowSec - Number(row.first_seen_ts || nowSec) < cfg.minSkimmerAgeSec
  ) {
    return { ok: false, reason: `skimmer newer than ${cfg.minSkimmerAgeSec}s trust floor` };
  }
  return { ok: true };
}

/**
 * Gate 3: Persistent D1 circuit breaker with atomic half-open single-probe lease.
 */
async function getCircuitState(db) {
  const row = await db
    .prepare("SELECT consecutive_errors, open_until_ts, last_error, updated_ts FROM bridge_state WHERE bridge = ?")
    .bind(POTA_BRIDGE_NAME)
    .first();
  if (!row) {
    return { consecutive_errors: 0, open_until_ts: 0, last_error: null, updated_ts: 0 };
  }
  return {
    consecutive_errors: Number(row.consecutive_errors) || 0,
    open_until_ts: Number(row.open_until_ts) || 0,
    last_error: row.last_error || null,
    updated_ts: Number(row.updated_ts) || 0,
  };
}

/**
 * Check circuit state and, if cooldown just expired, atomically lease a single half-open probe.
 */
async function checkCircuitAndAcquireProbe(db, nowSec) {
  const cb = await getCircuitState(db);
  if (cb.open_until_ts > nowSec) {
    return { allowed: false, openUntil: cb.open_until_ts };
  }
  if (cb.open_until_ts > 0 && cb.open_until_ts <= nowSec) {
    // Half-open transition: allow exactly 1 concurrent Worker to probe for HALF_OPEN_PROBE_LEASE_SEC
    const leaseUntil = nowSec + HALF_OPEN_PROBE_LEASE_SEC;
    const upd = await db
      .prepare(
        "UPDATE bridge_state SET open_until_ts = ?, updated_ts = ? " +
          "WHERE bridge = ? AND open_until_ts > 0 AND open_until_ts <= ?"
      )
      .bind(leaseUntil, nowSec, POTA_BRIDGE_NAME, nowSec)
      .run();
    if ((upd.meta?.changes ?? 0) === 0) {
      const latest = await getCircuitState(db);
      return { allowed: false, openUntil: Math.max(latest.open_until_ts, leaseUntil) };
    }
    return { allowed: true, halfOpenProbe: true };
  }
  return { allowed: true, halfOpenProbe: false };
}

async function recordUpstreamSuccess(db, nowSec) {
  await db
    .prepare(
      "INSERT INTO bridge_state (bridge, consecutive_errors, open_until_ts, last_error, updated_ts) " +
        "VALUES (?, 0, 0, NULL, ?) " +
        "ON CONFLICT(bridge) DO UPDATE SET consecutive_errors = 0, open_until_ts = 0, last_error = NULL, updated_ts = excluded.updated_ts"
    )
    .bind(POTA_BRIDGE_NAME, nowSec)
    .run();
}

/**
 * Single atomic SQL failure counter & circuit-breaker trip.
 * When `immediateTrip` is true (e.g. 401/403/429), floors `consecutive_errors` at `cbErrorThreshold`
 * so a subsequent half-open probe failure also re-opens the breaker immediately.
 */
async function recordUpstreamFailure(db, cfg, nowSec, { immediateTrip, publicSummary }) {
  const threshold = cfg.cbErrorThreshold;
  const openTarget = nowSec + cfg.cbCooldownSec;
  const initErrors = immediateTrip ? threshold : 1;
  const initOpenUntil = immediateTrip || initErrors >= threshold ? openTarget : 0;
  const safeErr = String(publicSummary || "upstream_error").slice(0, 80);

  await db
    .prepare(
      "INSERT INTO bridge_state (bridge, consecutive_errors, open_until_ts, last_error, updated_ts) " +
        "VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(bridge) DO UPDATE SET " +
        "  consecutive_errors = CASE WHEN ? = 1 THEN MAX(bridge_state.consecutive_errors + 1, ?) ELSE bridge_state.consecutive_errors + 1 END, " +
        "  open_until_ts = CASE WHEN ? = 1 OR (bridge_state.consecutive_errors + 1) >= ? THEN ? ELSE bridge_state.open_until_ts END, " +
        "  last_error = excluded.last_error, " +
        "  updated_ts = excluded.updated_ts"
    )
    .bind(
      POTA_BRIDGE_NAME,
      initErrors,
      initOpenUntil,
      safeErr,
      nowSec,
      immediateTrip ? 1 : 0,
      threshold,
      immediateTrip ? 1 : 0,
      threshold,
      openTarget
    )
    .run();
}

/**
 * Gate 5: Cached POTA park validation against GET /park/{reference} with dedicated rate limits
 * and strict non-poisoning cache hygiene.
 */
async function validateParkCached(db, fetcher, cfg, reference, rxCall, nowSec) {
  const cached = await db
    .prepare(
      "SELECT reference, exists_in_pota, active, name, grid6, lat, lon, location_desc, fetched_ts " +
        "FROM pota_park_cache WHERE reference = ?"
    )
    .bind(reference)
    .first();

  if (cached) {
    const ttl = Number(cached.exists_in_pota) === 1 ? DEFAULT_PARK_HIT_TTL_SEC : DEFAULT_PARK_MISS_TTL_SEC;
    if (nowSec - Number(cached.fetched_ts || 0) < ttl) {
      return {
        ok: true,
        cached: true,
        exists: Number(cached.exists_in_pota) === 1,
        active: Number(cached.active) === 1,
        name: cached.name || "",
        grid6: cached.grid6 || null,
        lat: typeof cached.lat === "number" ? cached.lat : null,
        lon: typeof cached.lon === "number" ? cached.lon : null,
      };
    }
  }

  // Dedicated rate limits on uncached GET /park/{ref} to prevent park-lookup flooding
  const rxGetRl = await consumeAtomicRateLimit(
    db,
    `pota_park_get_rx:${rxCall}`,
    cfg.maxParkGetsRxPerHour,
    3600,
    nowSec
  );
  if (!rxGetRl.allowed) {
    return { ok: false, rateLimited: true, reason: `per-skimmer park lookup cap (${cfg.maxParkGetsRxPerHour}/hr)` };
  }
  const globalGetRl = await consumeAtomicRateLimit(
    db,
    "pota_park_get_global",
    cfg.maxParkGetsGlobalPerHour,
    3600,
    nowSec
  );
  if (!globalGetRl.allowed) {
    await refundRateLimit(db, `pota_park_get_rx:${rxCall}`, rxGetRl.bucketStart);
    return { ok: false, rateLimited: true, reason: `global park lookup cap (${cfg.maxParkGetsGlobalPerHour}/hr)` };
  }

  let res;
  try {
    res = await fetchWithTimeout(
      fetcher,
      `${cfg.apiBase}/park/${encodeURIComponent(reference)}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "ohfd.org-pota-bridge/1.0 (+https://ohfd.org)",
        },
      },
      cfg.httpTimeoutMs
    );
  } catch (err) {
    const errName = err instanceof Error && err.name ? err.name : "Error";
    return {
      ok: false,
      transient: true,
      immediateTrip: false,
      publicSummary: `park_lookup_network_error:${errName}`,
      rawError: err instanceof Error ? err.message : String(err),
    };
  }

  if (res.status === 401 || res.status === 403 || res.status === 429) {
    await cancelBodyQuietly(res);
    return {
      ok: false,
      transient: true,
      immediateTrip: true,
      status: res.status,
      publicSummary: `park_lookup_http_${res.status}`,
    };
  }

  if (res.status >= 500) {
    await cancelBodyQuietly(res);
    return {
      ok: false,
      transient: true,
      immediateTrip: false,
      status: res.status,
      publicSummary: `park_lookup_http_${res.status}`,
    };
  }

  if (res.status !== 200 && res.status !== 404) {
    await cancelBodyQuietly(res);
    return {
      ok: false,
      transient: true,
      immediateTrip: false,
      status: res.status,
      publicSummary: `park_lookup_http_${res.status}`,
    };
  }

  let data = null;
  if (res.status === 200) {
    try {
      data = await res.json();
    } catch {
      return {
        ok: false,
        transient: true,
        immediateTrip: false,
        status: 200,
        publicSummary: "park_lookup_invalid_json",
      };
    }
    if (data !== null && (typeof data !== "object" || Array.isArray(data))) {
      return {
        ok: false,
        transient: true,
        immediateTrip: false,
        status: 200,
        publicSummary: "park_lookup_unexpected_shape",
      };
    }
  } else {
    await cancelBodyQuietly(res);
  }

  const exists = Boolean(data && typeof data === "object" && typeof data.reference === "string" && data.reference);
  const active = exists && (data.active === 1 || data.active === true) ? 1 : 0;
  const name = exists && typeof data.name === "string" ? data.name.slice(0, 120) : "";
  const grid6 = exists && typeof data.grid6 === "string" ? data.grid6.slice(0, 8) : null;
  const lat = exists && typeof data.latitude === "number" && Number.isFinite(data.latitude) ? data.latitude : null;
  const lon = exists && typeof data.longitude === "number" && Number.isFinite(data.longitude) ? data.longitude : null;
  const locationDesc = exists && typeof data.locationDesc === "string" ? data.locationDesc.slice(0, 64) : "";

  await db
    .prepare(
      "INSERT INTO pota_park_cache (reference, exists_in_pota, active, name, grid6, lat, lon, location_desc, fetched_ts) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(reference) DO UPDATE SET " +
        "  exists_in_pota = excluded.exists_in_pota, active = excluded.active, name = excluded.name, " +
        "  grid6 = excluded.grid6, lat = excluded.lat, lon = excluded.lon, " +
        "  location_desc = excluded.location_desc, fetched_ts = excluded.fetched_ts"
    )
    .bind(reference, exists ? 1 : 0, active, name, grid6, lat, lon, locationDesc, nowSec)
    .run();

  return {
    ok: true,
    cached: false,
    exists,
    active: active === 1,
    name,
    grid6,
    lat,
    lon,
  };
}

/**
 * Gate 4: Single-statement atomic cross-skimmer deduplication claim in D1.
 */
async function tryClaimBridgeSpot(db, { claimKey, activator, reference, freqKhz, claimMode, opMode, nowSec, cfg }) {
  const prev = await db
    .prepare("SELECT last_freq_khz, last_mode, last_op_mode, last_ts, status FROM spot_bridge_claims WHERE claim_key = ?")
    .bind(claimKey)
    .first();

  const res = await db
    .prepare(
      "INSERT INTO spot_bridge_claims " +
        "(claim_key, bridge, activator, reference, last_freq_khz, last_mode, last_op_mode, first_ts, last_ts, skimmer_count, status) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'claimed') " +
        "ON CONFLICT(claim_key) DO UPDATE SET " +
        "  last_freq_khz = excluded.last_freq_khz, " +
        "  last_mode = excluded.last_mode, " +
        "  last_op_mode = excluded.last_op_mode, " +
        "  last_ts = excluded.last_ts, " +
        "  skimmer_count = 1, " +
        "  status = 'claimed' " +
        "WHERE " +
        "  (spot_bridge_claims.last_freq_khz = excluded.last_freq_khz " +
        "    AND spot_bridge_claims.last_mode = excluded.last_mode " +
        "    AND (excluded.last_ts - spot_bridge_claims.last_ts) >= ?) " +
        "  OR " +
        "  ((spot_bridge_claims.last_freq_khz != excluded.last_freq_khz " +
        "    OR spot_bridge_claims.last_mode != excluded.last_mode) " +
        "    AND (excluded.last_ts - spot_bridge_claims.last_ts) >= ?)"
    )
    .bind(
      claimKey,
      POTA_BRIDGE_NAME,
      activator,
      reference,
      freqKhz,
      claimMode,
      opMode,
      nowSec,
      nowSec,
      cfg.sameCooldownSec,
      cfg.qsyCooldownSec
    )
    .run();

  if ((res.meta?.changes ?? 0) > 0) {
    return { won: true, prevRow: prev || null };
  }

  await db
    .prepare("UPDATE spot_bridge_claims SET skimmer_count = skimmer_count + 1 WHERE claim_key = ?")
    .bind(claimKey)
    .run();
  return { won: false, prevRow: prev || null };
}

/**
 * Optimistically release a won claim only if it is still our unclaimed row (never clobbers a newer claim).
 */
async function releaseClaim(db, claimKey, claimTs, prevRow) {
  if (!prevRow) {
    await db
      .prepare("DELETE FROM spot_bridge_claims WHERE claim_key = ? AND last_ts = ? AND status = 'claimed'")
      .bind(claimKey, claimTs)
      .run();
  } else {
    await db
      .prepare(
        "UPDATE spot_bridge_claims " +
          "SET last_freq_khz = ?, last_mode = ?, last_op_mode = ?, last_ts = ?, status = ? " +
          "WHERE claim_key = ? AND last_ts = ? AND status = 'claimed'"
      )
      .bind(
        prevRow.last_freq_khz,
        prevRow.last_mode,
        prevRow.last_op_mode,
        prevRow.last_ts,
        prevRow.status || "bridged_ok",
        claimKey,
        claimTs
      )
      .run();
  }
}

/**
 * Process a single newly ingested Schema 5 spot through the POTA bridge pipeline.
 */
export async function processPotaSpot({ spot, ipHash, env, nowSec, logEvent }) {
  const cfg = getPotaConfig(env);
  if (cfg.mode === "off") {
    return { action: "skipped_off" };
  }

  const telemetry = spot?.telemetry;
  const rawRef = extractExplicitPotaRef(telemetry);
  if (!rawRef) {
    return { action: "skipped_non_pota" };
  }

  const activator = normalizeActivatorCall(spot.tx_call);
  if (!activator) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: String(spot.tx_call || ""),
      rx_call: spot.rx_call,
      reference: rawRef,
      outcome: "rejected_invalid_payload",
      detail: "invalid or placeholder activator callsign",
    });
    return { action: "rejected_invalid_payload" };
  }

  // Spot freshness guard: never bridge stale buffered/replayed spots
  if (Number.isFinite(spot.ts)) {
    const age = nowSec - spot.ts;
    if (age > MAX_SPOT_PAST_AGE_SEC || age < -MAX_SPOT_FUTURE_SKEW_SEC) {
      await recordBridgeLog(env.DB, {
        ts: nowSec,
        bridge_mode: cfg.mode,
        tx_call: activator,
        rx_call: spot.rx_call,
        reference: rawRef,
        outcome: "rejected_stale_spot",
        detail: age > 0 ? `spot older than ${MAX_SPOT_PAST_AGE_SEC}s` : `spot skewed >${MAX_SPOT_FUTURE_SKEW_SEC}s ahead`,
      });
      return { action: "rejected_stale_spot" };
    }
  }

  // Canary callsign allowlist check
  if (cfg.mode === "canary") {
    const baseCall = activator.split("/")[0];
    if (!cfg.canaryCalls.has(activator) && !cfg.canaryCalls.has(baseCall)) {
      await recordBridgeLog(env.DB, {
        ts: nowSec,
        bridge_mode: cfg.mode,
        tx_call: activator,
        rx_call: spot.rx_call,
        reference: rawRef,
        outcome: "rejected_canary",
        detail: "activator not in canary allowlist",
      });
      return { action: "rejected_canary" };
    }
  }

  // Validate sink URL up front before touching claims or quotas
  if (cfg.mode === "sink" && !isSafeSinkUrl(cfg.sinkUrl)) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: rawRef,
      outcome: "upstream_error",
      detail: "disallowed sink URL configuration",
    });
    return { action: "upstream_error" };
  }

  const targetRef = cfg.mode === "canary" && cfg.forceTestPark ? "K-TEST" : rawRef;
  const keyPrefix = cfg.mode === "dry_run" ? "pota_dry" : POTA_BRIDGE_NAME;
  const claimKey = `${keyPrefix}|${activator}|${targetRef}`;

  const rawModeStr = String(telemetry?.mode || "").trim().toUpperCase();
  const isQrt = rawModeStr === "QRT";

  // Only QRT may inherit last_freq_khz / last_op_mode, and only from a recent (<=6h) completed claim
  let priorFreqKhz = null;
  let priorOpMode = null;
  if (isQrt) {
    const existingClaim = await env.DB
      .prepare("SELECT last_freq_khz, last_op_mode, last_ts, status FROM spot_bridge_claims WHERE claim_key = ?")
      .bind(claimKey)
      .first();
    if (
      existingClaim &&
      (existingClaim.status === "bridged_ok" || existingClaim.status === "dry_run") &&
      nowSec - Number(existingClaim.last_ts || 0) <= QRT_INHERIT_MAX_AGE_SEC
    ) {
      priorFreqKhz = existingClaim.last_freq_khz || null;
      priorOpMode = existingClaim.last_op_mode || null;
    }
  }

  const rawFreqHz = Number.isInteger(telemetry?.freq_hz) ? telemetry.freq_hz : null;
  const freqKhz = rawFreqHz !== null ? formatFreqKhz(rawFreqHz) : isQrt ? priorFreqKhz : null;
  const mappedMode = mapOhfdModeToPota(rawModeStr, priorOpMode, rawFreqHz);

  if (!freqKhz || !mappedMode) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: rawModeStr || null,
      outcome: "rejected_invalid_payload",
      detail: !freqKhz ? "missing or out-of-band spot frequency" : "unmapped spot mode",
    });
    return { action: "rejected_invalid_payload" };
  }

  const claimMode = mappedMode.isQrt ? "QRT" : mappedMode.potaMode;

  // Gate 2: Skimmer origin trust verification
  const trust = await verifySkimmerTrust(env.DB, spot.rx_call, ipHash, cfg, nowSec);
  if (!trust.ok) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "rejected_untrusted_skimmer",
      detail: trust.reason,
    });
    return { action: "rejected_untrusted_skimmer" };
  }

  // Gate 3: Persistent circuit breaker check + single half-open probe lease
  const cbCheck = await checkCircuitAndAcquireProbe(env.DB, nowSec);
  if (!cbCheck.allowed) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "rejected_circuit_open",
      detail: `circuit breaker open until ${new Date(cbCheck.openUntil * 1000).toISOString()}`,
    });
    return { action: "rejected_circuit_open" };
  }

  // Gate 4: Atomic cross-skimmer dedupe BEFORE park GET & POST (eliminates async GET /park thundering herd)
  const claim = await tryClaimBridgeSpot(env.DB, {
    claimKey,
    activator,
    reference: targetRef,
    freqKhz,
    claimMode,
    opMode: mappedMode.potaMode,
    nowSec,
    cfg,
  });

  if (!claim.won) {
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "deduped_multi_skimmer",
      detail: "collapsed within cooldown window",
    });
    return { action: "deduped_multi_skimmer" };
  }

  // Gate 5: Cached POTA park validation (with dedicated uncached GET rate caps)
  const fetcher = env.FETCH_FN || fetch;
  let distNote = "";
  if (targetRef === "K-TEST") {
    distNote = "forced K-TEST";
  } else {
    const park = await validateParkCached(env.DB, fetcher, cfg, targetRef, spot.rx_call, nowSec);
    if (!park.ok) {
      await releaseClaim(env.DB, claimKey, nowSec, claim.prevRow);
      if (park.rateLimited) {
        await recordBridgeLog(env.DB, {
          ts: nowSec,
          bridge_mode: cfg.mode,
          tx_call: activator,
          rx_call: spot.rx_call,
          reference: targetRef,
          freq_khz: freqKhz,
          spot_mode: claimMode,
          outcome: "rejected_rate_limit",
          detail: park.reason,
        });
        return { action: "rejected_rate_limit" };
      }
      if (park.transient) {
        await recordUpstreamFailure(env.DB, cfg, nowSec, {
          immediateTrip: Boolean(park.immediateTrip),
          publicSummary: park.publicSummary,
        });
        logEvent?.("error", "pota_park_lookup_error", {
          reference: targetRef,
          status: park.status ?? null,
          summary: park.publicSummary,
          raw_error: park.rawError ?? null,
        });
      }
      await recordBridgeLog(env.DB, {
        ts: nowSec,
        bridge_mode: cfg.mode,
        tx_call: activator,
        rx_call: spot.rx_call,
        reference: targetRef,
        freq_khz: freqKhz,
        spot_mode: claimMode,
        outcome: "upstream_error",
        http_status: park.status ?? null,
        detail: park.publicSummary || "park_lookup_error",
      });
      return { action: "upstream_error" };
    }
    if (!park.exists || !park.active) {
      await releaseClaim(env.DB, claimKey, nowSec, claim.prevRow);
      await recordBridgeLog(env.DB, {
        ts: nowSec,
        bridge_mode: cfg.mode,
        tx_call: activator,
        rx_call: spot.rx_call,
        reference: targetRef,
        freq_khz: freqKhz,
        spot_mode: claimMode,
        outcome: "rejected_invalid_park",
        detail: !park.exists ? "park reference not found in pota.app" : "park is inactive in pota.app",
      });
      return { action: "rejected_invalid_park" };
    }
    if (spot.tx_grid && typeof park.lat === "number" && typeof park.lon === "number") {
      const txPos = gridToLatLon(spot.tx_grid);
      if (txPos) {
        const km = distanceKm(txPos.lat, txPos.lon, park.lat, park.lon);
        if (km > PARK_DIST_WARN_KM) {
          distNote = `grid_dist_warn=${km}km`;
        }
      }
    }
  }

  // Gate 6: Atomic per-activator & global hourly rate caps (namespaced for dry_run, refunded if global cap rejects)
  const actRlKey = `${keyPrefix}_act:${activator}`;
  const actRl = await consumeAtomicRateLimit(env.DB, actRlKey, cfg.maxPerActivatorPerHour, 3600, nowSec);
  if (!actRl.allowed) {
    await releaseClaim(env.DB, claimKey, nowSec, claim.prevRow);
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "rejected_rate_limit",
      detail: `per-activator cap (${cfg.maxPerActivatorPerHour}/hr) reached`,
    });
    return { action: "rejected_rate_limit" };
  }

  const globalRlKey = `${keyPrefix}_global`;
  const globalRl = await consumeAtomicRateLimit(env.DB, globalRlKey, cfg.maxGlobalPerHour, 3600, nowSec);
  if (!globalRl.allowed) {
    await refundRateLimit(env.DB, actRlKey, actRl.bucketStart);
    await releaseClaim(env.DB, claimKey, nowSec, claim.prevRow);
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "rejected_rate_limit",
      detail: `global bridge cap (${cfg.maxGlobalPerHour}/hr) reached`,
    });
    return { action: "rejected_rate_limit" };
  }

  const payload = buildPotaPayload({
    activator,
    reference: targetRef,
    freqKhz,
    potaMode: mappedMode.potaMode,
    isQrt: mappedMode.isQrt,
    modeNote: mappedMode.modeNote,
    spot,
  });

  // Mode: dry_run -> log complete payload, zero outbound POSTs
  if (cfg.mode === "dry_run") {
    if (cbCheck.halfOpenProbe) {
      await recordUpstreamSuccess(env.DB, nowSec);
    }
    await env.DB
      .prepare("UPDATE spot_bridge_claims SET status = 'dry_run' WHERE claim_key = ? AND last_ts = ?")
      .bind(claimKey, nowSec)
      .run();
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "dry_run",
      detail: distNote || "dry_run validated (0 outbound POSTs)",
      payload,
    });
    logEvent?.("info", "pota_bridge_dry_run", {
      activator,
      reference: targetRef,
      freq_khz: freqKhz,
      mode: mappedMode.potaMode,
      rx_call: spot.rx_call,
    });
    return { action: "dry_run", payload };
  }

  const targetUrl = cfg.mode === "sink" ? cfg.sinkUrl : `${cfg.apiBase}/spot`;

  // Gate 7: Single bounded outbound POST (never auto-retry in a loop)
  let postRes;
  try {
    postRes = await fetchWithTimeout(
      fetcher,
      targetUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "ohfd.org-pota-bridge/1.0 (+https://ohfd.org)",
        },
        body: JSON.stringify(payload),
      },
      cfg.httpTimeoutMs
    );
  } catch (err) {
    const errName = err instanceof Error && err.name ? err.name : "Error";
    const publicSummary = `post_network_error:${errName}`;
    await recordUpstreamFailure(env.DB, cfg, nowSec, { immediateTrip: false, publicSummary });
    await env.DB
      .prepare("UPDATE spot_bridge_claims SET status = 'error' WHERE claim_key = ? AND last_ts = ?")
      .bind(claimKey, nowSec)
      .run();
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "upstream_error",
      detail: publicSummary,
      payload,
    });
    logEvent?.("error", "pota_bridge_network_error", {
      mode: cfg.mode,
      activator,
      reference: targetRef,
      error_name: errName,
      message: err instanceof Error ? err.message : String(err),
    });
    return { action: "upstream_error" };
  }

  if (postRes.status >= 200 && postRes.status < 300) {
    let upstreamSpotId = null;
    try {
      const respJson = await postRes.json();
      if (respJson && (respJson.spotId !== undefined || respJson.id !== undefined)) {
        upstreamSpotId = String(respJson.spotId ?? respJson.id).slice(0, 32);
      }
    } catch {
      // Empty or non-JSON 200/204 body
    }

    await recordUpstreamSuccess(env.DB, nowSec);
    await env.DB
      .prepare("UPDATE spot_bridge_claims SET status = 'bridged_ok', upstream_spot_id = ? WHERE claim_key = ? AND last_ts = ?")
      .bind(upstreamSpotId, claimKey, nowSec)
      .run();
    await recordBridgeLog(env.DB, {
      ts: nowSec,
      bridge_mode: cfg.mode,
      tx_call: activator,
      rx_call: spot.rx_call,
      reference: targetRef,
      freq_khz: freqKhz,
      spot_mode: claimMode,
      outcome: "bridged_ok",
      http_status: postRes.status,
      detail: [upstreamSpotId ? `spotId=${upstreamSpotId}` : "ok", distNote].filter(Boolean).join("; "),
      payload,
    });
    logEvent?.("info", "pota_bridge_posted", {
      mode: cfg.mode,
      activator,
      reference: targetRef,
      freq_khz: freqKhz,
      pota_mode: mappedMode.potaMode,
      http_status: postRes.status,
      upstream_spot_id: upstreamSpotId,
    });
    return { action: "bridged_ok", httpStatus: postRes.status, upstreamSpotId, payload };
  }

  // Non-2xx response: log raw snippet privately, store sanitized status summary publicly
  let errSnippet = "";
  try {
    errSnippet = (await postRes.text()).replace(/\s+/g, " ").trim().slice(0, 140);
  } catch {
    errSnippet = "";
  }
  const publicSummary = `post_http_${postRes.status}`;
  const isImmediateTrip = postRes.status === 401 || postRes.status === 403 || postRes.status === 429;
  if (isImmediateTrip || postRes.status >= 500) {
    await recordUpstreamFailure(env.DB, cfg, nowSec, {
      immediateTrip: isImmediateTrip,
      publicSummary,
    });
  }
  await env.DB
    .prepare("UPDATE spot_bridge_claims SET status = 'error' WHERE claim_key = ? AND last_ts = ?")
    .bind(claimKey, nowSec)
    .run();
  await recordBridgeLog(env.DB, {
    ts: nowSec,
    bridge_mode: cfg.mode,
    tx_call: activator,
    rx_call: spot.rx_call,
    reference: targetRef,
    freq_khz: freqKhz,
    spot_mode: claimMode,
    outcome: "upstream_error",
    http_status: postRes.status,
    detail: publicSummary,
    payload,
  });
  logEvent?.("error", "pota_bridge_error", {
    mode: cfg.mode,
    activator,
    reference: targetRef,
    http_status: postRes.status,
    snippet: errSnippet,
  });
  return { action: "upstream_error", httpStatus: postRes.status };
}

/**
 * Aggregate public, PII-free bridge metrics and recent audit events for GET /api/v1/bridge/stats.
 */
export async function getPotaBridgeStats(env, nowSec) {
  const cfg = getPotaConfig(env);
  const cb = await getCircuitState(env.DB);

  const emptyBucket = () => ({
    total: 0,
    bridged_ok: 0,
    dry_run: 0,
    deduped_multi_skimmer: 0,
    rejected_invalid_park: 0,
    rejected_rate_limit: 0,
    rejected_untrusted_skimmer: 0,
    rejected_canary: 0,
    rejected_circuit_open: 0,
    rejected_invalid_payload: 0,
    rejected_stale_spot: 0,
    upstream_error: 0,
  });

  // Single indexed query computing both 24h and 30d breakdowns
  const aggRes = await env.DB
    .prepare(
      "SELECT outcome, " +
        "SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS cnt_24h, " +
        "COUNT(*) AS cnt_30d " +
        "FROM spot_bridge_log WHERE bridge = ? AND ts >= ? GROUP BY outcome"
    )
    .bind(nowSec - 86400, POTA_BRIDGE_NAME, nowSec - 30 * 86400)
    .all();

  const stats24h = emptyBucket();
  const stats30d = emptyBucket();
  for (const r of aggRes.results || []) {
    const n24 = Number(r.cnt_24h) || 0;
    const n30 = Number(r.cnt_30d) || 0;
    stats24h.total += n24;
    stats30d.total += n30;
    if (Object.prototype.hasOwnProperty.call(stats24h, r.outcome)) {
      stats24h[r.outcome] = n24;
      stats30d[r.outcome] = n30;
    }
  }

  const recentRes = await env.DB
    .prepare(
      "SELECT ts, bridge_mode, tx_call, rx_call, reference, freq_khz, spot_mode, outcome, http_status, detail, payload_json " +
        "FROM spot_bridge_log WHERE bridge = ? ORDER BY id DESC LIMIT 20"
    )
    .bind(POTA_BRIDGE_NAME)
    .all();

  const recent = (recentRes.results || []).map((r) => {
    let payload = null;
    if (r.payload_json) {
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        payload = null;
      }
    }
    return {
      ts: r.ts,
      ts_utc: new Date(r.ts * 1000).toISOString(),
      bridge_mode: r.bridge_mode,
      tx_call: r.tx_call,
      rx_call: r.rx_call,
      reference: r.reference,
      freq_khz: r.freq_khz,
      spot_mode: r.spot_mode,
      outcome: r.outcome,
      http_status: r.http_status,
      detail: r.detail,
      ...(r.bridge_mode === "dry_run" && payload ? { payload } : {}),
    };
  });

  const cbOpen = cb.open_until_ts > nowSec;
  return {
    mode: cfg.mode,
    force_test_park: cfg.mode === "canary" && cfg.forceTestPark,
    canary_restricted: cfg.mode === "canary",
    limits: {
      same_spot_cooldown_sec: cfg.sameCooldownSec,
      qsy_cooldown_sec: cfg.qsyCooldownSec,
      max_per_activator_per_hour: cfg.maxPerActivatorPerHour,
      max_global_per_hour: cfg.maxGlobalPerHour,
      max_park_gets_global_per_hour: cfg.maxParkGetsGlobalPerHour,
      max_park_gets_rx_per_hour: cfg.maxParkGetsRxPerHour,
      min_skimmer_age_sec: cfg.minSkimmerAgeSec,
      circuit_breaker_error_threshold: cfg.cbErrorThreshold,
      circuit_breaker_cooldown_sec: cfg.cbCooldownSec,
    },
    circuit_breaker: {
      open: cbOpen,
      open_until_utc: cbOpen ? new Date(cb.open_until_ts * 1000).toISOString() : null,
      consecutive_errors: cb.consecutive_errors,
      last_error: cb.last_error,
    },
    stats_24h: stats24h,
    stats_30d: stats30d,
    recent,
  };
}
