/**
 * Closed-loop RF Spot-ACK queue (OHFD Schema 7.0 PageAck).
 *
 * Flow:
 *   1. Spotter bridge (e.g. POTA in `live` or `canary` mode only — NEVER `dry_run` or `sink`)
 *      finishes a real upstream outcome (`bridged_ok` or `rejected_invalid_park`) ->
 *      `enqueueSpotAck()` enforces rolling dedupe + anti-flood caps and inserts a 3-min TTL row.
 *   2. Opt-in TX gateways (`ohf-modemd --ohfd-ack-gateway`, authenticated via
 *      `OHF_DIRECTORY_TOKEN`, meeting anti-Sybil age floor or trusted allowlist, and actively
 *      monitoring the requested band) poll `POST /api/v1/ack/claim`.
 *   3. Confirmed ACKs (`SPOT_OK`/`CHECKIN_OK`/`EMCOMM_ACK`) are prioritized ahead of
 *      `SPOT_REJECTED`. During the first 10 seconds, `rx_call_best` gets priority (reciprocal
 *      HF propagation); afterward any eligible gateway on that band atomically CAS-leases the
 *      row for 60 seconds (enforcing max 1 active lease per gateway and max 3 total attempts).
 *   4. After transmitting the 27.52 s OHFD30 Schema 7.0 frame (or failing/skipping),
 *      the gateway calls `POST /api/v1/ack/complete` to finalize or release for another gateway.
 */

import { VALID_BAND_SET, gridToLatLon } from "../geo.js";
import { cleanText, sha256Hex, timingSafeHexEqual, validateCallsign } from "../validate.js";

// Canonical OHFD Schema 7.0 PageAck 3-bit reason codes (matches ohf-phy `ohfd_page_ack_reason_label`)
export const ACK_REASON_SPOT_OK = 4;
export const ACK_REASON_SPOT_REJECTED = 5;
export const ACK_REASON_CHECKIN_OK = 6;
export const ACK_REASON_EMCOMM_ACK = 7;

export const ACK_TTL_SEC = 180;
export const ACK_LEASE_SEC = 60;
export const ACK_MIN_REMAINING_SEC = 35; // Must exceed 27.52 s OHFD30 burst + TX overhead
export const ACK_HEARING_PRIORITY_SEC = 10;
export const ACK_CLAIM_WINDOW_SEC = 5;
export const ACK_GATEWAY_ONLINE_WINDOW_SEC = 900; // Matches ONLINE_WINDOW_SEC (15 min)
export const ACK_DEFAULT_MIN_GATEWAY_AGE_SEC = 1800;
export const ACK_MAX_SENT_PER_GATEWAY_PER_HOUR = 30;
export const ACK_MAX_ATTEMPTS = 3;

// Anti-flood enqueue caps (per hour)
export const ACK_MAX_ENQ_GLOBAL_PER_HOUR = 60;
export const ACK_MAX_ENQ_TARGET_PER_HOUR = 6;
export const ACK_MAX_ENQ_RX_PER_HOUR = 20;
export const ACK_MAX_ENQ_REJECT_GLOBAL_PER_HOUR = 12;
export const ACK_MAX_ENQ_REJECT_TARGET_PER_HOUR = 2;
export const ACK_MAX_ENQ_REJECT_RX_PER_HOUR = 6;

const PORTABLE_MODIFIERS = new Set([
  "P", "M", "MM", "AM", "QRP", "POTA", "SOTA", "B", "R", "LH", "AE", "AG", "KT",
]);

export function ackReasonLabel(reason) {
  switch (Number(reason)) {
    case ACK_REASON_SPOT_OK:
      return "SPOT_OK";
    case ACK_REASON_SPOT_REJECTED:
      return "SPOT_REJECTED";
    case ACK_REASON_CHECKIN_OK:
      return "CHECKIN_OK";
    case ACK_REASON_EMCOMM_ACK:
      return "EMCOMM_ACK";
    default:
      return `REASON_${Number(reason) & 0x07}`;
  }
}

/**
 * Normalize an activator callsign into the 1..=6 char core Base-38 callsign
 * carried in OHFD Schema 7.0 PageAck (32-bit Base-38 field; matches ohfd-rx.js).
 * Returns null if the core callsign cannot fit in 6 Base-38 characters.
 */
export function normalizeAckTargetCall(rawCall) {
  const s = String(rawCall || "").trim().toUpperCase();
  if (!s) return null;
  const parts = s
    .split("/")
    .map((p) => p.replace(/-(?:[0-9]|1[0-5])$/, "").trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  let core = parts[0];
  if (parts.length > 1) {
    const nonMod = parts.filter((p) => !PORTABLE_MODIFIERS.has(p) && !/^\d+$/.test(p));
    const pool = nonMod.length > 0 ? nonMod : parts;
    const callLike = pool.filter((p) => /^[A-Z0-9]{1,2}\d+[A-Z]+$/.test(p));
    const candidates = callLike.length > 0 ? callLike : pool;
    if (candidates.length > 1) {
      const withAlphaSuffix = candidates.filter((p) => /\d[A-Z]{1,4}$/.test(p));
      core = withAlphaSuffix.length === 1 ? withAlphaSuffix[0] : candidates[candidates.length - 1];
    } else {
      core = candidates[0];
    }
  }
  if (!/^[A-Z0-9]{1,6}$/.test(core) || !/\d/.test(core) || !/[A-Z]/.test(core) || core === "N0CALL") {
    return null;
  }
  return core;
}

function parseTrustedGatewaySet(env) {
  const raw = [env?.ACK_TRUSTED_GATEWAYS || "", env?.POTA_TRUSTED_SKIMMERS || ""]
    .filter(Boolean)
    .join(",");
  const set = new Set();
  for (const part of raw.split(",")) {
    const c = validateCallsign(part.trim());
    if (c) set.add(c);
  }
  return set;
}

function parseMinGatewayAgeSec(env) {
  if (env?.ACK_MIN_GATEWAY_AGE_SEC !== undefined && String(env.ACK_MIN_GATEWAY_AGE_SEC).trim() !== "") {
    const n = Number(env.ACK_MIN_GATEWAY_AGE_SEC);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return ACK_DEFAULT_MIN_GATEWAY_AGE_SEC;
}

export function isMissingAckTableError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /no such table:\s*spot_ack_queue/i.test(msg);
}

export async function consumeAtomicCap(db, key, limit, windowSec, nowSec) {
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

/**
 * Enqueue a closed-loop RF ACK into `spot_ack_queue`.
 * Enforces rolling 3-minute dedupe plus strict anti-flood caps (especially tight for SPOT_REJECTED).
 */
export async function enqueueSpotAck({
  env,
  nowSec,
  bridge,
  targetCallRaw,
  reason,
  band,
  rxCall,
  rxSnrDb = null,
  txGrid = null,
  reference = null,
  logEvent,
}) {
  if (String(env?.ACK_QUEUE_ENABLED ?? "1").trim() === "0") {
    return { enqueued: false, reason: "disabled" };
  }
  if (![ACK_REASON_SPOT_OK, ACK_REASON_SPOT_REJECTED, ACK_REASON_CHECKIN_OK, ACK_REASON_EMCOMM_ACK].includes(reason)) {
    return { enqueued: false, reason: "invalid_reason" };
  }
  const targetCall = normalizeAckTargetCall(targetCallRaw);
  if (!targetCall) {
    logEvent?.("info", "spot_ack_skipped_target_unencodable", {
      bridge,
      raw_call: cleanText(targetCallRaw, 20),
      reason: ackReasonLabel(reason),
    });
    return { enqueued: false, reason: "target_unencodable" };
  }
  const cleanBand = String(band || "").trim().toLowerCase();
  if (!VALID_BAND_SET.has(cleanBand)) {
    return { enqueued: false, reason: "invalid_band" };
  }
  const rxCallClean = validateCallsign(rxCall);
  if (!rxCallClean) {
    return { enqueued: false, reason: "invalid_rx_call" };
  }

  // Atomic rolling 3-minute deduplication + insert in a single SQL statement so concurrent
  // enqueues straddling a 180 s boundary (e.g. t=179 and t=180) can never insert two rows.
  const bucket = Math.floor(nowSec / ACK_TTL_SEC);
  const dedupeKey = `${bridge}:${targetCall}:${cleanBand}:${reason}:${bucket}`;
  const expiresTs = nowSec + ACK_TTL_SEC;
  const txPos = txGrid ? gridToLatLon(txGrid) : null;
  const refClean = reference ? cleanText(reference, 24) : null;
  const snrVal = typeof rxSnrDb === "number" && Number.isFinite(rxSnrDb) ? rxSnrDb : null;

  // Fast pre-check before consuming rate-limit caps (the INSERT WHERE NOT EXISTS below enforces
  // the actual race-free invariant).
  try {
    const recentDup = await env.DB.prepare(
      "SELECT id FROM spot_ack_queue " +
        "WHERE target_call = ? AND band = ? AND reason = ? AND created_ts >= ? LIMIT 1"
    )
      .bind(targetCall, cleanBand, reason, nowSec - ACK_TTL_SEC)
      .first();
    if (recentDup) {
      return { enqueued: false, reason: "deduped_rolling" };
    }
  } catch (err) {
    if (isMissingAckTableError(err)) {
      return { enqueued: false, reason: "migration_pending" };
    }
    throw err;
  }

  // Anti-flood hourly caps (separate tighter caps for SPOT_REJECTED so invalid parks can never flood RF)
  if (reason === ACK_REASON_SPOT_REJECTED) {
    const rejTargetCap = await consumeAtomicCap(
      env.DB,
      `ack_enq_rej_target:${targetCall}`,
      Math.max(1, Number(env?.ACK_MAX_ENQ_REJECT_TARGET_PER_HOUR || ACK_MAX_ENQ_REJECT_TARGET_PER_HOUR)),
      3600,
      nowSec
    );
    if (!rejTargetCap.allowed) {
      logEvent?.("info", "spot_ack_throttled", { bridge, target_call: targetCall, reason: "reject_target_cap" });
      return { enqueued: false, reason: "reject_target_cap" };
    }
    const rejRxCap = await consumeAtomicCap(
      env.DB,
      `ack_enq_rej_rx:${rxCallClean}`,
      Math.max(1, Number(env?.ACK_MAX_ENQ_REJECT_RX_PER_HOUR || ACK_MAX_ENQ_REJECT_RX_PER_HOUR)),
      3600,
      nowSec
    );
    if (!rejRxCap.allowed) {
      logEvent?.("info", "spot_ack_throttled", { bridge, rx_call: rxCallClean, reason: "reject_rx_cap" });
      return { enqueued: false, reason: "reject_rx_cap" };
    }
    const rejGlobalCap = await consumeAtomicCap(
      env.DB,
      "ack_enq_rej_global",
      Math.max(1, Number(env?.ACK_MAX_ENQ_REJECT_GLOBAL_PER_HOUR || ACK_MAX_ENQ_REJECT_GLOBAL_PER_HOUR)),
      3600,
      nowSec
    );
    if (!rejGlobalCap.allowed) {
      logEvent?.("info", "spot_ack_throttled", { bridge, reason: "reject_global_cap" });
      return { enqueued: false, reason: "reject_global_cap" };
    }
  }

  const targetCap = await consumeAtomicCap(
    env.DB,
    `ack_enq_target:${targetCall}`,
    Math.max(1, Number(env?.ACK_MAX_ENQ_TARGET_PER_HOUR || ACK_MAX_ENQ_TARGET_PER_HOUR)),
    3600,
    nowSec
  );
  if (!targetCap.allowed) {
    logEvent?.("info", "spot_ack_throttled", { bridge, target_call: targetCall, reason: "target_cap" });
    return { enqueued: false, reason: "target_cap" };
  }
  const rxCap = await consumeAtomicCap(
    env.DB,
    `ack_enq_rx:${rxCallClean}`,
    Math.max(1, Number(env?.ACK_MAX_ENQ_RX_PER_HOUR || ACK_MAX_ENQ_RX_PER_HOUR)),
    3600,
    nowSec
  );
  if (!rxCap.allowed) {
    logEvent?.("info", "spot_ack_throttled", { bridge, rx_call: rxCallClean, reason: "rx_cap" });
    return { enqueued: false, reason: "rx_cap" };
  }
  const globalCap = await consumeAtomicCap(
    env.DB,
    "ack_enq_global",
    Math.max(1, Number(env?.ACK_MAX_ENQ_GLOBAL_PER_HOUR || ACK_MAX_ENQ_GLOBAL_PER_HOUR)),
    3600,
    nowSec
  );
  if (!globalCap.allowed) {
    logEvent?.("info", "spot_ack_throttled", { bridge, reason: "global_cap" });
    return { enqueued: false, reason: "global_cap" };
  }

  let ins;
  try {
    ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO spot_ack_queue " +
        "(dedupe_key, created_ts, expires_ts, target_call, reason, band, rx_call_best, rx_snr_db, tx_grid, tx_lat, tx_lon, reference, status, attempts) " +
        "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0 " +
        "WHERE NOT EXISTS (" +
        "  SELECT 1 FROM spot_ack_queue " +
        "  WHERE target_call = ? AND band = ? AND reason = ? AND created_ts >= ?" +
        ")"
    )
      .bind(
        dedupeKey,
        nowSec,
        expiresTs,
        targetCall,
        reason,
        cleanBand,
        rxCallClean,
        snrVal,
        txGrid ? cleanText(txGrid, 8) : null,
        txPos ? txPos.lat : null,
        txPos ? txPos.lon : null,
        refClean,
        targetCall,
        cleanBand,
        reason,
        nowSec - ACK_TTL_SEC
      )
      .run();
  } catch (err) {
    if (isMissingAckTableError(err)) {
      return { enqueued: false, reason: "migration_pending" };
    }
    throw err;
  }

  const enqueued = (ins.meta?.changes ?? 0) > 0;
  if (enqueued) {
    logEvent?.("info", "spot_ack_enqueued", {
      bridge,
      target_call: targetCall,
      reason: ackReasonLabel(reason),
      band: cleanBand,
      rx_call_best: rxCallClean,
      reference: refClean,
    });
  }
  return { enqueued, targetCall, dedupeKey };
}

/**
 * Strictly authenticate a TX ACK gateway via its claimed skimmer `token_hash`,
 * online freshness, and anti-Sybil age floor (or trusted gateway allowlist).
 */
async function authenticateGateway(env, callsignRaw, tokenRaw, nowSec, requiredBand = null) {
  const callsign = validateCallsign(callsignRaw);
  if (!callsign) {
    return { ok: false, status: 400, error: "Valid gateway callsign is required" };
  }
  const token = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
  if (token.length < 8 || token.length > 128) {
    return { ok: false, status: 401, error: "Valid station token (8..128 chars) is required for TX ACK gateway" };
  }

  const row = await env.DB.prepare(
    "SELECT callsign, grid, lat, lon, bands_json, token_hash, first_seen_ts, last_seen_ts FROM skimmers WHERE callsign = ?"
  )
    .bind(callsign)
    .first();

  if (!row) {
    return { ok: false, status: 403, error: "Gateway callsign is not registered in skimmer directory" };
  }
  if (!row.token_hash) {
    return { ok: false, status: 403, error: "Gateway callsign must be claimed with OHF_DIRECTORY_TOKEN first" };
  }
  const providedHash = await sha256Hex(token);
  if (!timingSafeHexEqual(row.token_hash, providedHash)) {
    return { ok: false, status: 403, error: "Invalid station token" };
  }
  if (nowSec - Number(row.last_seen_ts || 0) > ACK_GATEWAY_ONLINE_WINDOW_SEC) {
    return { ok: false, status: 403, error: "Gateway skimmer heartbeat is stale; send a fresh heartbeat first" };
  }

  // Anti-Sybil age floor (unless callsign is explicitly trusted via env)
  const trusted = parseTrustedGatewaySet(env);
  if (!trusted.has(callsign)) {
    const minAge = parseMinGatewayAgeSec(env);
    const age = nowSec - Number(row.first_seen_ts || nowSec);
    if (age < minAge) {
      return {
        ok: false,
        status: 403,
        error: `Gateway skimmer newer than ${minAge}s trust floor`,
      };
    }
  }

  // When claiming on a band, require the gateway's reported active bands to include that band
  if (requiredBand) {
    let activeBands = [];
    try {
      const parsed = JSON.parse(row.bands_json || "[]");
      if (Array.isArray(parsed)) {
        activeBands = parsed.map((b) => String(b || "").trim().toLowerCase());
      }
    } catch {
      activeBands = [];
    }
    if (!activeBands.includes(requiredBand)) {
      return {
        ok: false,
        status: 403,
        error: `Gateway skimmer is not reporting active monitoring on band '${requiredBand}'`,
      };
    }
  }

  return { ok: true, callsign, skimmer: row };
}

/**
 * Atomically claim at most one pending/expired-lease ACK for `band`.
 */
export async function claimSpotAck({ env, nowSec, callsignRaw, tokenRaw, bandRaw, logEvent }) {
  if (String(env?.ACK_QUEUE_ENABLED ?? "1").trim() === "0") {
    return { status: 200, body: { ok: true, enabled: false, ack: null } };
  }

  const band = String(bandRaw || "").trim().toLowerCase();
  if (!VALID_BAND_SET.has(band)) {
    return { status: 400, body: { ok: false, error: "Valid OHFD band is required (e.g. 20m, 40m)" } };
  }

  const auth = await authenticateGateway(env, callsignRaw, tokenRaw, nowSec, band);
  if (!auth.ok) {
    return { status: auth.status, body: { ok: false, error: auth.error } };
  }
  const gwCall = auth.callsign;

  // Per-gateway poll rate limit (prevents accidental tight polling loops)
  const pollCap = await consumeAtomicCap(env.DB, `ack_claim:${gwCall}`, 1, ACK_CLAIM_WINDOW_SEC, nowSec);
  if (!pollCap.allowed) {
    return { status: 429, body: { ok: false, error: "ACK claim rate limit exceeded; poll at most once per 5s" } };
  }

  // Hard hourly server-side TX cap per gateway
  const maxSentPerHr = Math.max(
    1,
    Math.min(60, Number(env.ACK_MAX_SENT_PER_GATEWAY_PER_HOUR || ACK_MAX_SENT_PER_GATEWAY_PER_HOUR))
  );
  const hourBucket = nowSec - (nowSec % 3600);
  const sentRow = await env.DB.prepare("SELECT count, window_ts FROM rate_limits WHERE key = ?")
    .bind(`ack_sent:${gwCall}`)
    .first();
  if (sentRow && sentRow.window_ts >= hourBucket && sentRow.count >= maxSentPerHr) {
    return { status: 200, body: { ok: true, ack: null, throttled: "hourly_gateway_cap" } };
  }

  // Quick pre-check (also enforced atomically inside the CAS UPDATE WHERE clause below).
  // Gracefully returns 503 if migration 0005 has not yet been applied to D1.
  try {
    const activeLease = await env.DB.prepare(
      "SELECT id FROM spot_ack_queue WHERE status = 'leased' AND leased_by = ? AND lease_until_ts >= ? LIMIT 1"
    )
      .bind(gwCall, nowSec)
      .first();
    if (activeLease) {
      return { status: 200, body: { ok: true, ack: null, throttled: "active_lease_exists" } };
    }

    const minExpiresTs = nowSec + ACK_MIN_REMAINING_SEC;
    // Strict at-most-once RF semantics: only `status = 'pending'` rows (freshly enqueued or
    // explicitly released via `/api/v1/ack/complete` with outcome=failed/skipped) may be claimed.
    // An expired lease with no completion is NEVER silently re-claimed by another gateway, so a
    // lost `/complete` after a real RF transmission can never cause a duplicate on-air ACK.
    // Prioritize confirmed ACKs (SPOT_OK / CHECKIN_OK / EMCOMM_ACK) ahead of SPOT_REJECTED,
    // then prefer the exact hearing skimmer (`rx_call_best`), then FIFO (`created_ts ASC`).
    const candidates = await env.DB.prepare(
      "SELECT id, target_call, reason, band, rx_call_best, rx_snr_db, reference, created_ts, expires_ts " +
        "FROM spot_ack_queue " +
        "WHERE band = ? " +
        "  AND status = 'pending' " +
        "  AND expires_ts > ? " +
        "  AND attempts < ? " +
        "  AND (rx_call_best = ? OR (? - created_ts) >= ?) " +
        "  AND COALESCE(last_failed_by, '') != ? " +
        "ORDER BY " +
        "  CASE WHEN reason = ? THEN 1 ELSE 0 END ASC, " +
        "  CASE WHEN rx_call_best = ? THEN 0 ELSE 1 END ASC, " +
        "  created_ts ASC " +
        "LIMIT 5"
    )
      .bind(
        band,
        minExpiresTs,
        ACK_MAX_ATTEMPTS,
        gwCall,
        nowSec,
        ACK_HEARING_PRIORITY_SEC,
        gwCall,
        ACK_REASON_SPOT_REJECTED,
        gwCall
      )
      .all();

    const leaseUntil = nowSec + ACK_LEASE_SEC;
    for (const cand of candidates.results || []) {
      const upd = await env.DB.prepare(
        "UPDATE spot_ack_queue " +
          "SET status = 'leased', attempts = attempts + 1, leased_by = ?, leased_ts = ?, lease_until_ts = ? " +
          "WHERE id = ? " +
          "  AND status = 'pending' " +
          "  AND expires_ts > ? " +
          "  AND attempts < ? " +
          "  AND NOT EXISTS (SELECT 1 FROM spot_ack_queue WHERE status = 'leased' AND leased_by = ? AND lease_until_ts >= ?)"
      )
        .bind(
          gwCall,
          nowSec,
          leaseUntil,
          cand.id,
          minExpiresTs,
          ACK_MAX_ATTEMPTS,
          gwCall,
          nowSec
        )
        .run();

      if ((upd.meta?.changes ?? 0) === 1) {
        logEvent?.("info", "spot_ack_claimed", {
          ack_id: cand.id,
          gateway: gwCall,
          target_call: cand.target_call,
          reason: ackReasonLabel(cand.reason),
          band: cand.band,
        });
        return {
          status: 200,
          body: {
            ok: true,
            ack: {
              id: cand.id,
              target_call: cand.target_call,
              reason: cand.reason,
              reason_label: ackReasonLabel(cand.reason),
              band: cand.band,
              tier: "OHFD30",
              reference: cand.reference || null,
              created_ts: cand.created_ts,
              expires_ts: cand.expires_ts,
              lease_until_ts: leaseUntil,
            },
          },
        };
      }
    }

    return { status: 200, body: { ok: true, ack: null } };
  } catch (err) {
    if (isMissingAckTableError(err)) {
      return { status: 503, body: { ok: false, error: "Spot-ACK queue migration pending" } };
    }
    throw err;
  }
}

/**
 * Mark a leased ACK as `sent`, `failed`, or `skipped`.
 * On `failed`/`skipped` with sufficient TTL & attempts remaining, releases back to `pending`
 * (with `last_failed_by = gwCall` so a different gateway can rescue it without ping-ponging).
 */
export async function completeSpotAck({ env, nowSec, callsignRaw, tokenRaw, ackIdRaw, outcomeRaw, detailRaw, logEvent }) {
  const auth = await authenticateGateway(env, callsignRaw, tokenRaw, nowSec, null);
  if (!auth.ok) {
    return { status: auth.status, body: { ok: false, error: auth.error } };
  }
  const gwCall = auth.callsign;

  const completeCap = await consumeAtomicCap(env.DB, `ack_complete:${gwCall}`, 20, 60, nowSec);
  if (!completeCap.allowed) {
    return { status: 429, body: { ok: false, error: "ACK complete rate limit exceeded" } };
  }

  const ackId = Number(ackIdRaw);
  if (!Number.isInteger(ackId) || ackId <= 0) {
    return { status: 400, body: { ok: false, error: "Valid integer ack_id is required" } };
  }

  const outcome = String(outcomeRaw || "").trim().toLowerCase();
  if (!["sent", "failed", "skipped"].includes(outcome)) {
    return { status: 400, body: { ok: false, error: "outcome must be 'sent', 'failed', or 'skipped'" } };
  }
  const detail = detailRaw ? cleanText(detailRaw, 160) : null;

  let row;
  try {
    row = await env.DB.prepare(
      "SELECT id, status, attempts, leased_by, lease_until_ts, expires_ts, target_call, reason, band FROM spot_ack_queue WHERE id = ?"
    )
      .bind(ackId)
      .first();
  } catch (err) {
    if (isMissingAckTableError(err)) {
      return { status: 503, body: { ok: false, error: "Spot-ACK queue migration pending" } };
    }
    throw err;
  }

  if (!row) {
    return { status: 404, body: { ok: false, error: "ACK item not found" } };
  }
  if (row.status !== "leased" || row.leased_by !== gwCall) {
    return { status: 409, body: { ok: false, error: "ACK item is not actively leased by this gateway" } };
  }

  if (outcome === "sent") {
    const upd = await env.DB.prepare(
      "UPDATE spot_ack_queue SET status = 'sent', sent_ts = ?, detail = ? " +
        "WHERE id = ? AND status = 'leased' AND leased_by = ?"
    )
      .bind(nowSec, detail, ackId, gwCall)
      .run();
    if ((upd.meta?.changes ?? 0) !== 1) {
      return { status: 409, body: { ok: false, error: "ACK lease was already finalized or superseded" } };
    }
    const maxSentPerHr = Math.max(
      1,
      Math.min(60, Number(env.ACK_MAX_SENT_PER_GATEWAY_PER_HOUR || ACK_MAX_SENT_PER_GATEWAY_PER_HOUR))
    );
    await consumeAtomicCap(env.DB, `ack_sent:${gwCall}`, maxSentPerHr + 5, 3600, nowSec);
    logEvent?.("info", "spot_ack_sent", {
      ack_id: ackId,
      gateway: gwCall,
      target_call: row.target_call,
      reason: ackReasonLabel(row.reason),
      band: row.band,
    });
    return { status: 200, body: { ok: true, status: "sent" } };
  }

  // Strict at-most-once RF semantics:
  // - `outcome === "failed"` means the transmitter was invoked and may have put RF on the air
  //   (e.g. mid-burst OHFD_ABORT or PTT failure) -> NEVER requeue to `pending`!
  // - `outcome === "skipped"` means the gateway refused BEFORE keying (e.g. QSY, TX Hold, busy
  //   slot) -> safe to release to `pending` for another gateway while the lease is still active
  //   and both TTL and attempt budget remain.
  const leaseStillActive = nowSec <= Number(row.lease_until_ts || 0);
  const canRetry =
    outcome === "skipped" &&
    leaseStillActive &&
    nowSec + ACK_MIN_REMAINING_SEC < Number(row.expires_ts || 0) &&
    Number(row.attempts || 0) < ACK_MAX_ATTEMPTS;
  const nextStatus = canRetry ? "pending" : "failed";
  const upd = await env.DB.prepare(
    "UPDATE spot_ack_queue " +
      "SET status = ?, leased_by = NULL, leased_ts = NULL, lease_until_ts = NULL, last_failed_by = ?, detail = ? " +
      "WHERE id = ? AND status = 'leased' AND leased_by = ?"
  )
    .bind(nextStatus, gwCall, detail, ackId, gwCall)
    .run();
  if ((upd.meta?.changes ?? 0) !== 1) {
    return { status: 409, body: { ok: false, error: "ACK lease was already finalized or superseded" } };
  }

  logEvent?.("info", "spot_ack_released", {
    ack_id: ackId,
    gateway: gwCall,
    outcome,
    next_status: nextStatus,
    target_call: row.target_call,
    band: row.band,
  });
  return { status: 200, body: { ok: true, status: nextStatus } };
}

/**
 * Public summary stats for GET /api/v1/bridge/stats (no tokens, no IPs).
 */
export async function getAckQueueStats(env, nowSec) {
  const enabled = String(env?.ACK_QUEUE_ENABLED ?? "1").trim() !== "0";
  const since24h = nowSec - 86400;
  try {
    const counts = await env.DB.prepare(
      "SELECT " +
        "  SUM(CASE WHEN status = 'pending' AND expires_ts > ? AND attempts < ? THEN 1 ELSE 0 END) AS pending, " +
        "  SUM(CASE WHEN status = 'leased' AND lease_until_ts >= ? THEN 1 ELSE 0 END) AS leased, " +
        "  SUM(CASE WHEN status = 'sent' AND sent_ts >= ? THEN 1 ELSE 0 END) AS sent_24h, " +
        "  SUM(CASE WHEN status = 'failed' AND created_ts >= ? THEN 1 ELSE 0 END) AS failed_24h " +
        "FROM spot_ack_queue"
    )
      .bind(nowSec, ACK_MAX_ATTEMPTS, nowSec, since24h, since24h)
      .first();

    const recent = await env.DB.prepare(
      "SELECT id, created_ts, expires_ts, target_call, reason, band, rx_call_best, reference, status, attempts, leased_by, lease_until_ts, sent_ts " +
        "FROM spot_ack_queue ORDER BY id DESC LIMIT 10"
    ).all();

    return {
      enabled,
      pending: Number(counts?.pending || 0),
      leased: Number(counts?.leased || 0),
      sent_24h: Number(counts?.sent_24h || 0),
      failed_24h: Number(counts?.failed_24h || 0),
      recent: (recent.results || []).map((r) => {
        let displayStatus = r.status;
        if (r.status === "pending" && Number(r.expires_ts || 0) <= nowSec) {
          displayStatus = "expired";
        } else if (r.status === "leased" && Number(r.lease_until_ts || 0) < nowSec) {
          displayStatus = "expired";
        }
        return {
          id: r.id,
          created_utc: new Date(r.created_ts * 1000).toISOString(),
          target_call: r.target_call,
          reason: r.reason,
          reason_label: ackReasonLabel(r.reason),
          band: r.band,
          rx_call_best: r.rx_call_best,
          reference: r.reference || null,
          status: displayStatus,
          attempts: Number(r.attempts || 0),
          gateway: r.leased_by || null,
          sent_utc: r.sent_ts ? new Date(r.sent_ts * 1000).toISOString() : null,
        };
      }),
    };
  } catch (err) {
    if (isMissingAckTableError(err)) {
      return {
        enabled: false,
        migration_pending: true,
        pending: 0,
        leased: 0,
        sent_24h: 0,
        failed_24h: 0,
        recent: [],
      };
    }
    throw err;
  }
}
