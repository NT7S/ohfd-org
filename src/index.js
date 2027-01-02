/**
 * OHFD Live (ohfd.org) — Cloudflare Worker + D1 + Static Assets
 *
 * API Endpoints:
 *   GET  /api/v1/health              — Service liveness check
 *   GET  /api/v1/bands               — Canonical OHFD calling frequencies
 *   GET  /api/v1/skimmers            — Merged live (D1) + listed (static) QRSS-Plus skimmer directory
 *   POST /api/v1/heartbeat           — Opt-in 10-minute skimmer heartbeat from ohfd-decode / ohf-modemd
 *   GET  /api/v1/spots               — Recent decoded OHFD spots, telemetry cards & Sub-Milliwatt leaderboard
 *   GET  /api/v1/spots.csv           — Flattened CSV telemetry export (Grafana / Pandas / Excel)
 *   GET  /api/v1/station/:call/latest — Flat latest telemetry + station stats (Home Assistant / Grafana)
 *   POST /api/v1/spot                — Opt-in decoded OHFD spot ingestion with server-side dedupe & km/mW
 *   GET  /api/v1/bridge/stats        — Public POTA/SOTA spotter bridge audit metrics & circuit-breaker state
 *   GET  /api/v1/space-weather       — Latest & recent NOAA SWPC solar flux (SFI) / Kp / A-index snapshots
 *   GET  /badge/:call.svg            — Live embeddable SVG telemetry status badge (QRZ / README / blog)
 *   GET  /feed/:call.xml             — Atom 1.0 telemetry & spot feed (RSS / Home Assistant / ntfy)
 *   GET  /dl/ohfd-decode-linux-<arch>.tar.gz — 302 redirect to latest release tarball (arm64 / x86_64)
 */

import staticSkimmers from "../data/static_skimmers.json" with { type: "json" };
import {
  OHFD_BANDS,
  VALID_BAND_SET,
  classifyRegion,
  computeKmPerMw,
  distanceKm,
  gridToLatLon,
  normalizeGrid,
} from "./geo.js";
import {
  flattenSpot,
  parseStationSelector,
  renderAtomFeedXml,
  renderSpotsCsv,
  renderStationBadgeSvg,
} from "./telemetry.js";
import {
  readJsonBody,
  sha256Hex,
  timingSafeHexEqual,
  validateHeartbeat,
  validateSpot,
} from "./validate.js";
import { claimSpotAck, completeSpotAck, consumeAtomicCap, isMissingAckTableError } from "./bridges/ack_queue.js";
import { dispatchSpotBridges, getAllBridgeStats } from "./bridges/dispatch.js";
import {
  fetchAndStoreIonosonde,
  fetchAndStoreSpaceWeather,
  querySpaceWeather,
  snapshotSkimmerPresence,
} from "./space_weather.js";
import { archiveCompletedDays, pruneRetainedTablesSafely } from "./archive.js";

const MAX_HEARTBEAT_BYTES = 2048;
const MAX_SPOT_BYTES = 4096;

const ONLINE_WINDOW_SEC = 15 * 60;      // < 15 min = online (green)
const STALE_WINDOW_SEC = 60 * 60;       // 15..60 min = stale (amber)
const DIRECTORY_MAX_AGE_SEC = 7 * 86400; // hide live skimmers unseen > 7 days

const HEARTBEAT_COOLDOWN_SEC = 240;     // 1 write per callsign every 4 minutes
const IP_WINDOW_SEC = 60;
const IP_MAX_HEARTBEATS_PER_MIN = 12;
const IP_MAX_SPOTS_PER_MIN = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-OHFD-Token",
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function logEvent(level, event, details = {}) {
  const entry = JSON.stringify({ ts: new Date().toISOString(), level, event, ...details });
  if (level === "error") console.error(entry);
  else console.log(entry);
}

/**
 * Stateless D1-backed fixed-window rate limiter.
 * Returns { allowed: boolean, count: number }.
 */
async function checkRateLimit(db, key, limit, windowSec, nowSec) {
  const bucketStart = nowSec - (nowSec % windowSec);
  const existing = await db
    .prepare("SELECT count, window_ts FROM rate_limits WHERE key = ?")
    .bind(key)
    .first();

  if (!existing || existing.window_ts < bucketStart) {
    await db
      .prepare(
        "INSERT INTO rate_limits (key, count, window_ts) VALUES (?, 1, ?) " +
          "ON CONFLICT(key) DO UPDATE SET count = 1, window_ts = excluded.window_ts"
      )
      .bind(key, bucketStart)
      .run();
    return { allowed: true, count: 1 };
  }

  if (existing.count >= limit) {
    return { allowed: false, count: existing.count };
  }

  await db
    .prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?")
    .bind(key)
    .run();
  return { allowed: true, count: existing.count + 1 };
}

/**
 * Normalize a client IP for origin hashing:
 * - IPv4 (and IPv4-mapped ::ffff:a.b.c.d) -> exact dotted-quad (preserves existing v4 hashes)
 * - IPv6 -> zero-padded /64 prefix (absorbs RFC 4941 rotating temporary interface IDs)
 */
export function normalizeClientIp(rawIp) {
  if (typeof rawIp !== "string") return null;
  let ip = rawIp.trim().toLowerCase();
  if (!ip) return null;
  const pct = ip.indexOf("%");
  if (pct !== -1) ip = ip.slice(0, pct);

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    const octets = ip.split(".").map(Number);
    if (octets.every((o) => o >= 0 && o <= 255)) {
      return { family: "v4", normalized: octets.join("."), raw: ip };
    }
    return null;
  }

  const v4Mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Mapped) {
    const octets = v4Mapped[1].split(".").map(Number);
    if (octets.every((o) => o >= 0 && o <= 255)) {
      return { family: "v4", normalized: octets.join("."), raw: ip };
    }
    return null;
  }

  if (!ip.includes(":")) return null;
  const dbl = ip.split("::");
  if (dbl.length > 2) return null;
  const left = dbl[0] ? dbl[0].split(":") : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(":") : [];
  const totalParts = left.length + right.length;
  if (dbl.length === 1 && totalParts !== 8) return null;
  if (dbl.length === 2 && totalParts > 7) return null;

  const missing = 8 - totalParts;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const padded = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    padded.push(g.padStart(4, "0"));
  }
  return { family: "v6", normalized: `${padded.slice(0, 4).join(":")}::/64`, raw: ip };
}

async function getClientIpInfo(request) {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim() || "";
  const xffIp = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "";
  const normCf = cfIp ? normalizeClientIp(cfIp) : null;
  const normRate = normCf || (xffIp ? normalizeClientIp(xffIp) : null);

  const rateKeyHash = await sha256Hex(`ohfd-ip-v1:${normRate ? normRate.normalized : "unknown"}`);
  // Only trust Cloudflare's edge-injected CF-Connecting-IP for skimmer origin verification (L4)
  if (!normCf) {
    return { rateKeyHash, verifiedHash: null, family: null, legacyV6Hash: null };
  }
  const verifiedHash = rateKeyHash;
  const legacyV6Hash =
    normCf.family === "v6" ? await sha256Hex(`ohfd-ip-v1:${cfIp}`) : null;
  return { rateKeyHash, verifiedHash, family: normCf.family, legacyV6Hash };
}

function computeSkimmerStatus(lastSeenTs, nowSec) {
  const age = Math.max(0, nowSec - lastSeenTs);
  if (age <= ONLINE_WINDOW_SEC) return "online";
  if (age <= STALE_WINDOW_SEC) return "stale";
  return "offline";
}

function safeJsonArray(str) {
  try {
    const v = JSON.parse(str);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function safeJsonObject(str) {
  if (!str) return null;
  try {
    const v = JSON.parse(str);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const BAND_ORDER = OHFD_BANDS.map((b) => b.band);

function sortBandsCanonical(bands) {
  const uniq = new Set((bands || []).filter((b) => VALID_BAND_SET.has(b)));
  return BAND_ORDER.filter((b) => uniq.has(b));
}

function parseBandTsMap(bandTsJson, fallbackBandsJson, fallbackLastSeenTs) {
  const raw = safeJsonObject(bandTsJson);
  const out = {};
  if (raw) {
    for (const [band, val] of Object.entries(raw)) {
      if (!VALID_BAND_SET.has(band)) continue;
      if (typeof val === "number" && Number.isFinite(val)) {
        out[band] = { ts: Math.floor(val), dial_hz: null };
      } else if (val && typeof val === "object" && Number.isFinite(Number(val.ts))) {
        const dial = Number(val.dial_hz);
        out[band] = {
          ts: Math.floor(Number(val.ts)),
          dial_hz: Number.isFinite(dial) && dial > 0 ? Math.round(dial) : null,
        };
      }
    }
  }
  if (Object.keys(out).length === 0 && fallbackBandsJson && Number.isFinite(Number(fallbackLastSeenTs))) {
    const fbTs = Math.floor(Number(fallbackLastSeenTs));
    for (const b of safeJsonArray(fallbackBandsJson)) {
      if (VALID_BAND_SET.has(b)) out[b] = { ts: fbTs, dial_hz: null };
    }
  }
  return out;
}

function isSingleVfoTransceiver(software) {
  return /^(ohf-modemd|ohf-gui|ohf-tui|open-hf-2800)/i.test(String(software || "").trim());
}

/**
 * GET /api/v1/skimmers
 */
async function handleGetSkimmers(url, env, nowSec) {
  const bandFilter = url.searchParams.get("band")?.trim().toLowerCase() || "";
  if (bandFilter && !VALID_BAND_SET.has(bandFilter)) {
    return jsonResponse({ ok: false, error: "Invalid band filter" }, 400);
  }

  const cutoff = nowSec - DIRECTORY_MAX_AGE_SEC;
  const rows = await env.DB.prepare(
    "SELECT callsign, grid, lat, lon, region, bands_json, dials_json, band_ts_json, software, rig, antenna, web_url, spots_24h, first_seen_ts, last_seen_ts " +
      "FROM skimmers WHERE last_seen_ts >= ? ORDER BY last_seen_ts DESC LIMIT 500"
  )
    .bind(cutoff)
    .all();

  // Authoritative rolling 24h spot counts from D1 `spots` (exact [nowSec - 86400, nowSec] window)
  const spotCounts = await env.DB.prepare(
    "SELECT rx_call, COUNT(*) AS cnt FROM spots WHERE ts >= ? AND ts <= ? GROUP BY rx_call"
  )
    .bind(nowSec - 86400, nowSec)
    .all();
  const dbSpotCountMap = new Map();
  for (const r of spotCounts.results || []) {
    dbSpotCountMap.set(r.rx_call, Number(r.cnt) || 0);
  }

  const mergedMap = new Map();

  // 1. Live D1 heartbeats first (take precedence over static listings)
  for (const r of rows.results || []) {
    const status = computeSkimmerStatus(r.last_seen_ts, nowSec);
    const bandTsMap = parseBandTsMap(r.band_ts_json, r.bands_json, r.last_seen_ts);
    let bands;
    let dials;
    if (status === "online" && Object.keys(bandTsMap).length > 0) {
      const activeEntries = Object.entries(bandTsMap).filter(
        ([, info]) => nowSec - info.ts <= ONLINE_WINDOW_SEC
      );
      if (activeEntries.length > 0) {
        bands = sortBandsCanonical(activeEntries.map(([b]) => b));
        const activeDials = activeEntries
          .map(([, info]) => info.dial_hz)
          .filter((d) => Number.isFinite(d) && d > 0);
        dials = activeDials.length > 0 ? [...new Set(activeDials)].sort((a, b) => a - b) : safeJsonArray(r.dials_json);
      } else {
        bands = sortBandsCanonical(safeJsonArray(r.bands_json));
        dials = safeJsonArray(r.dials_json);
      }
    } else {
      bands = sortBandsCanonical(safeJsonArray(r.bands_json));
      dials = safeJsonArray(r.dials_json);
    }
    const spots24h = dbSpotCountMap.get(r.callsign) || 0;
    mergedMap.set(r.callsign, {
      callsign: r.callsign,
      grid: r.grid,
      lat: r.lat,
      lon: r.lon,
      region: r.region,
      bands,
      dials_hz: dials,
      software: r.software,
      rig: r.rig,
      antenna: r.antenna,
      web_url: r.web_url,
      spots_24h: spots24h,
      source: "live",
      status,
      last_seen_ts: r.last_seen_ts,
      age_sec: Math.max(0, nowSec - r.last_seen_ts),
      notes: "",
    });
  }

  // 2. Merge curated static listings (e.g., IonoSpotter / KiwiSDR stations)
  for (const entry of staticSkimmers) {
    const call = String(entry.callsign || "").trim().toUpperCase();
    if (!call || mergedMap.has(call)) continue;
    const grid = normalizeGrid(entry.grid);
    const coords = grid ? gridToLatLon(grid) : null;
    if (!coords) continue;
    const bands = (entry.bands || []).filter((b) => VALID_BAND_SET.has(b));
    mergedMap.set(call, {
      callsign: call,
      grid,
      lat: coords.lat,
      lon: coords.lon,
      region: classifyRegion(coords.lat, coords.lon),
      bands,
      dials_hz: [],
      software: entry.software || "Listed",
      rig: entry.rig || "",
      antenna: entry.antenna || "",
      web_url: entry.web_url || "",
      spots_24h: dbSpotCountMap.get(call) || 0,
      source: "listed",
      status: "listed",
      last_seen_ts: null,
      age_sec: null,
      notes: entry.notes || "",
    });
  }

  const allSkimmers = [...mergedMap.values()];

  // Build per-band summary counts across ALL skimmers (unfiltered, for the top band matrix)
  const bandMatrix = OHFD_BANDS.map((b) => ({
    band: b.band,
    dial_hz: b.dial_hz,
    center_hz: b.center_hz,
    label: b.label,
    online: 0,
    stale: 0,
    listed: 0,
    offline: 0,
  }));
  const bandLookup = new Map(bandMatrix.map((b) => [b.band, b]));

  let totalOnline = 0;
  let totalStale = 0;
  let totalListed = 0;
  for (const sk of allSkimmers) {
    if (sk.status === "online") totalOnline++;
    else if (sk.status === "stale") totalStale++;
    else if (sk.status === "listed") totalListed++;

    for (const band of sk.bands) {
      const slot = bandLookup.get(band);
      if (slot && sk.status in slot) {
        slot[sk.status]++;
      }
    }
  }

  const filtered = bandFilter
    ? allSkimmers.filter((s) => s.bands.includes(bandFilter))
    : allSkimmers;

  // Sort: online first, then stale, then listed, then offline; tie-break by spots_24h then callsign
  const rank = { online: 0, stale: 1, listed: 2, offline: 3 };
  filtered.sort((a, b) => {
    const rDiff = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    if (rDiff !== 0) return rDiff;
    if (b.spots_24h !== a.spots_24h) return b.spots_24h - a.spots_24h;
    return a.callsign.localeCompare(b.callsign);
  });

  return jsonResponse(
    {
      ok: true,
      generated_at_utc: new Date(nowSec * 1000).toISOString(),
      summary: {
        online: totalOnline,
        stale: totalStale,
        listed: totalListed,
        total: allSkimmers.length,
      },
      bands: bandMatrix,
      skimmers: filtered,
    },
    200,
    { "Cache-Control": "public, max-age=30" }
  );
}

/**
 * POST /api/v1/heartbeat
 */
async function handlePostHeartbeat(request, env, nowSec) {
  const parsed = await readJsonBody(request, MAX_HEARTBEAT_BYTES);
  if (!parsed.ok) return jsonResponse({ ok: false, error: parsed.error }, parsed.status);

  const v = validateHeartbeat(parsed.data);
  if (!v.ok) return jsonResponse({ ok: false, error: v.error }, 400);
  const hb = v.value;

  const ipInfo = await getClientIpInfo(request);
  const ipRl = await checkRateLimit(
    env.DB,
    `hb_ip:${ipInfo.rateKeyHash.slice(0, 24)}`,
    IP_MAX_HEARTBEATS_PER_MIN,
    IP_WINDOW_SEC,
    nowSec
  );
  if (!ipRl.allowed) {
    return jsonResponse({ ok: false, error: "Rate limit exceeded; retry in 60s" }, 429);
  }

  const rawAsn = Number(request.cf?.asn);
  const clientAsn = Number.isInteger(rawAsn) && rawAsn > 0 ? rawAsn : null;

  const existing = await env.DB.prepare(
    "SELECT token_hash, first_seen_ts, last_seen_ts, last_ip_hash, last_ipv4_hash, last_ipv6_hash, last_asn, ipv4_first_seen_ts, ipv6_first_seen_ts, bands_json, dials_json, band_ts_json FROM skimmers WHERE callsign = ?"
  )
    .bind(hb.callsign)
    .first();

  const matchesStoredIp = (row) => {
    if (!row || !ipInfo.verifiedHash) return false;
    if (row.last_ip_hash && row.last_ip_hash === ipInfo.verifiedHash) return true;
    if (ipInfo.family === "v4" && row.last_ipv4_hash && row.last_ipv4_hash === ipInfo.verifiedHash) return true;
    if (
      ipInfo.family === "v6" &&
      ((row.last_ipv6_hash && row.last_ipv6_hash === ipInfo.verifiedHash) ||
        (ipInfo.legacyV6Hash && row.last_ip_hash && row.last_ip_hash === ipInfo.legacyV6Hash))
    ) {
      return true;
    }
    return false;
  };

  // Optional soft station-ownership token verification (constant-time SHA-256 compare)
  let tokenHashToStore = existing?.token_hash || null;
  let tokenVerified = false;
  const sameKnownIp = matchesStoredIp(existing);
  let dualStackComplementaryFill = false;
  if (existing?.token_hash) {
    if (!hb.token) {
      return jsonResponse(
        { ok: false, error: "Station token required to update claimed callsign" },
        403
      );
    }
    const providedHash = await sha256Hex(hb.token);
    if (!timingSafeHexEqual(existing.token_hash, providedHash)) {
      return jsonResponse({ ok: false, error: "Invalid station token" }, 403);
    }
    tokenVerified = true;
  } else if (existing) {
    // Existing unclaimed row: guard against hijacking online rows (including NULL last_ip_hash),
    // and prevent 2-step token takeover after dormant IP changes (H1, M4).
    // Allow unclaimed dual-stack skimmers (e.g. Happy Eyeballs switching IPv4 <-> IPv6 on the
    // exact same ISP ASN) to populate an empty complementary address family slot WITHOUT
    // overwriting the existing family, claiming a token, or inheriting the other family's trust age.
    const isRecentlyActive = nowSec - Number(existing.last_seen_ts || 0) <= STALE_WINDOW_SEC;
    const sameKnownAsn =
      clientAsn !== null &&
      Number.isInteger(Number(existing.last_asn)) &&
      Number(existing.last_asn) > 0 &&
      Number(existing.last_asn) === clientAsn;
    dualStackComplementaryFill =
      !sameKnownIp &&
      Boolean(ipInfo.verifiedHash) &&
      sameKnownAsn &&
      ((ipInfo.family === "v6" && Boolean(existing.last_ipv4_hash) && !existing.last_ipv6_hash) ||
        (ipInfo.family === "v4" && Boolean(existing.last_ipv6_hash) && !existing.last_ipv4_hash));

    if (!sameKnownIp && !dualStackComplementaryFill && isRecentlyActive) {
      return jsonResponse(
        {
          ok: false,
          error: "Active skimmer callsign cannot be updated from an unverified or different IP; set a station token before moving hosts",
        },
        403
      );
    }
    if (hb.token) {
      const familyFirstSeen =
        ipInfo.family === "v4"
          ? Number(existing.ipv4_first_seen_ts || existing.first_seen_ts || nowSec)
          : ipInfo.family === "v6"
            ? Number(existing.ipv6_first_seen_ts || existing.first_seen_ts || nowSec)
            : Number(existing.first_seen_ts || nowSec);
      const establishedOnSameIp = sameKnownIp && nowSec - familyFirstSeen >= 86400;
      if (!establishedOnSameIp) {
        return jsonResponse(
          {
            ok: false,
            error: "Station token may only be claimed on an existing callsign after 24h continuous operation on the same IP",
          },
          403
        );
      }
      tokenHashToStore = await sha256Hex(hb.token);
    }
  } else if (hb.token) {
    // Brand-new callsign: require a verified client IP to claim a station token on initial registration
    if (!ipInfo.verifiedHash) {
      return jsonResponse({ ok: false, error: "Verified client IP required to claim station token" }, 403);
    }
    tokenHashToStore = await sha256Hex(hb.token);
  }

  // Merge active per-band heartbeats so multi-process skimmers (e.g. separate ohfd-decode
  // instances for 40m, 30m, and 20m under one callsign) accumulate all active bands instead
  // of overwriting each other or triggering each other's write cooldown.
  const prevBandMap = existing
    ? parseBandTsMap(existing.band_ts_json, existing.bands_json, existing.last_seen_ts)
    : {};

  // Allow token-authenticated IP changes, dual-stack complementary fills, and first-time ASN
  // capture on verified IPs to persist immediately without waiting out the write cooldown.
  const familySlotMatches =
    ipInfo.family === "v4"
      ? existing?.last_ipv4_hash === ipInfo.verifiedHash
      : ipInfo.family === "v6"
        ? existing?.last_ipv6_hash === ipInfo.verifiedHash
        : true;
  const verifiedIpChanged =
    (tokenVerified &&
      Boolean(ipInfo.verifiedHash) &&
      (!familySlotMatches || existing?.last_ip_hash !== ipInfo.verifiedHash)) ||
    dualStackComplementaryFill ||
    (sameKnownIp && clientAsn !== null && Number(existing?.last_asn || 0) !== clientAsn);

  // Per-band write cooldown: only throttle when EVERY reported band was already written recently.
  if (existing && hb.bands.length > 0 && !verifiedIpChanged) {
    let minAge = Infinity;
    let allRecent = true;
    for (const b of hb.bands) {
      const entry = prevBandMap[b];
      if (!entry || nowSec - entry.ts >= HEARTBEAT_COOLDOWN_SEC) {
        allRecent = false;
        break;
      }
      const age = Math.max(0, nowSec - entry.ts);
      if (age < minAge) minAge = age;
    }
    if (allRecent) {
      return jsonResponse(
        {
          ok: true,
          callsign: hb.callsign,
          status: "online",
          throttled: true,
          next_allowed_sec: Math.max(1, HEARTBEAT_COOLDOWN_SEC - minAge),
        },
        200
      );
    }
  }

  const nextBandMap = {};
  const singleRigQsy = isSingleVfoTransceiver(hb.software) && hb.bands.length === 1;
  if (!singleRigQsy) {
    for (const [b, info] of Object.entries(prevBandMap)) {
      if (nowSec - info.ts <= ONLINE_WINDOW_SEC) {
        nextBandMap[b] = info;
      }
    }
  }
  for (let i = 0; i < hb.bands.length; i++) {
    const b = hb.bands[i];
    const dialHz =
      hb.dials_hz.length === hb.bands.length
        ? hb.dials_hz[i]
        : hb.bands.length === 1 && hb.dials_hz.length > 0
          ? hb.dials_hz[0]
          : null;
    nextBandMap[b] = { ts: nowSec, dial_hz: dialHz };
  }

  const mergedBands = sortBandsCanonical(Object.keys(nextBandMap));
  const mergedDials = [
    ...new Set(
      mergedBands
        .map((b) => nextBandMap[b]?.dial_hz)
        .filter((d) => Number.isFinite(d) && d > 0)
    ),
  ].sort((a, b) => a - b);
  const finalDials = mergedDials.length > 0 ? mergedDials : hb.dials_hz;

  // Reset first_seen_ts and clear stale other-family IP hash whenever an unclaimed row transitions
  // from NULL last_ip_hash OR reappears from a different IP after going dormant (H1, M4).
  // A dual-stack complementary fill on the same ISP ASN preserves the existing family and starts
  // an independent trust-age clock for the newly populated family.
  const unclaimedOriginChanged =
    Boolean(existing) &&
    !existing.token_hash &&
    Boolean(ipInfo.verifiedHash) &&
    !sameKnownIp &&
    !dualStackComplementaryFill;
  const firstSeenToStore = unclaimedOriginChanged
    ? nowSec
    : Number(existing?.first_seen_ts || nowSec);

  const nextLastIpHash = dualStackComplementaryFill
    ? existing?.last_ip_hash || ipInfo.verifiedHash
    : ipInfo.verifiedHash;
  const nextIpv4Hash =
    ipInfo.family === "v4"
      ? ipInfo.verifiedHash
      : unclaimedOriginChanged
        ? null
        : existing?.last_ipv4_hash || null;
  const nextIpv6Hash =
    ipInfo.family === "v6"
      ? ipInfo.verifiedHash
      : unclaimedOriginChanged
        ? null
        : existing?.last_ipv6_hash || null;

  // Only stamp per-family first_seen_ts when a complementary dual-stack family is newly bound;
  // primary families inherit first_seen_ts directly (reset on unclaimedOriginChanged).
  const nextIpv4FirstSeen =
    dualStackComplementaryFill && ipInfo.family === "v4"
      ? nowSec
      : unclaimedOriginChanged
        ? null
        : existing?.ipv4_first_seen_ts ?? null;
  const nextIpv6FirstSeen =
    dualStackComplementaryFill && ipInfo.family === "v6"
      ? nowSec
      : unclaimedOriginChanged
        ? null
        : existing?.ipv6_first_seen_ts ?? null;
  const nextLastAsn = clientAsn ?? (unclaimedOriginChanged ? null : existing?.last_asn ?? null);

  const region = classifyRegion(hb.lat, hb.lon);
  await env.DB.prepare(
    "INSERT INTO skimmers (callsign, grid, lat, lon, region, bands_json, dials_json, band_ts_json, software, rig, antenna, web_url, spots_24h, token_hash, last_ip_hash, last_ipv4_hash, last_ipv6_hash, last_asn, ipv4_first_seen_ts, ipv6_first_seen_ts, first_seen_ts, last_seen_ts) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(callsign) DO UPDATE SET " +
      "grid = excluded.grid, lat = excluded.lat, lon = excluded.lon, region = excluded.region, " +
      "bands_json = excluded.bands_json, dials_json = excluded.dials_json, band_ts_json = excluded.band_ts_json, " +
      "software = excluded.software, rig = excluded.rig, antenna = excluded.antenna, web_url = excluded.web_url, " +
      "spots_24h = excluded.spots_24h, token_hash = COALESCE(skimmers.token_hash, excluded.token_hash), " +
      "last_ip_hash = COALESCE(excluded.last_ip_hash, skimmers.last_ip_hash), " +
      "last_ipv4_hash = excluded.last_ipv4_hash, last_ipv6_hash = excluded.last_ipv6_hash, " +
      "last_asn = excluded.last_asn, ipv4_first_seen_ts = excluded.ipv4_first_seen_ts, ipv6_first_seen_ts = excluded.ipv6_first_seen_ts, " +
      "first_seen_ts = excluded.first_seen_ts, last_seen_ts = excluded.last_seen_ts"
  )
    .bind(
      hb.callsign,
      hb.grid,
      hb.lat,
      hb.lon,
      region,
      JSON.stringify(mergedBands),
      JSON.stringify(finalDials),
      JSON.stringify(nextBandMap),
      hb.software,
      hb.rig,
      hb.antenna,
      hb.web_url,
      hb.spots_24h,
      tokenHashToStore,
      nextLastIpHash,
      nextIpv4Hash,
      nextIpv6Hash,
      nextLastAsn,
      nextIpv4FirstSeen,
      nextIpv6FirstSeen,
      firstSeenToStore,
      nowSec
    )
    .run();

  logEvent("info", "skimmer_heartbeat", {
    callsign: hb.callsign,
    grid: hb.grid,
    bands: mergedBands,
    software: hb.software,
  });

  return jsonResponse({
    ok: true,
    callsign: hb.callsign,
    grid: hb.grid,
    region,
    bands: mergedBands,
    status: "online",
    claimed: Boolean(tokenHashToStore),
  });
}

/**
 * Resolve TX coordinates from precision telemetry GPS (Schema 1/6) when valid,
 * falling back to Maidenhead grid center.
 */
function resolveSpotCoords(grid, telemetry) {
  if (telemetry && typeof telemetry === "object") {
    const tLat = Number(telemetry.lat);
    const tLon = Number(telemetry.lon);
    if (
      Number.isFinite(tLat) &&
      Number.isFinite(tLon) &&
      tLat >= -90 &&
      tLat <= 90 &&
      tLon >= -180 &&
      tLon <= 180 &&
      !(tLat === 0 && tLon === 0)
    ) {
      return { lat: Math.round(tLat * 1e4) / 1e4, lon: Math.round(tLon * 1e4) / 1e4 };
    }
  }
  if (grid) {
    const pos = gridToLatLon(grid);
    if (pos) {
      return { lat: Math.round(pos.lat * 1e4) / 1e4, lon: Math.round(pos.lon * 1e4) / 1e4 };
    }
  }
  return null;
}

function mapSpotRow(r) {
  const telemetry = safeJsonObject(r.telemetry_json);
  const txPos = resolveSpotCoords(r.tx_grid, telemetry);
  const rxPos = resolveSpotCoords(r.rx_grid, null);
  return {
    id: r.id,
    ts: r.ts,
    ts_utc: new Date(r.ts * 1000).toISOString(),
    tx_call: r.tx_call,
    tx_ssid: r.tx_ssid,
    tx_grid: r.tx_grid,
    tx_lat: txPos ? txPos.lat : null,
    tx_lon: txPos ? txPos.lon : null,
    tx_pwr_dbm: r.tx_pwr_dbm,
    tier: r.tier,
    schema_id: r.schema_id,
    telemetry,
    rx_call: r.rx_call,
    rx_grid: r.rx_grid,
    rx_lat: rxPos ? rxPos.lat : null,
    rx_lon: rxPos ? rxPos.lon : null,
    band: r.band,
    freq_hz: r.freq_hz,
    snr_db: r.snr_db,
    distance_km: r.distance_km,
    km_per_mw: r.km_per_mw,
  };
}

/**
 * Shared filter validation + D1 query for /api/v1/spots and /api/v1/spots.csv.
 */
async function queryFilteredSpots(url, env, nowSec, maxLimit = 500) {
  const band = url.searchParams.get("band")?.trim().toLowerCase() || "";
  const tier = url.searchParams.get("tier")?.trim().toUpperCase() || "";
  const callRaw = url.searchParams.get("call")?.trim().toUpperCase() || "";
  const txCallRaw = url.searchParams.get("tx_call")?.trim().toUpperCase() || "";
  const rxCallRaw = url.searchParams.get("rx_call")?.trim().toUpperCase() || "";
  const schemaRaw = url.searchParams.get("schema");
  const sinceRaw = url.searchParams.get("since_sec");
  const submwOnly = url.searchParams.get("submw") === "1";
  const rawLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), maxLimit) : 100;

  if (band && !VALID_BAND_SET.has(band)) {
    return { ok: false, status: 400, error: "Invalid band filter" };
  }
  if (tier && !["OHFD30", "OHFD60", "OHFD120"].includes(tier)) {
    return { ok: false, status: 400, error: "Invalid tier filter" };
  }
  if (callRaw && !/^[A-Z0-9/-]{1,16}$/.test(callRaw)) {
    return { ok: false, status: 400, error: "Invalid callsign filter" };
  }
  let txSel = null;
  if (txCallRaw) {
    txSel = parseStationSelector(txCallRaw);
    if (!txSel) return { ok: false, status: 400, error: "Invalid tx_call filter" };
  }
  if (rxCallRaw && !/^[A-Z0-9/-]{2,16}$/.test(rxCallRaw)) {
    return { ok: false, status: 400, error: "Invalid rx_call filter" };
  }
  let schemaId = null;
  if (schemaRaw !== null && schemaRaw !== "") {
    const parsedSchema = Number(schemaRaw);
    if (!Number.isInteger(parsedSchema) || parsedSchema < 0 || parsedSchema > 7) {
      return { ok: false, status: 400, error: "Invalid schema filter (0..7)" };
    }
    schemaId = parsedSchema;
  }
  let sinceSec = null;
  if (sinceRaw !== null && sinceRaw !== "") {
    const parsedSince = Number(sinceRaw);
    if (!Number.isInteger(parsedSince) || parsedSince < 60 || parsedSince > 30 * 86400) {
      return { ok: false, status: 400, error: "Invalid since_sec filter (60..2592000)" };
    }
    sinceSec = parsedSince;
  }

  const clauses = [];
  const binds = [];
  if (band) {
    clauses.push("band = ?");
    binds.push(band);
  }
  if (tier) {
    clauses.push("tier = ?");
    binds.push(tier);
  }
  if (callRaw) {
    const callSel = parseStationSelector(callRaw);
    if (callSel && callSel.ssid !== null) {
      clauses.push("((tx_call = ? AND tx_ssid = ?) OR rx_call LIKE ?)");
      binds.push(callSel.baseCall, callSel.ssid, `${callRaw}%`);
    } else {
      const like = `${callRaw}%`;
      clauses.push("(tx_call LIKE ? OR rx_call LIKE ?)");
      binds.push(like, like);
    }
  }
  if (txSel) {
    clauses.push("tx_call = ?");
    binds.push(txSel.baseCall);
    if (txSel.ssid !== null) {
      clauses.push("tx_ssid = ?");
      binds.push(txSel.ssid);
    }
  }
  if (rxCallRaw) {
    clauses.push("rx_call = ?");
    binds.push(rxCallRaw);
  }
  if (schemaId !== null) {
    clauses.push("schema_id = ?");
    binds.push(schemaId);
  }
  if (sinceSec !== null) {
    clauses.push("ts >= ?");
    binds.push(nowSec - sinceSec);
  }
  if (submwOnly) {
    clauses.push("tx_pwr_dbm IS NOT NULL AND tx_pwr_dbm <= 0");
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const spotsRes = await env.DB.prepare(
    `SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw ` +
      `FROM spots ${where} ORDER BY ts DESC LIMIT ?`
  )
    .bind(...binds, limit)
    .all();

  const spots = (spotsRes.results || []).map(mapSpotRow);
  const isUnfiltered24h = Boolean(
    !band && !tier && !callRaw && !txSel && !rxCallRaw && schemaId === null && !submwOnly && sinceSec === 86400
  );
  return { ok: true, spots, txSel, callRaw, where, binds, isUnfiltered24h };
}

/**
 * GET /api/v1/spots
 */
async function handleGetSpots(url, env, nowSec) {
  const q = await queryFilteredSpots(url, env, nowSec, 500);
  if (!q.ok) return jsonResponse({ ok: false, error: q.error }, q.status);
  const { spots, where, binds, isUnfiltered24h } = q;

  // Full-window deduplicated propagation paths (1 row per TX+SSID+RX+band) so busy
  // stations never evict rarer DX paths (e.g. polar hops) from the map behind LIMIT.
  const mapStmt = env.DB.prepare(
    `SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw, path_count, best_snr_db ` +
      `FROM (` +
      `  SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw, ` +
      `    ROW_NUMBER() OVER (PARTITION BY tx_call, tx_ssid, rx_call, band ORDER BY ts DESC, id DESC) AS rn, ` +
      `    COUNT(*) OVER (PARTITION BY tx_call, tx_ssid, rx_call, band) AS path_count, ` +
      `    MAX(snr_db) OVER (PARTITION BY tx_call, tx_ssid, rx_call, band) AS best_snr_db ` +
      `  FROM spots ${where}` +
      `) WHERE rn = 1 ORDER BY ts DESC LIMIT 500`
  );
  const mapRes = await (binds.length ? mapStmt.bind(...binds) : mapStmt).all();
  const mapSpots = (mapRes.results || []).map((r) => ({
    ...mapSpotRow(r),
    path_count: Number(r.path_count) || 1,
    best_snr_db: r.best_snr_db !== undefined && r.best_snr_db !== null ? Number(r.best_snr_db) : r.snr_db,
  }));

  // Derive total_matching directly from mapSpots when under the 500-path cap (saves a full D1 scan)
  let totalMatching;
  if (mapSpots.length < 500) {
    totalMatching = mapSpots.reduce((acc, s) => acc + (s.path_count || 1), 0);
  } else {
    const countStmt = env.DB.prepare(`SELECT COUNT(*) AS total_matching FROM spots ${where}`);
    const countRow = await (binds.length ? countStmt.bind(...binds) : countStmt).first();
    totalMatching = Number(countRow?.total_matching) || spots.length;
  }

  // Sub-Milliwatt Club leaderboard (<= 0 dBm, last 30 days, best km/mW per TX+RX+band)
  const lbRes = await env.DB.prepare(
    "SELECT tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, rx_call, rx_grid, band, snr_db, distance_km, km_per_mw, ts " +
      "FROM spots WHERE tx_pwr_dbm IS NOT NULL AND tx_pwr_dbm <= 0 AND km_per_mw IS NOT NULL " +
      "ORDER BY km_per_mw DESC LIMIT 25"
  ).all();

  const leaderboard = (lbRes.results || []).map((r) => ({
    ...r,
    ts_utc: new Date(r.ts * 1000).toISOString(),
  }));

  // Reuse mapSpots for 24h summary on the default unfiltered 24h view (saves another D1 scan)
  let stats24h;
  if (isUnfiltered24h && mapSpots.length < 500) {
    stats24h = {
      spots: totalMatching,
      unique_tx: new Set(mapSpots.map((s) => s.tx_call)).size,
      unique_rx: new Set(mapSpots.map((s) => s.rx_call)).size,
    };
  } else {
    const statsRow = await env.DB.prepare(
      "SELECT COUNT(*) AS spots_24h, COUNT(DISTINCT tx_call) AS tx_24h, COUNT(DISTINCT rx_call) AS rx_24h " +
        "FROM spots WHERE ts >= ?"
    )
      .bind(nowSec - 86400)
      .first();
    stats24h = {
      spots: Number(statsRow?.spots_24h) || 0,
      unique_tx: Number(statsRow?.tx_24h) || 0,
      unique_rx: Number(statsRow?.rx_24h) || 0,
    };
  }

  return jsonResponse(
    {
      ok: true,
      generated_at_utc: new Date(nowSec * 1000).toISOString(),
      stats_24h: stats24h,
      total_matching: totalMatching,
      spots,
      map_spots: mapSpots,
      submw_leaderboard: leaderboard,
    },
    200,
    { "Cache-Control": "public, max-age=30" }
  );
}

/**
 * GET /api/v1/spots.csv
 */
async function handleGetSpotsCsv(url, env, nowSec) {
  const q = await queryFilteredSpots(url, env, nowSec, 1000);
  if (!q.ok) return jsonResponse({ ok: false, error: q.error }, q.status);
  const label = (q.txSel?.full || q.callRaw || "all").replace(/[^A-Z0-9_-]/g, "_").toLowerCase();
  const csv = renderSpotsCsv(q.spots);
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `inline; filename="ohfd-${label}-spots.csv"`,
      "Cache-Control": "public, max-age=30",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
    },
  });
}

/**
 * GET /api/v1/station/:call/latest
 */
async function handleGetStationLatest(rawCall, url, env, nowSec) {
  const sel = parseStationSelector(rawCall);
  if (!sel) {
    return jsonResponse({ ok: false, error: "Invalid station callsign" }, 400);
  }
  const band = url.searchParams.get("band")?.trim().toLowerCase() || "";
  if (band && !VALID_BAND_SET.has(band)) {
    return jsonResponse({ ok: false, error: "Invalid band filter" }, 400);
  }
  const schemaRaw = url.searchParams.get("schema");
  let schemaId = null;
  if (schemaRaw !== null && schemaRaw !== "") {
    const parsedSchema = Number(schemaRaw);
    if (!Number.isInteger(parsedSchema) || parsedSchema < 0 || parsedSchema > 7) {
      return jsonResponse({ ok: false, error: "Invalid schema filter (0..7)" }, 400);
    }
    schemaId = parsedSchema;
  }

  const baseClauses = ["tx_call = ?"];
  const baseBinds = [sel.baseCall];
  if (sel.ssid !== null) {
    baseClauses.push("tx_ssid = ?");
    baseBinds.push(sel.ssid);
  }
  const latestClauses = [...baseClauses];
  const latestBinds = [...baseBinds];
  if (band) {
    latestClauses.push("band = ?");
    latestBinds.push(band);
  }
  if (schemaId !== null) {
    latestClauses.push("schema_id = ?");
    latestBinds.push(schemaId);
  }

  const latestRow = await env.DB.prepare(
    `SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw ` +
      `FROM spots WHERE ${latestClauses.join(" AND ")} ORDER BY ts DESC LIMIT 1`
  )
    .bind(...latestBinds)
    .first();

  const statsRow = await env.DB.prepare(
    `SELECT COUNT(*) AS spots_30d, ` +
      `SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS spots_24h, ` +
      `COUNT(DISTINCT rx_call) AS skimmers_30d, ` +
      `MAX(snr_db) AS best_snr_db, ` +
      `MIN(snr_db) AS deepest_snr_db, ` +
      `MAX(distance_km) AS max_distance_km, ` +
      `MAX(km_per_mw) AS best_km_per_mw ` +
      `FROM spots WHERE ${baseClauses.join(" AND ")}`
  )
    .bind(nowSec - 86400, ...baseBinds)
    .first();

  const distinctRes = await env.DB.prepare(
    `SELECT DISTINCT schema_id, band FROM spots WHERE ${baseClauses.join(" AND ")} ORDER BY schema_id ASC`
  )
    .bind(...baseBinds)
    .all();

  const ssidsRes = await env.DB.prepare(
    `SELECT DISTINCT tx_ssid FROM spots WHERE tx_call = ? ORDER BY tx_ssid ASC`
  )
    .bind(sel.baseCall)
    .all();

  const schemasSeen = [...new Set((distinctRes.results || []).map((r) => Number(r.schema_id)))].sort((a, b) => a - b);
  const bandsSeen = [...new Set((distinctRes.results || []).map((r) => r.band).filter(Boolean))];
  const ssidsSeen = [...new Set((ssidsRes.results || []).map((r) => Number(r.tx_ssid)))].sort((a, b) => a - b);

  const mapped = latestRow ? mapSpotRow(latestRow) : null;
  const flat = mapped ? flattenSpot(mapped) : null;

  return jsonResponse(
    {
      ok: true,
      found: Boolean(flat),
      station: sel.full,
      base_call: sel.baseCall,
      ssid: sel.ssid,
      generated_at_utc: new Date(nowSec * 1000).toISOString(),
      age_sec: mapped ? Math.max(0, nowSec - mapped.ts) : null,
      latest: flat,
      telemetry: mapped ? mapped.telemetry : null,
      stats: {
        spots_24h: Number(statsRow?.spots_24h) || 0,
        spots_30d: Number(statsRow?.spots_30d) || 0,
        skimmers_30d: Number(statsRow?.skimmers_30d) || 0,
        best_snr_db: statsRow?.best_snr_db ?? null,
        deepest_snr_db: statsRow?.deepest_snr_db ?? null,
        max_distance_km: statsRow?.max_distance_km ?? null,
        best_km_per_mw: statsRow?.best_km_per_mw ?? null,
        schemas_seen: schemasSeen,
        bands_seen: bandsSeen,
        ssids_seen: ssidsSeen,
      },
    },
    200,
    { "Cache-Control": "public, max-age=15" }
  );
}

/**
 * GET /badge/:call.svg
 */
async function handleGetStationBadge(rawCall, env, nowSec) {
  const sel = parseStationSelector(rawCall);
  if (!sel) {
    return jsonResponse({ ok: false, error: "Invalid station callsign" }, 400);
  }
  const clauses = ["tx_call = ?"];
  const binds = [sel.baseCall];
  if (sel.ssid !== null) {
    clauses.push("tx_ssid = ?");
    binds.push(sel.ssid);
  }
  const row = await env.DB.prepare(
    `SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw ` +
      `FROM spots WHERE ${clauses.join(" AND ")} ORDER BY ts DESC LIMIT 1`
  )
    .bind(...binds)
    .first();

  const svg = renderStationBadgeSvg(sel.full, row ? mapSpotRow(row) : null, nowSec);
  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
    },
  });
}

/**
 * GET /feed/:call.xml
 */
async function handleGetStationFeed(rawCall, env, primaryHost, nowSec) {
  const sel = parseStationSelector(rawCall);
  if (!sel) {
    return jsonResponse({ ok: false, error: "Invalid station callsign" }, 400);
  }
  const clauses = ["tx_call = ?"];
  const binds = [sel.baseCall];
  if (sel.ssid !== null) {
    clauses.push("tx_ssid = ?");
    binds.push(sel.ssid);
  }
  const res = await env.DB.prepare(
    `SELECT id, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw ` +
      `FROM spots WHERE ${clauses.join(" AND ")} ORDER BY ts DESC LIMIT 50`
  )
    .bind(...binds)
    .all();

  const spots = (res.results || []).map(mapSpotRow);
  const xml = renderAtomFeedXml(sel.full, spots, primaryHost, nowSec);
  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/atom+xml; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
    },
  });
}

/**
 * POST /api/v1/spot
 */
async function handlePostSpot(request, env, ctx, nowSec) {
  const parsed = await readJsonBody(request, MAX_SPOT_BYTES);
  if (!parsed.ok) return jsonResponse({ ok: false, error: parsed.error }, parsed.status);

  const v = validateSpot(parsed.data, nowSec);
  if (!v.ok) return jsonResponse({ ok: false, error: v.error }, 400);
  const sp = v.value;

  const ipInfo = await getClientIpInfo(request);
  const ipRl = await checkRateLimit(
    env.DB,
    `sp_ip:${ipInfo.rateKeyHash.slice(0, 24)}`,
    IP_MAX_SPOTS_PER_MIN,
    IP_WINDOW_SEC,
    nowSec
  );
  if (!ipRl.allowed) {
    return jsonResponse({ ok: false, error: "Spot rate limit exceeded; retry in 60s" }, 429);
  }

  let distKm = null;
  let kmPerMw = null;
  if (sp.tx_grid) {
    const txPos = gridToLatLon(sp.tx_grid);
    const rxPos = gridToLatLon(sp.rx_grid);
    if (txPos && rxPos) {
      distKm = distanceKm(txPos.lat, txPos.lon, rxPos.lat, rxPos.lon);
      kmPerMw = computeKmPerMw(distKm, sp.tx_pwr_dbm);
    }
  }

  const bucket25 = Math.floor(sp.ts / 25);
  const dedupeKey = `${sp.tx_call}|${sp.tx_ssid}|${sp.rx_call}|${sp.tier}|${bucket25}`;

  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(
      dedupeKey,
      sp.ts,
      sp.tx_call,
      sp.tx_ssid,
      sp.tx_grid,
      sp.tx_pwr_dbm,
      sp.tier,
      sp.schema_id,
      sp.telemetry ? JSON.stringify(sp.telemetry) : null,
      sp.rx_call,
      sp.rx_grid,
      sp.band,
      sp.freq_hz,
      sp.snr_db,
      distKm,
      kmPerMw
    )
    .run();

  const deduped = (ins.meta?.changes ?? 0) === 0;
  if (!deduped) {
    logEvent("info", "spot_ingested", {
      tx_call: sp.tx_call,
      rx_call: sp.rx_call,
      band: sp.band,
      tier: sp.tier,
      snr_db: sp.snr_db,
      distance_km: distKm,
    });
    if (sp.schema_id === 5) {
      const spotTokenHash = sp.token ? await sha256Hex(sp.token) : null;
      const bridgePromise = dispatchSpotBridges({
        spot: sp,
        ipHash: ipInfo.verifiedHash,
        ipFamily: ipInfo.family,
        legacyV6Hash: ipInfo.legacyV6Hash,
        spotTokenHash,
        env,
        nowSec,
        logEvent,
      });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(bridgePromise);
      } else {
        await bridgePromise;
      }
    }
  }

  return jsonResponse(
    {
      ok: true,
      deduped,
      band: sp.band,
      distance_km: distKm,
      km_per_mw: kmPerMw,
    },
    deduped ? 200 : 201
  );
}

/**
 * POST /api/v1/ack/claim
 */
async function handlePostAckClaim(request, env, nowSec) {
  const ipInfo = await getClientIpInfo(request);
  const ipCap = await consumeAtomicCap(env.DB, `ack_ip:${ipInfo.rateKeyHash}`, 30, IP_WINDOW_SEC, nowSec);
  if (!ipCap.allowed) {
    return jsonResponse({ ok: false, error: "IP rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
  }
  const parsed = await readJsonBody(request, 4096);
  if (!parsed.ok) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }
  const body = parsed.data || {};
  const token =
    typeof body.token === "string" && body.token.trim()
      ? body.token
      : request.headers.get("X-OHFD-Token") || "";
  const res = await claimSpotAck({
    env,
    nowSec,
    callsignRaw: body.callsign,
    tokenRaw: token,
    bandRaw: body.band,
    logEvent,
  });
  return jsonResponse(res.body, res.status, { "Cache-Control": "no-store" });
}

/**
 * POST /api/v1/ack/complete
 */
async function handlePostAckComplete(request, env, nowSec) {
  const ipInfo = await getClientIpInfo(request);
  const ipCap = await consumeAtomicCap(env.DB, `ack_ip:${ipInfo.rateKeyHash}`, 30, IP_WINDOW_SEC, nowSec);
  if (!ipCap.allowed) {
    return jsonResponse({ ok: false, error: "IP rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
  }
  const parsed = await readJsonBody(request, 4096);
  if (!parsed.ok) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }
  const body = parsed.data || {};
  const token =
    typeof body.token === "string" && body.token.trim()
      ? body.token
      : request.headers.get("X-OHFD-Token") || "";
  const res = await completeSpotAck({
    env,
    nowSec,
    callsignRaw: body.callsign,
    tokenRaw: token,
    ackIdRaw: body.ack_id,
    outcomeRaw: body.outcome,
    detailRaw: body.detail,
    logEvent,
  });
  return jsonResponse(res.body, res.status, { "Cache-Control": "no-store" });
}

/**
 * GET /api/v1/bridge/stats
 */
async function handleGetBridgeStats(env, nowSec) {
  const bridges = await getAllBridgeStats(env, nowSec);
  return jsonResponse(
    {
      ok: true,
      generated_at_utc: new Date(nowSec * 1000).toISOString(),
      bridges,
    },
    200,
    { "Cache-Control": "public, max-age=15" }
  );
}

/**
 * Infer a canonical Content-Type from the request pathname when env.ASSETS omits it.
 */
function inferContentType(pathname) {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith("/") || lower.endsWith(".html") || !lower.split("/").pop().includes(".")) {
    return "text/html; charset=utf-8";
  }
  return "";
}

/**
 * Add security headers (and guaranteed Content-Type) to static HTML/asset responses served via env.ASSETS.
 */
function withSecurityHeaders(response, pathname) {
  const headers = new Headers(response.headers);
  const existingCt = (headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (
    response.status >= 200 &&
    response.status < 300 &&
    (!existingCt ||
      existingCt === "application/octet-stream" ||
      (existingCt === "text/plain" &&
        (pathname.toLowerCase().endsWith(".webmanifest") || pathname === "/tx/sw.js")))
  ) {
    const inferred = inferContentType(pathname);
    if (inferred) {
      headers.set("Content-Type", inferred);
    }
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  if (pathname === "/tx/sw.js") {
    headers.set("Cache-Control", "no-cache");
    headers.set("Service-Worker-Allowed", "/tx/");
  }
  if ((headers.get("Content-Type") || "").toLowerCase().includes("text/html")) {
    const scriptSrc = pathname.startsWith("/tx")
      ? "'self' 'unsafe-inline' 'wasm-unsafe-eval'"
      : "'self' 'unsafe-inline' https://cdn.jsdelivr.net";
    const styleSrc = pathname.startsWith("/tx")
      ? "'self' 'unsafe-inline'"
      : "'self' 'unsafe-inline' https://cdn.jsdelivr.net";
    headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src ${scriptSrc}; style-src ${styleSrc}; img-src 'self' data: https://server.arcgisonline.com; connect-src 'self' https://ohf2800.org; media-src 'self' blob:; worker-src 'self'; manifest-src 'self'; base-uri 'self'; form-action 'self'`
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Cloudflare Edge Cache wrapper (caches.default) for read-only D1 endpoints.
 * Dramatically reduces D1 row reads under concurrent browser polling while
 * remaining a transparent pass-through in local Node.js unit tests.
 */
async function withEdgeCache(request, ctx, ttlSec, producer) {
  const edgeCache = typeof caches !== "undefined" && caches?.default ? caches.default : null;
  if (!edgeCache) {
    return await producer();
  }
  const cacheKey = new Request(request.url, { method: "GET" });
  const hit = await edgeCache.match(cacheKey);
  if (hit) {
    const h = new Headers(hit.headers);
    h.set("X-OHFD-Cache", "HIT");
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers: h });
  }
  const resp = await producer();
  if (resp.status === 200) {
    const h = new Headers(resp.headers);
    if (!h.has("Cache-Control")) {
      h.set("Cache-Control", `public, max-age=${ttlSec}`);
    }
    const cacheable = new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: h,
    });
    const putPromise = edgeCache.put(cacheKey, cacheable.clone());
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
    const outH = new Headers(cacheable.headers);
    outH.set("X-OHFD-Cache", "MISS");
    return new Response(cacheable.body, {
      status: cacheable.status,
      statusText: cacheable.statusText,
      headers: outH,
    });
  }
  return resp;
}

const DL_FALLBACK_TAG = "v0.7.0-beta.4";
const DL_FALLBACK_VER = DL_FALLBACK_TAG.replace(/^v/, "");
const DL_ARCH_MAP = {
  "/dl/ohfd-decode-linux-arm64.tar.gz": {
    platformKey: "linux_arm64",
    suffix: "-linux-arm64.tar.gz",
    fallbackUrl: `https://github.com/NT7S/open-hf-2800/releases/download/${DL_FALLBACK_TAG}/open-hf-2800-${DL_FALLBACK_VER}-linux-arm64.tar.gz`,
  },
  "/dl/ohfd-decode-linux-x86_64.tar.gz": {
    platformKey: "linux_x86_64",
    suffix: "-linux-x86_64.tar.gz",
    fallbackUrl: `https://github.com/NT7S/open-hf-2800/releases/download/${DL_FALLBACK_TAG}/open-hf-2800-${DL_FALLBACK_VER}-linux-x86_64.tar.gz`,
  },
};

function isValidReleaseDownloadUrl(url, suffix) {
  return (
    typeof url === "string" &&
    url.startsWith("https://github.com/NT7S/open-hf-2800/releases/download/") &&
    url.endsWith(suffix)
  );
}

async function fetchWithTimeout(fetcher, url, opts = {}, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveLatestTarballUrl(spec, env) {
  const fetcher = env.FETCH_FN || fetch;
  const releaseApiUrl = env.LATEST_RELEASE_URL || "https://ohf2800.org/api/latest-release";
  try {
    const res = await fetchWithTimeout(
      fetcher,
      releaseApiUrl,
      { headers: { "User-Agent": "ohfd.org-worker/1.0 (+https://ohfd.org)", Accept: "application/json" } },
      3500
    );
    if (res.ok) {
      const data = await res.json();
      const entries = data?.platforms?.[spec.platformKey];
      if (Array.isArray(entries)) {
        const hit = entries.find((e) => e?.asset?.name?.endsWith(spec.suffix));
        if (isValidReleaseDownloadUrl(hit?.asset?.url, spec.suffix)) {
          return { url: hit.asset.url, source: data.source || "ohf2800" };
        }
      }
    }
  } catch {
    // Fall through to GitHub public Atom feed
  }

  const repo = env.GITHUB_REPO || "NT7S/open-hf-2800";
  try {
    const webHeaders = {
      "User-Agent": "ohfd.org-worker/1.0 (+https://ohfd.org)",
      Accept: "application/atom+xml, text/html",
    };
    const atomRes = await fetchWithTimeout(fetcher, `https://github.com/${repo}/releases.atom`, { headers: webHeaders }, 3500);
    if (atomRes.ok) {
      const xml = await atomRes.text();
      const tagMatches = [...xml.matchAll(/\/releases\/tag\/([^"'<\s]+)/g)]
        .map((m) => {
          try {
            return decodeURIComponent(m[1]);
          } catch {
            return m[1];
          }
        })
        .filter((t) => t && !t.startsWith("preview-"));
      for (const tag of [...new Set(tagMatches)].slice(0, 3)) {
        const expRes = await fetchWithTimeout(
          fetcher,
          `https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`,
          { headers: webHeaders },
          3500
        );
        if (!expRes.ok) continue;
        const html = await expRes.text();
        const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`href="(/${escapedRepo}/releases/download/[^"]+)"`, "g");
        for (const m of html.matchAll(re)) {
          const fullUrl = `https://github.com${m[1]}`;
          if (isValidReleaseDownloadUrl(fullUrl, spec.suffix)) {
            return { url: fullUrl, source: "github-atom" };
          }
        }
      }
    }
  } catch {
    // Fall through to static fallback
  }

  return { url: spec.fallbackUrl, source: "fallback" };
}

async function handleDownloadRedirect(pathname, env, ctx) {
  const spec = DL_ARCH_MAP[pathname];
  if (!spec) {
    return jsonResponse({ ok: false, error: "Not found" }, 404);
  }
  const edgeCache = typeof caches !== "undefined" && caches?.default ? caches.default : null;
  const cacheKey = new Request(`https://ohfd.org/__dl_cache/v1${pathname}`);
  if (edgeCache) {
    const hit = await edgeCache.match(cacheKey);
    if (hit) return hit;
  }

  const resolved = await resolveLatestTarballUrl(spec, env);
  const ttl = resolved.source === "fallback" ? 60 : 600;
  const resp = new Response(null, {
    status: 302,
    headers: {
      Location: resolved.url,
      "Cache-Control": `public, max-age=${ttl}`,
      "X-Content-Type-Options": "nosniff",
      "X-OHFD-Release-Source": resolved.source,
    },
  });

  if (edgeCache) {
    const putPromise = edgeCache.put(cacheKey, resp.clone());
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }
  return resp;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const primaryHost = env.PRIMARY_HOST || "ohfd.org";

    // Canonicalize www.ohfd.org -> ohfd.org
    if (url.hostname === `www.${primaryHost}`) {
      url.hostname = primaryHost;
      return Response.redirect(url.toString(), 301);
    }

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const nowSec = Math.floor(Date.now() / 1000);

    try {
      if (url.pathname === "/api/v1/health" && request.method === "GET") {
        return jsonResponse({
          ok: true,
          service: primaryHost,
          ts_utc: new Date(nowSec * 1000).toISOString(),
        });
      }

      if (url.pathname === "/api/v1/bands" && request.method === "GET") {
        return jsonResponse(
          { ok: true, bands: OHFD_BANDS },
          200,
          { "Cache-Control": "public, max-age=3600" }
        );
      }

      if (url.pathname === "/api/v1/skimmers" && request.method === "GET") {
        return await withEdgeCache(request, ctx, 30, () => handleGetSkimmers(url, env, nowSec));
      }

      if (url.pathname === "/api/v1/heartbeat" && request.method === "POST") {
        return await handlePostHeartbeat(request, env, nowSec);
      }

      if (url.pathname === "/api/v1/spots" && request.method === "GET") {
        return await withEdgeCache(request, ctx, 30, () => handleGetSpots(url, env, nowSec));
      }

      if (url.pathname === "/api/v1/spots.csv" && request.method === "GET") {
        return await withEdgeCache(request, ctx, 30, () => handleGetSpotsCsv(url, env, nowSec));
      }

      const stationLatestMatch = url.pathname.match(/^\/api\/v1\/station\/([^/]+)\/latest\/?$/);
      if (stationLatestMatch && request.method === "GET") {
        return await withEdgeCache(request, ctx, 30, () =>
          handleGetStationLatest(stationLatestMatch[1], url, env, nowSec)
        );
      }

      if (url.pathname === "/api/v1/spot" && request.method === "POST") {
        return await handlePostSpot(request, env, ctx, nowSec);
      }

      if (url.pathname === "/api/v1/ack/claim" && request.method === "POST") {
        return await handlePostAckClaim(request, env, nowSec);
      }

      if (url.pathname === "/api/v1/ack/complete" && request.method === "POST") {
        return await handlePostAckComplete(request, env, nowSec);
      }

      if (url.pathname === "/api/v1/bridge/stats" && request.method === "GET") {
        // Normalize cache key to strip query-string cache-busting attempts
        const canonicalReq = new Request(`${url.origin}${url.pathname}`, { method: "GET" });
        return await withEdgeCache(canonicalReq, ctx, 15, () => handleGetBridgeStats(env, nowSec));
      }

      if (url.pathname === "/api/v1/space-weather" && request.method === "GET") {
        const rawLimit = Number(url.searchParams.get("limit"));
        const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(168, Math.floor(rawLimit)) : 24;
        const canonicalReq = new Request(`${url.origin}${url.pathname}?limit=${limit}`, { method: "GET" });
        return await withEdgeCache(canonicalReq, ctx, 60, async () => {
          const payload = await querySpaceWeather({ env, nowSec, limit });
          return jsonResponse(payload, 200, { "Cache-Control": "public, max-age=60" });
        });
      }

      const badgeMatch = url.pathname.match(/^\/(?:api\/v1\/)?badge\/([^/]+)\.svg$/);
      if (badgeMatch && request.method === "GET") {
        return await withEdgeCache(request, ctx, 60, () => handleGetStationBadge(badgeMatch[1], env, nowSec));
      }

      const feedMatch = url.pathname.match(/^\/(?:api\/v1\/)?feed\/([^/]+)\.xml$/);
      if (feedMatch && request.method === "GET") {
        return await withEdgeCache(request, ctx, 60, () =>
          handleGetStationFeed(feedMatch[1], env, primaryHost, nowSec)
        );
      }

      if (url.pathname.startsWith("/dl/")) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
        }
        return await handleDownloadRedirect(url.pathname, env, ctx);
      }

      if (url.pathname.startsWith("/api/")) {
        return jsonResponse({ ok: false, error: "Not found" }, 404);
      }

      // Redirect /tx -> /tx/ so relative wasm/js paths resolve cleanly
      if (url.pathname === "/tx") {
        url.pathname = "/tx/";
        return Response.redirect(url.toString(), 301);
      }

      // Serve SPA views (/spots, /start, /s/:call, /station/:call) from root index.html while preserving clean URLs
      let assetReq = request;
      if (
        url.pathname === "/spots" ||
        url.pathname === "/spots/" ||
        url.pathname === "/start" ||
        url.pathname === "/start/" ||
        url.pathname === "/s" ||
        url.pathname === "/s/" ||
        url.pathname.startsWith("/s/") ||
        url.pathname === "/station" ||
        url.pathname === "/station/" ||
        url.pathname.startsWith("/station/")
      ) {
        const indexUrl = new URL("/", url.origin);
        assetReq = new Request(indexUrl.toString(), { method: request.method, headers: request.headers });
      }

      if (env.ASSETS) {
        const assetResp = await env.ASSETS.fetch(assetReq);
        return withSecurityHeaders(assetResp, url.pathname);
      }

      return jsonResponse({ ok: false, error: "Static assets binding unavailable" }, 500);
    } catch (err) {
      logEvent("error", "unhandled_exception", {
        path: url.pathname,
        method: request.method,
        message: err instanceof Error ? err.message : String(err),
      });
      return jsonResponse({ ok: false, error: "Internal server error" }, 500);
    }
  },

  // Cron Triggers:
  //   - every 15 min ("*/15 * * * *"):
  //       1. Fetch & store NOAA SWPC geophysical snapshot (SFI, Kp/A, Bz/Bt/speed, GOES X-ray & protons).
  //       2. Snapshot online OHFD skimmers & active bands (`skimmer_presence_log` for ML negative examples).
  //       3. Top-of-hour (UTC minute < 15): poll KC2G/GIRO worldwide ionosondes (`ionosonde_log`) and
  //          catch up any completed UTC days not yet archived to `ohfd-archive` R2.
  //   - daily ("0 4 * * *", or null in unit tests):
  //       1. Permanently archive all completed UTC days to `ohfd-archive` R2 (verified via R2 head).
  //       2. Safely prune hot D1 tables ONLY for UTC days confirmed archived in R2.
  async scheduled(controller, env) {
    const nowSec = Number.isFinite(Number(env?.__nowSec))
      ? Math.floor(Number(env.__nowSec))
      : Math.floor(Date.now() / 1000);
    const cron = typeof controller?.cron === "string" ? controller.cron.trim() : "";
    const fetchImpl = env.__fetchImpl || globalThis.fetch;

    if (cron === "*/15 * * * *") {
      await fetchAndStoreSpaceWeather({
        env,
        nowSec,
        fetchImpl,
        logEvent,
      });
      await snapshotSkimmerPresence({
        env,
        nowSec,
        onlineWindowSec: ONLINE_WINDOW_SEC,
        parseBandTsMap,
        sortBandsCanonical,
        safeJsonArray,
        logEvent,
      });
      const isTopOfHour = Boolean(env.__forceHourly) || new Date(nowSec * 1000).getUTCMinutes() < 15;
      if (isTopOfHour) {
        await fetchAndStoreIonosonde({
          env,
          nowSec,
          fetchImpl,
          logEvent,
        });
        await archiveCompletedDays({
          env,
          nowSec,
          maxDaysPerDataset: 14,
          logEvent,
        });
      }
      return;
    }

    const retentionDays = Math.max(1, Number(env.SPOT_RETENTION_DAYS || 90));
    const spotCutoff = nowSec - retentionDays * 86400;
    const skimmerCutoff = nowSec - 30 * 86400;
    const rlCutoff = nowSec - 3600;

    // 1. Archive all completed UTC days to permanent R2 storage BEFORE any D1 prune.
    const archRes = await archiveCompletedDays({
      env,
      nowSec,
      maxDaysPerDataset: 30,
      logEvent,
    });

    // 2. Prune hot D1 tables safely (refuses to delete any unarchived day when env.ARCHIVE is bound).
    const retainedDeleted = await pruneRetainedTablesSafely({
      env,
      nowSec,
      spotRetentionDays: retentionDays,
      logEvent,
    });

    // 3. Prune operational / transient tables.
    const r2 = await env.DB.prepare("DELETE FROM skimmers WHERE last_seen_ts < ?").bind(skimmerCutoff).run();
    const r3 = await env.DB.prepare("DELETE FROM rate_limits WHERE window_ts < ?").bind(rlCutoff).run();
    const r4 = await env.DB.prepare("DELETE FROM spot_bridge_log WHERE ts < ?").bind(spotCutoff).run();
    const r5 = await env.DB
      .prepare("DELETE FROM spot_bridge_claims WHERE last_ts < ?")
      .bind(nowSec - 7 * 86400)
      .run();
    const r6 = await env.DB
      .prepare("DELETE FROM pota_park_cache WHERE fetched_ts < ?")
      .bind(nowSec - 7 * 86400)
      .run();
    let ackDeleted = 0;
    try {
      const r7 = await env.DB
        .prepare("DELETE FROM spot_ack_queue WHERE created_ts < ?")
        .bind(nowSec - 7 * 86400)
        .run();
      ackDeleted = r7.meta?.changes ?? 0;
    } catch (err) {
      if (!isMissingAckTableError(err)) throw err;
    }

    logEvent("info", "cron_prune_complete", {
      archived_files: archRes.archived || 0,
      spots_deleted: retainedDeleted.spots || 0,
      space_weather_deleted: retainedDeleted.space_weather || 0,
      skimmer_presence_deleted: retainedDeleted.skimmer_presence || 0,
      ionosonde_deleted: retainedDeleted.ionosonde || 0,
      skimmers_deleted: r2.meta?.changes ?? 0,
      rate_limits_deleted: r3.meta?.changes ?? 0,
      bridge_log_deleted: r4.meta?.changes ?? 0,
      bridge_claims_deleted: r5.meta?.changes ?? 0,
      park_cache_deleted: r6.meta?.changes ?? 0,
      ack_queue_deleted: ackDeleted,
    });
  },
};
