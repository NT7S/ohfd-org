import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { VALID_BAND_SET, classifyRegion, computeKmPerMw, distanceKm, gridToLatLon, normalizeGrid } from "../src/geo.js";
import { validateCallsign, validateWebUrl } from "../src/validate.js";
import { buildTerminatorLatLngs, buildTerminatorPaths, computeSolarPosition } from "../public/terminator.js";
import {
  aggregateSpotMapData,
  bandColor,
  buildGeodesicSegments,
  computeFitViewBox,
  snrColor,
} from "../public/geodesic.js";
import {
  decodeAlarmFlags,
  decodeCapsFlags,
  flattenSpot,
  parseStationSelector,
} from "../src/telemetry.js";
import {
  buildPotaPayload,
  extractExplicitPotaRef,
  formatFreqKhz,
  getPotaConfig,
  isSafeSinkUrl,
  mapOhfdModeToPota,
  normalizeActivatorCall,
  processPotaSpot,
} from "../src/bridges/pota.js";
import {
  ACK_REASON_SPOT_OK,
  ACK_REASON_SPOT_REJECTED,
  enqueueSpotAck,
  normalizeAckTargetCall,
} from "../src/bridges/ack_queue.js";
import worker, { normalizeClientIp } from "../src/index.js";
import {
  dbToLinearGain,
  generateCalibrationTone,
  loadOhfdWasm,
  modulateOhfdAudio,
} from "../public/tx/ohfd-audio.js";
import {
  StreamingResampler48k,
  classifyAckForStation,
  loadOhfdDecoderWasm,
  makeDecodeDeduper,
  measureAudioLevel,
  normalizeTargetMatchCall,
} from "../public/tx/ohfd-rx.js";

/**
 * Minimal Cloudflare D1-compatible adapter backed by in-memory SQLite (node:sqlite).
 */
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  const migrationSql = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
  db.exec(migrationSql);
  const migration2Sql = readFileSync(new URL("../migrations/0002_skimmer_band_ts.sql", import.meta.url), "utf8");
  db.exec(migration2Sql);
  const migration3Sql = readFileSync(new URL("../migrations/0003_spot_bridges.sql", import.meta.url), "utf8");
  db.exec(migration3Sql);
  const migration4Sql = readFileSync(new URL("../migrations/0004_skimmer_dual_stack.sql", import.meta.url), "utf8");
  db.exec(migration4Sql);
  const migration5Sql = readFileSync(new URL("../migrations/0005_spot_ack_queue.sql", import.meta.url), "utf8");
  db.exec(migration5Sql);
  const migration6Sql = readFileSync(new URL("../migrations/0006_skimmer_dual_stack_asn.sql", import.meta.url), "utf8");
  db.exec(migration6Sql);
  const migration7Sql = readFileSync(new URL("../migrations/0007_space_weather_log.sql", import.meta.url), "utf8");
  db.exec(migration7Sql);
  const migration8Sql = readFileSync(new URL("../migrations/0008_geophysical_and_archive.sql", import.meta.url), "utf8");
  db.exec(migration8Sql);

  function wrapStmt(sql, params = []) {
    return {
      bind(...args) {
        return wrapStmt(sql, args);
      },
      async first() {
        const stmt = db.prepare(sql);
        return stmt.get(...params) ?? null;
      },
      async all() {
        const stmt = db.prepare(sql);
        return { results: stmt.all(...params) };
      },
      async run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...params);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return wrapStmt(sql);
    },
  };
}

function createEnv(db) {
  return {
    DB: db,
    PRIMARY_HOST: "ohfd.org",
    SPOT_RETENTION_DAYS: "30",
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        return new Response(`<html><body>ASSET:${u.pathname}</body></html>`, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    },
  };
}

test("geo: Maidenhead grid math, Oregon-to-Czechia distance, and km/mW", () => {
  assert.equal(normalizeGrid("cn85KC"), "CN85kc");
  assert.equal(normalizeGrid("JO70"), "JO70");
  assert.equal(normalizeGrid("ZZ99"), null);
  assert.equal(normalizeGrid("CN8"), null);

  const orPos = gridToLatLon("CN85kc");
  const czPos = gridToLatLon("JO70");
  assert.ok(orPos.lat > 45 && orPos.lat < 45.2);
  assert.ok(orPos.lon < -123 && orPos.lon > -123.3);
  assert.equal(classifyRegion(orPos.lat, orPos.lon), "NA");
  assert.equal(classifyRegion(czPos.lat, czPos.lon), "EU");

  const km = distanceKm(orPos.lat, orPos.lon, czPos.lat, czPos.lon);
  assert.ok(km > 8400 && km < 8900, `Unexpected Oregon->Czechia distance: ${km}`);

  // -10 dBm = 0.1 mW => km/mW = km * 10
  assert.equal(computeKmPerMw(8500, -10), 85000);
  assert.equal(computeKmPerMw(8500, 10), 850);
});

test("API: health, bands, canonical redirects, and CSP headers", async () => {
  const env = createEnv(createMockD1());

  const wwwRes = await worker.fetch(new Request("https://www.ohfd.org/spots"), env);
  assert.equal(wwwRes.status, 301);
  assert.equal(wwwRes.headers.get("Location"), "https://ohfd.org/spots");

  const txRedir = await worker.fetch(new Request("https://ohfd.org/tx"), env);
  assert.equal(txRedir.status, 301);
  assert.equal(txRedir.headers.get("Location"), "https://ohfd.org/tx/");

  const txPage = await worker.fetch(new Request("https://ohfd.org/tx/"), env);
  assert.equal(txPage.status, 200);
  assert.match(txPage.headers.get("Content-Security-Policy"), /wasm-unsafe-eval/);

  const spotsPage = await worker.fetch(new Request("https://ohfd.org/spots"), env);
  assert.equal(spotsPage.status, 200);
  assert.equal(await spotsPage.text(), "<html><body>ASSET:/</body></html>");
  assert.doesNotMatch(spotsPage.headers.get("Content-Security-Policy"), /wasm-unsafe-eval/);
  assert.match(spotsPage.headers.get("Content-Security-Policy"), /https:\/\/cdn\.jsdelivr\.net/);
  assert.match(spotsPage.headers.get("Content-Security-Policy"), /https:\/\/server\.arcgisonline\.com/);

  const health = await (await worker.fetch(new Request("https://ohfd.org/api/v1/health"), env)).json();
  assert.equal(health.ok, true);
  assert.equal(health.service, "ohfd.org");

  const bands = await (await worker.fetch(new Request("https://ohfd.org/api/v1/bands"), env)).json();
  assert.equal(bands.ok, true);
  assert.ok(bands.bands.some((b) => b.band === "20m" && b.dial_hz === 14085000));

  // Even when env.ASSETS returns no Content-Type, Worker infers canonical MIME + CSP
  const bareEnv = {
    ...env,
    ASSETS: {
      async fetch() {
        return new Response(new Uint8Array([98, 111, 100, 121]), { status: 200 });
      },
    },
  };
  const rootBare = await worker.fetch(new Request("https://ohfd.org/"), bareEnv);
  assert.equal(rootBare.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.match(rootBare.headers.get("Content-Security-Policy"), /default-src 'self'/);
  const cssBare = await worker.fetch(new Request("https://ohfd.org/styles.css"), bareEnv);
  assert.equal(cssBare.headers.get("Content-Type"), "text/css; charset=utf-8");
  const jsBare = await worker.fetch(new Request("https://ohfd.org/app.js"), bareEnv);
  assert.equal(jsBare.headers.get("Content-Type"), "application/javascript; charset=utf-8");
  const wasmBare = await worker.fetch(new Request("https://ohfd.org/tx/ohfd_encode.wasm"), bareEnv);
  assert.equal(wasmBare.headers.get("Content-Type"), "application/wasm");
});

test("API: skimmers directory static seeding, heartbeat upsert, token auth & validation", async () => {
  const db = createMockD1();
  const env = createEnv(db);

  // Initial GET returns static entries (NT7S & OK1HRA) as listed
  const res0 = await worker.fetch(new Request("https://ohfd.org/api/v1/skimmers"), env);
  const body0 = await res0.json();
  assert.equal(body0.ok, true);
  assert.ok(body0.summary.listed >= 2);
  assert.ok(body0.skimmers.some((s) => s.callsign === "OK1HRA" && s.status === "listed"));

  // Reject placeholder N0CALL
  const badCall = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
      body: JSON.stringify({ callsign: "N0CALL", grid: "CN85kc", bands: ["20m"] }),
    }),
    env
  );
  assert.equal(badCall.status, 400);

  // Reject non-https web_url (XSS/javascript: protection)
  const badUrl = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
      body: JSON.stringify({
        callsign: "K7TEST",
        grid: "CN85kc",
        bands: ["20m"],
        web_url: "javascript:alert(1)",
      }),
    }),
    env
  );
  assert.equal(badUrl.status, 400);

  // Reject oversized body > 2048 B
  const huge = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
      body: JSON.stringify({ callsign: "K7TEST", grid: "CN85kc", bands: ["20m"], antenna: "A".repeat(2500) }),
    }),
    env
  );
  assert.equal(huge.status, 413);

  // Valid heartbeat with optional station token supersedes static NT7S entry
  const goodHb = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.2" },
      body: JSON.stringify({
        callsign: "NT7S",
        grid: "CN85kc",
        dials_hz: [14085000, 10145000],
        software: "ohfd-decode 0.6.1",
        rig: "KiwiSDR",
        antenna: "EFHW",
        web_url: "https://nt7s.com",
        spots_24h: 7,
        token: "my-secret-station-token",
      }),
    }),
    env
  );
  assert.equal(goodHb.status, 200);
  const hbJson = await goodHb.json();
  assert.equal(hbJson.ok, true);
  assert.equal(hbJson.claimed, true);
  assert.deepEqual(hbJson.bands, ["30m", "20m"]);

  // Updating claimed station without token or with wrong token returns 403
  const noTok = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.3" },
      body: JSON.stringify({ callsign: "NT7S", grid: "CN85kc", bands: ["20m"] }),
    }),
    env
  );
  assert.equal(noTok.status, 403);

  // Rapid repeat with right token is softly throttled
  const repeat = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.2" },
      body: JSON.stringify({
        callsign: "NT7S",
        grid: "CN85kc",
        bands: ["20m"],
        token: "my-secret-station-token",
      }),
    }),
    env
  );
  const repeatJson = await repeat.json();
  assert.equal(repeat.status, 200);
  assert.equal(repeatJson.throttled, true);

  // GET /api/v1/skimmers now lists NT7S as online (live) and OK1HRA as listed
  const res1 = await (await worker.fetch(new Request("https://ohfd.org/api/v1/skimmers?band=20m"), env)).json();
  assert.equal(res1.summary.online, 1);
  assert.equal(res1.skimmers[0].callsign, "NT7S");
  assert.equal(res1.skimmers[0].status, "online");
  assert.equal(res1.skimmers[0].source, "live");
});

test("API: spots ingestion, dedupe, Sub-Milliwatt leaderboard & cron pruning", async () => {
  const db = createMockD1();
  const env = createEnv(db);

  const payload = {
    tx_call: "NT7S",
    tx_ssid: 2,
    tx_grid: "CN85kc",
    tx_pwr_dbm: -10,
    tier: "OHFD30",
    schema_id: 2,
    telemetry: { voltage_v: 4.8, temp_c: 19, pressure_hpa: 1016, humidity_pct: 52 },
    rx_call: "OK1HRA",
    rx_grid: "JO70",
    freq_hz: 14087600,
    snr_db: -18.4,
  };

  const s1 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.9" },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(s1.status, 201);
  const j1 = await s1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.deduped, false);
  assert.equal(j1.band, "20m");
  assert.ok(j1.distance_km > 8400);
  assert.ok(j1.km_per_mw > 84000);

  // Duplicate within 25s bucket is deduped cleanly
  const s2 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.9" },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(s2.status, 200);
  assert.equal((await s2.json()).deduped, true);

  // GET /api/v1/spots shows spot + resolved coordinates + Sub-Milliwatt Club leaderboard
  const listRes = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?submw=1&call=NT7S&since_sec=3600"), env)).json();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.spots.length, 1);
  assert.equal(listRes.spots[0].telemetry.voltage_v, 4.8);
  assert.ok(listRes.spots[0].tx_lat > 45 && listRes.spots[0].tx_lon < -123);
  assert.ok(listRes.spots[0].rx_lat > 50 && listRes.spots[0].rx_lon > 14);
  assert.equal(listRes.submw_leaderboard.length, 1);
  assert.equal(listRes.submw_leaderboard[0].tx_call, "NT7S");

  // Callsign filter also matches rx_call and rejects invalid query params
  const rxMatch = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?call=OK1HRA"), env)).json();
  assert.equal(rxMatch.spots.length, 1);
  const noMatch = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?call=W1AW"), env)).json();
  assert.equal(noMatch.spots.length, 0);
  const badCall = await worker.fetch(new Request("https://ohfd.org/api/v1/spots?call=BAD%20CALL!"), env);
  assert.equal(badCall.status, 400);
  const badSince = await worker.fetch(new Request("https://ohfd.org/api/v1/spots?since_sec=10"), env);
  assert.equal(badSince.status, 400);

  // Insert an expired 40-day-old spot and verify scheduled() cron prunes only the old one
  const oldTs = Math.floor(Date.now() / 1000) - 40 * 86400;
  db.raw
    .prepare(
      "INSERT INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, rx_call, rx_grid, band, freq_hz, snr_db) " +
        "VALUES ('old-key', ?, 'K7OLD', 0, 'CN85', 10, 'OHFD30', 0, 'OK1HRA', 'JO70', '20m', 14087600, -12.0)"
    )
    .run(oldTs);

  await worker.scheduled({}, env);

  const after = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots"), env)).json();
  assert.equal(after.spots.length, 1);
  assert.equal(after.spots[0].tx_call, "NT7S");
});

test("Telemetry Hub: station latest API, CSV export, SVG badge, Atom feed, SPA routes & bitmasks", async () => {
  // Bitmask decoders match ohf-proto::beacon_caps and ohf-phy::deep_snr Schema 2 alarms
  assert.deepEqual(decodeCapsFlags(0x41), ["QRP", "WIDE"]);
  assert.deepEqual(decodeCapsFlags(0xFF), ["QRP", "POTA", "SOTA", "IGATE", "BBS", "WINLINK", "WIDE", "SPOTTER"]);
  assert.deepEqual(decodeAlarmFlags(0x03), ["MAINS_OK", "SOLAR_CHG"]);
  assert.deepEqual(parseStationSelector("nt7s-2"), { baseCall: "NT7S", ssid: 2, full: "NT7S-2" });
  assert.deepEqual(parseStationSelector("NT7S"), { baseCall: "NT7S", ssid: null, full: "NT7S" });
  assert.equal(parseStationSelector("BAD CALL!"), null);

  const db = createMockD1();
  const env = createEnv(db);

  // Ingest a Schema 2 Weather spot (NT7S-2) and a Schema 0 Beacon+Tag+Caps spot (NT7S)
  const wxSpot = {
    tx_call: "NT7S",
    tx_ssid: 2,
    tx_grid: "CN85kb",
    tx_pwr_dbm: 10,
    tier: "OHFD60",
    schema_id: 2,
    telemetry: {
      voltage_v: 4.9,
      temp_c: 15,
      pressure_hpa: 1018,
      humidity_pct: 58,
      wind_kt: 4,
      alarm_flags: 0x03,
    },
    rx_call: "AA7US",
    rx_grid: "DM41um",
    freq_hz: 14087600,
    snr_db: -23.5,
  };
  const tagSpot = {
    tx_call: "NT7S",
    tx_ssid: 0,
    tx_grid: "CN85kb",
    tx_pwr_dbm: 27,
    tier: "OHFD120",
    schema_id: 0,
    telemetry: { tag: "WOO!", caps: 0x41 },
    rx_call: "AA7US",
    rx_grid: "DM41um",
    freq_hz: 14087600,
    snr_db: -26.0,
  };

  const r1 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
      body: JSON.stringify(wxSpot),
    }),
    env
  );
  assert.equal(r1.status, 201);

  const r2 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
      body: JSON.stringify(tagSpot),
    }),
    env
  );
  assert.equal(r2.status, 201);

  // GET /api/v1/station/NT7S-2/latest returns flat weather telemetry + stats
  const latestRes = await worker.fetch(new Request("https://ohfd.org/api/v1/station/NT7S-2/latest"), env);
  assert.equal(latestRes.status, 200);
  const latestJson = await latestRes.json();
  assert.equal(latestJson.ok, true);
  assert.equal(latestJson.found, true);
  assert.equal(latestJson.station, "NT7S-2");
  assert.equal(latestJson.base_call, "NT7S");
  assert.equal(latestJson.ssid, 2);
  assert.equal(latestJson.latest.temp_c, 15);
  assert.equal(latestJson.latest.temp_f, 59);
  assert.equal(latestJson.latest.pressure_hpa, 1018);
  assert.equal(latestJson.latest.humidity_pct, 58);
  assert.equal(latestJson.latest.voltage_v, 4.9);
  assert.deepEqual(latestJson.latest.alarms, ["MAINS_OK", "SOLAR_CHG"]);
  assert.equal(latestJson.stats.spots_24h, 1);
  assert.equal(latestJson.stats.skimmers_30d, 1);
  assert.deepEqual(latestJson.stats.ssids_seen, [0, 2]);

  // Base callsign rollup reports ssid: null and lists all active SSIDs
  const baseRes = await (await worker.fetch(new Request("https://ohfd.org/api/v1/station/NT7S/latest"), env)).json();
  assert.equal(baseRes.base_call, "NT7S");
  assert.equal(baseRes.ssid, null);
  assert.deepEqual(baseRes.stats.ssids_seen, [0, 2]);

  // Unknown station returns 200 { found: false } (Home Assistant friendly)
  const missingRes = await (await worker.fetch(new Request("https://ohfd.org/api/v1/station/W1AW/latest"), env)).json();
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.found, false);
  assert.equal(missingRes.latest, null);

  // Filtered spots with tx_call & schema
  const wxOnly = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?tx_call=NT7S&schema=2"), env)).json();
  assert.equal(wxOnly.spots.length, 1);
  assert.equal(wxOnly.spots[0].tx_ssid, 2);

  // SSID-qualified ?call=NT7S-2 filter (used by Telemetry Hub "Propagation Map" button)
  const callSsid = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?call=NT7S-2"), env)).json();
  assert.equal(callSsid.spots.length, 1);
  assert.equal(callSsid.spots[0].tx_call, "NT7S");
  assert.equal(callSsid.spots[0].tx_ssid, 2);
  assert.equal(callSsid.map_spots.length, 1);

  // CSV export returns flattened telemetry columns + CORS
  const csvRes = await worker.fetch(new Request("https://ohfd.org/api/v1/spots.csv?tx_call=NT7S-2"), env);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("Content-Type"), /^text\/csv/);
  assert.equal(csvRes.headers.get("Access-Control-Allow-Origin"), "*");
  const csvText = await csvRes.text();
  const csvLines = csvText.trim().split("\n");
  assert.equal(csvLines.length, 2);
  assert.match(csvLines[0], /^ts_utc,ts,tx_call,.*temp_c,temp_f,pressure_hpa/);
  assert.match(csvLines[1], /,NT7S,2,CN85kb,10,OHFD60,20m,.*,15,59,1018,58,4\.9,4,/);

  // Dynamic SVG badge for weather station and quiet station
  const badgeRes = await worker.fetch(new Request("https://ohfd.org/badge/NT7S-2.svg"), env);
  assert.equal(badgeRes.status, 200);
  assert.match(badgeRes.headers.get("Content-Type"), /^image\/svg\+xml/);
  const badgeSvg = await badgeRes.text();
  assert.match(badgeSvg, /^<svg /);
  assert.match(badgeSvg, /OHFD · NT7S-2/);
  assert.match(badgeSvg, /15°C · 1018 hPa · 58% · 4\.9V/);
  assert.match(badgeSvg, /-23\.5 dB via AA7US/);

  const emptyBadge = await (await worker.fetch(new Request("https://ohfd.org/badge/W1AW.svg"), env)).text();
  assert.match(emptyBadge, /no spots \(30d\)/);

  // Atom 1.0 RSS feed
  const feedRes = await worker.fetch(new Request("https://ohfd.org/feed/NT7S.xml"), env);
  assert.equal(feedRes.status, 200);
  assert.match(feedRes.headers.get("Content-Type"), /^application\/atom\+xml/);
  const feedXml = await feedRes.text();
  assert.match(feedXml, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
  assert.match(feedXml, /OHFD Telemetry — NT7S/);
  assert.match(feedXml, /&quot;WOO!&quot;/);

  // SPA routes (/s, /s/NT7S, /station/NT7S-2) serve root index.html
  for (const p of ["/s", "/s/NT7S", "/station/NT7S-2"]) {
    const r = await worker.fetch(new Request(`https://ohfd.org${p}`), env);
    assert.equal(r.status, 200, `Expected 200 for ${p}`);
    assert.equal(await r.text(), "<html><body>ASSET:/</body></html>");
    assert.match(r.headers.get("Content-Security-Policy"), /default-src 'self'/);
  }

  // flattenSpot exposes caps_list for Schema 0
  const s0List = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?tx_call=NT7S-0&schema=0"), env)).json();
  assert.equal(s0List.spots.length, 1);
  const flat0 = flattenSpot(s0List.spots[0]);
  assert.deepEqual(flat0.caps_list, ["QRP", "WIDE"]);
  assert.equal(flat0.tag, "WOO!");
});

test("terminator: solar subsolar point and SVG night/greyline paths across seasons", () => {
  // Dec solstice 12:00 UTC: subsolar near Tropic of Capricorn & Greenwich meridian, North Pole in night
  const winter = buildTerminatorPaths(new Date("2026-12-21T12:00:00Z"));
  assert.ok(winter.subsolarLat < -23.0 && winter.subsolarLat > -23.6, `winter lat=${winter.subsolarLat}`);
  assert.ok(Math.abs(winter.subsolarLon) < 2.0, `winter lon=${winter.subsolarLon}`);
  assert.match(winter.nightPath, / -40 Z$/);
  assert.doesNotMatch(winter.nightPath, /NaN|Infinity/);
  assert.doesNotMatch(winter.linePath, /NaN|Infinity/);

  // Jun solstice 12:00 UTC: subsolar near Tropic of Cancer, South Pole in night
  const summer = buildTerminatorPaths(new Date("2026-06-21T12:00:00Z"));
  assert.ok(summer.subsolarLat > 23.0 && summer.subsolarLat < 23.6, `summer lat=${summer.subsolarLat}`);
  assert.ok(Math.abs(summer.subsolarLon) < 2.0, `summer lon=${summer.subsolarLon}`);
  assert.match(summer.nightPath, / 540 Z$/);

  // Vernal equinox 18:00 UTC: subsolar near equator & 90W (Americas noon)
  const eq = computeSolarPosition(new Date("2026-03-20T18:00:00Z"));
  assert.ok(Math.abs(eq.lat) < 0.6, `equinox lat=${eq.lat}`);
  assert.ok(eq.lon > -93 && eq.lon < -87, `equinox lon=${eq.lon}`);
  const eqPaths = buildTerminatorPaths(new Date("2026-03-20T18:00:00Z"));
  assert.doesNotMatch(eqPaths.nightPath, /NaN|Infinity/);
  assert.doesNotMatch(eqPaths.linePath, /NaN|Infinity/);

  // Leaflet Web Mercator terminator spans [-540, +540] and stays clamped to [-85, 85]
  const wLl = buildTerminatorLatLngs(new Date("2026-12-21T12:00:00Z"), 5);
  assert.equal(wLl.line[0][1], -540);
  assert.equal(wLl.line[wLl.line.length - 1][1], 540);
  assert.equal(wLl.nightPolygon[wLl.nightPolygon.length - 1][0], 85);
  assert.ok(wLl.line.every(([lat]) => Number.isFinite(lat) && lat >= -85 && lat <= 85));

  const sLl = buildTerminatorLatLngs(new Date("2026-06-21T12:00:00Z"), 5);
  assert.equal(sLl.nightPolygon[sLl.nightPolygon.length - 1][0], -85);
});

test("geodesic: great-circle curvature, antimeridian split, spot aggregation & fit zoom", () => {
  // Oregon -> Czechia curves north past 70 deg N over Greenland without splitting
  const orToCz = buildGeodesicSegments(45.1, -123.12, 50.44, 15.38, 40);
  assert.equal(orToCz.segments.length, 1);
  assert.ok(orToCz.midpoint.lat > 70, `expected polar curvature >70N, got ${orToCz.midpoint.lat}`);

  // Oregon (-123) -> Tokyo (+139.7) crosses +/-180 deg antimeridian -> cleanly split into 2 segments
  const transPac = buildGeodesicSegments(45.1, -123.12, 35.68, 139.69, 40);
  assert.equal(transPac.segments.length, 2, "trans-Pacific arc must split cleanly at +/-180");
  for (const seg of transPac.segments) {
    for (let i = 1; i < seg.length; i++) {
      assert.ok(Math.abs(seg[i].x - seg[i - 1].x) < 120, "no wrap-around horizontal slash");
    }
  }

  // Spot aggregation deduplicates repeated TX->RX->band spots and zooms cleanly onto Europe
  const agg = aggregateSpotMapData([
    { id: 2, ts: 2000, tx_call: "GM0DYU", tx_ssid: 0, tx_grid: "IO97bk", tx_lat: 57.44, tx_lon: -1.87, rx_call: "OK1HRA", rx_grid: "JO60", rx_lat: 50.5, rx_lon: 13.0, band: "40m", tier: "OHFD30", snr_db: -0.7, tx_pwr_dbm: 43, distance_km: 1237, km_per_mw: 0.1 },
    { id: 1, ts: 1900, tx_call: "GM0DYU", tx_ssid: 0, tx_grid: "IO97bk", tx_lat: 57.44, tx_lon: -1.87, rx_call: "OK1HRA", rx_grid: "JO60", rx_lat: 50.5, rx_lon: 13.0, band: "40m", tier: "OHFD30", snr_db: 0.2, tx_pwr_dbm: 43, distance_km: 1237, km_per_mw: 0.1 },
    { id: 3, ts: 1950, tx_call: "HB9BRJ", tx_ssid: 0, tx_grid: "JN47hq", tx_lat: 47.69, tx_lon: 8.62, rx_call: "OK1HRA", rx_grid: "JO60", rx_lat: 50.5, rx_lon: 13.0, band: "40m", tier: "OHFD30", snr_db: -13.7, tx_pwr_dbm: 47, distance_km: 446, km_per_mw: 0 },
  ]);
  assert.equal(agg.links.length, 2);
  assert.equal(agg.stations.length, 3);
  const gmLink = agg.links.find((l) => l.tx_call === "GM0DYU");
  assert.equal(gmLink.count, 2);
  assert.equal(gmLink.latest_snr, -0.7);
  assert.equal(gmLink.best_snr, 0.2);

  const vb = computeFitViewBox(agg.stations, agg.links);
  assert.equal(vb.isZoomed, true);
  assert.ok(vb.w < 400 && vb.h < 200, `expected zoomed European viewBox, got ${JSON.stringify(vb)}`);
  assert.equal(bandColor("40m"), "#38bdf8");
  assert.equal(snrColor(-26), "#e879f9");
});

test("static_skimmers.json: every entry has valid callsign, grid, bands, and optional https web_url", () => {
  const list = JSON.parse(readFileSync(new URL("../data/static_skimmers.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(list) && list.length > 0);
  const seen = new Set();
  for (const s of list) {
    const call = validateCallsign(s.callsign);
    assert.ok(call, `Invalid callsign: ${s.callsign}`);
    assert.ok(!seen.has(call), `Duplicate callsign: ${call}`);
    seen.add(call);
    assert.ok(normalizeGrid(s.grid), `Invalid grid for ${call}: ${s.grid}`);
    assert.ok(Array.isArray(s.bands) && s.bands.length > 0, `Empty bands for ${call}`);
    for (const b of s.bands) {
      assert.ok(VALID_BAND_SET.has(b), `Invalid band for ${call}: ${b}`);
    }
    const urlCheck = validateWebUrl(s.web_url);
    assert.ok(urlCheck.ok, `Invalid web_url for ${call}: ${urlCheck.error}`);
  }
});

test("API: map_spots keeps older DX paths visible even when newer spots exceed feed limit", async () => {
  const db = createMockD1();
  const env = createEnv(db);
  const now = Math.floor(Date.now() / 1000);

  // 1 older polar DX spot (4 hours ago) + 6 newer local spots
  db.raw
    .prepare(
      "INSERT INTO spots (ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw, dedupe_key) " +
        "VALUES (?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(now - 14400, "NT7S", "CN85kb", 40, "OHFD60", "OK1HRA", "JO60", "20m", 14087553, -19.7, 8579, 0.9, "k-ok1hra");

  for (let i = 0; i < 6; i++) {
    db.raw
      .prepare(
        "INSERT INTO spots (ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw, dedupe_key) " +
          "VALUES (?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(now - 600 + i * 60, "NT7S", "CN85kb", 37, "OHFD30", "AA7US", "DM41um", "20m", 14087550, -15.0 + i, 1871.6, 0.4, `k-aa7us-${i}`);
  }

  // Feed limit=3 evicts the older OK1HRA spot from `spots`, but `map_spots` must still include it
  const res = await worker.fetch(new Request("https://ohfd.org/api/v1/spots?limit=3&since_sec=86400"), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.spots.length, 3);
  assert.equal(body.total_matching, 7);
  assert.equal(body.map_spots.length, 2);

  const ok1 = body.map_spots.find((s) => s.rx_call === "OK1HRA");
  const aa7 = body.map_spots.find((s) => s.rx_call === "AA7US");
  assert.ok(ok1, "Older OK1HRA polar path must remain in map_spots");
  assert.equal(ok1.path_count, 1);
  assert.equal(aa7.path_count, 6);
  assert.equal(aa7.best_snr_db, -10.0);

  const agg = aggregateSpotMapData(body.map_spots);
  assert.equal(agg.links.length, 2);
  const aa7Link = agg.links.find((l) => l.rx_call === "AA7US");
  assert.equal(aa7Link.count, 6);
  assert.equal(aa7Link.best_snr, -10.0);
  assert.deepEqual(body.stats_24h, { spots: 7, unique_tx: 1, unique_rx: 2 });
});

test("Edge cache: withEdgeCache serves repeat GETs from caches.default without hitting D1", async () => {
  const db = createMockD1();
  const env = createEnv(db);
  let dbCalls = 0;
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (...args) => {
    dbCalls++;
    return origPrepare(...args);
  };

  const store = new Map();
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, resp) {
        store.set(req.url, resp.clone());
      },
    },
  };

  try {
    const req1 = new Request("https://ohfd.org/api/v1/spots?limit=200&since_sec=86400");
    const r1 = await worker.fetch(req1, env, { waitUntil: (p) => p });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("X-OHFD-Cache"), "MISS");
    const callsAfterFirst = dbCalls;
    assert.equal(callsAfterFirst, 3, "Default unfiltered 24h view should run only 3 D1 queries (no COUNT/stats scans)");

    const req2 = new Request("https://ohfd.org/api/v1/spots?limit=200&since_sec=86400");
    const r2 = await worker.fetch(req2, env, { waitUntil: (p) => p });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("X-OHFD-Cache"), "HIT");
    assert.equal(dbCalls, callsAfterFirst, "Cache HIT must execute 0 D1 queries");
  } finally {
    globalThis.caches = prevCaches;
  }
});

test("Multi-process skimmer heartbeats merge active bands without throttling each other", async () => {
  const db = createMockD1();
  const env = createEnv(db);

  const postHb = async (payload) => {
    const resp = await worker.fetch(
      new Request("https://ohfd.org/api/v1/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify(payload),
      }),
      env
    );
    return { status: resp.status, body: await resp.json() };
  };

  // Three separate ohfd-decode processes for K5KHK starting within the same second (40m, 30m, 20m)
  const r40 = await postHb({ callsign: "K5KHK", grid: "FN13dc", bands: ["40m"], dials_hz: [7044000], software: "ohfd-decode 0.6.2-beta.2", rig: "KiwiSDR" });
  assert.equal(r40.status, 200);
  assert.deepEqual(r40.body.bands, ["40m"]);

  const r30 = await postHb({ callsign: "K5KHK", grid: "FN13dc", bands: ["30m"], dials_hz: [10134000], software: "ohfd-decode 0.6.2-beta.2", rig: "KiwiSDR" });
  assert.equal(r30.status, 200);
  assert.equal(r30.body.throttled, undefined);
  assert.deepEqual(r30.body.bands, ["40m", "30m"]);

  const r20 = await postHb({ callsign: "K5KHK", grid: "FN13dc", bands: ["20m"], dials_hz: [14085000], software: "ohfd-decode 0.6.2-beta.2", rig: "KiwiSDR" });
  assert.equal(r20.status, 200);
  assert.equal(r20.body.throttled, undefined);
  assert.deepEqual(r20.body.bands, ["40m", "30m", "20m"]);

  // Immediate duplicate heartbeat on an already-fresh band (20m) IS still throttled
  const r20Dup = await postHb({ callsign: "K5KHK", grid: "FN13dc", bands: ["20m"], dials_hz: [14085000], software: "ohfd-decode 0.6.2-beta.2", rig: "KiwiSDR" });
  assert.equal(r20Dup.body.throttled, true);

  // GET /api/v1/skimmers lists all 3 active bands together
  const dir = await (await worker.fetch(new Request("https://ohfd.org/api/v1/skimmers"), env)).json();
  const khk = dir.skimmers.find((s) => s.callsign === "K5KHK");
  assert.deepEqual(khk.bands, ["40m", "30m", "20m"]);
  assert.deepEqual(khk.dials_hz, [7044000, 10134000, 14085000]);

  // Aging out 40m past ONLINE_WINDOW_SEC removes only 40m while keeping 30m and 20m online
  const nowSec = Math.floor(Date.now() / 1000);
  const agedMap = JSON.stringify({
    "40m": { ts: nowSec - 1800, dial_hz: 7044000 },
    "30m": { ts: nowSec - 60, dial_hz: 10134000 },
    "20m": { ts: nowSec - 30, dial_hz: 14085000 },
  });
  db.raw.prepare("UPDATE skimmers SET band_ts_json = ? WHERE callsign = 'K5KHK'").run(agedMap);
  const dirAfterAge = await (await worker.fetch(new Request("https://ohfd.org/api/v1/skimmers"), env)).json();
  const khkAged = dirAfterAge.skimmers.find((s) => s.callsign === "K5KHK");
  assert.deepEqual(khkAged.bands, ["30m", "20m"]);

  // Single-VFO transceiver (ohf-modemd) QSY replaces its previous band immediately
  const m20 = await postHb({ callsign: "NT7S", grid: "CN85kb", bands: ["20m"], dials_hz: [14085000], software: "ohf-modemd 0.6.2-beta.2", rig: "IC-705" });
  assert.deepEqual(m20.body.bands, ["20m"]);
  const m30 = await postHb({ callsign: "NT7S", grid: "CN85kb", bands: ["30m"], dials_hz: [10134000], software: "ohf-modemd 0.6.2-beta.2", rig: "IC-705" });
  assert.deepEqual(m30.body.bands, ["30m"]);
});

test("Worker: /dl/ latest tarball redirects & CSP allows ohf2800.org release hydration", async () => {
  const db = createMockD1();
  const mockAssets = {
    async fetch() {
      return new Response("<!doctype html><html><body>OK</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  };

  // 1. Primary path: ohf2800.org/api/latest-release JSON
  const envApi = {
    DB: db,
    PRIMARY_HOST: "ohfd.org",
    ASSETS: mockAssets,
    FETCH_FN: async (url) => {
      assert.equal(String(url), "https://ohf2800.org/api/latest-release");
      return new Response(
        JSON.stringify({
          ok: true,
          source: "github-atom",
          tag: "v0.7.5",
          platforms: {
            linux_arm64: [
              {
                asset: {
                  name: "open-hf-2800-0.7.5-linux-arm64.tar.gz",
                  url: "https://github.com/NT7S/open-hf-2800/releases/download/v0.7.5/open-hf-2800-0.7.5-linux-arm64.tar.gz",
                },
              },
            ],
            linux_x86_64: [
              {
                asset: {
                  name: "open-hf-2800-0.7.5-linux-x86_64.tar.gz",
                  url: "https://github.com/NT7S/open-hf-2800/releases/download/v0.7.5/open-hf-2800-0.7.5-linux-x86_64.tar.gz",
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  };

  const startRes = await worker.fetch(new Request("https://ohfd.org/start"), envApi);
  assert.equal(startRes.status, 200);
  assert.match(startRes.headers.get("Content-Security-Policy"), /connect-src 'self' https:\/\/ohf2800\.org/);

  const armRes = await worker.fetch(new Request("https://ohfd.org/dl/ohfd-decode-linux-arm64.tar.gz"), envApi);
  assert.equal(armRes.status, 302);
  assert.equal(
    armRes.headers.get("Location"),
    "https://github.com/NT7S/open-hf-2800/releases/download/v0.7.5/open-hf-2800-0.7.5-linux-arm64.tar.gz"
  );

  const x64Res = await worker.fetch(new Request("https://ohfd.org/dl/ohfd-decode-linux-x86_64.tar.gz"), envApi);
  assert.equal(x64Res.status, 302);
  assert.equal(
    x64Res.headers.get("Location"),
    "https://github.com/NT7S/open-hf-2800/releases/download/v0.7.5/open-hf-2800-0.7.5-linux-x86_64.tar.gz"
  );

  // 2. Fallback to GitHub releases.atom when ohf2800.org is unreachable
  const envAtom = {
    DB: db,
    PRIMARY_HOST: "ohfd.org",
    ASSETS: mockAssets,
    FETCH_FN: async (url) => {
      const s = String(url);
      if (s.includes("ohf2800.org")) throw new Error("unreachable");
      if (s.endsWith("/releases.atom")) {
        return new Response(
          `<feed><entry><link href="https://github.com/NT7S/open-hf-2800/releases/tag/v0.7.9"/></entry></feed>`,
          { status: 200 }
        );
      }
      if (s.endsWith("/releases/expanded_assets/v0.7.9")) {
        return new Response(
          `<a href="/NT7S/open-hf-2800/releases/download/v0.7.9/open-hf-2800-0.7.9-linux-arm64.tar.gz">dl</a>`,
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  };
  const atomRes = await worker.fetch(new Request("https://ohfd.org/dl/ohfd-decode-linux-arm64.tar.gz"), envAtom);
  assert.equal(atomRes.status, 302);
  assert.equal(
    atomRes.headers.get("Location"),
    "https://github.com/NT7S/open-hf-2800/releases/download/v0.7.9/open-hf-2800-0.7.9-linux-arm64.tar.gz"
  );

  // 3. Static fallback when all upstreams fail + 404 on unknown /dl path
  const envDown = {
    DB: db,
    PRIMARY_HOST: "ohfd.org",
    ASSETS: mockAssets,
    FETCH_FN: async () => {
      throw new Error("offline");
    },
  };
  const fbRes = await worker.fetch(new Request("https://ohfd.org/dl/ohfd-decode-linux-x86_64.tar.gz"), envDown);
  assert.equal(fbRes.status, 302);
  assert.match(fbRes.headers.get("Location"), /open-hf-2800-0\.7\.0-beta\.4-linux-x86_64\.tar\.gz$/);

  const badDl = await worker.fetch(new Request("https://ohfd.org/dl/unknown.tar.gz"), envDown);
  assert.equal(badDl.status, 404);
});

test("/tx PWA manifest, service worker headers, and CSP directives", async () => {
  const db = createMockD1();
  const mockAssets = {
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/tx/manifest.webmanifest") {
        return new Response('{"name":"OHFD TX"}', { status: 200 });
      }
      if (p === "/tx/sw.js") {
        return new Response("self.addEventListener('install', () => {});", { status: 200 });
      }
      return new Response("<!doctype html><html><body>TX</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  };
  const env = { DB: db, PRIMARY_HOST: "ohfd.org", ASSETS: mockAssets };

  const manifestRes = await worker.fetch(new Request("https://ohfd.org/tx/manifest.webmanifest"), env);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get("Content-Type"), "application/manifest+json; charset=utf-8");

  const swRes = await worker.fetch(new Request("https://ohfd.org/tx/sw.js"), env);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("Content-Type"), "application/javascript; charset=utf-8");
  assert.equal(swRes.headers.get("Cache-Control"), "no-cache");
  assert.equal(swRes.headers.get("Service-Worker-Allowed"), "/tx/");

  const txHtml = await worker.fetch(new Request("https://ohfd.org/tx/"), env);
  assert.equal(txHtml.status, 200);
  const csp = txHtml.headers.get("Content-Security-Policy") || "";
  assert.match(csp, /worker-src 'self'/);
  assert.match(csp, /manifest-src 'self'/);
  assert.match(csp, /'wasm-unsafe-eval'/);
});

test("OHF-002 pre-v1.0 schemas (S1/S2/S5/S6/S7) sanitize, store, format, and export cleanly", async () => {
  const db = createMockD1();
  const env = { DB: db, PRIMARY_HOST: "ohfd.org" };

  // Schema 2 Weather with 0.5 C precision and 1052 hPa
  const wxRes = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_call: "NT7S",
        tx_ssid: 2,
        tx_grid: "CN85kc",
        tx_pwr_dbm: -10,
        tier: "OHFD60",
        schema_id: 2,
        telemetry: { voltage_v: 4.8, temp_c: -12.5, pressure_hpa: 1052, humidity_pct: 68, alarm_flags: 5 },
        rx_call: "K7RX",
        rx_grid: "DN06",
        freq_hz: 14087600,
        snr_db: -21.3,
      }),
    }),
    env
  );
  assert.equal(wxRes.status, 201);

  // Schema 5 Self-Spot (POTA US-3186)
  const s5Res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tx_ssid: 0,
        tx_grid: "CN85kc",
        tx_pwr_dbm: 37,
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, band: "20m", mode: "CW", activity: "US-3186", activity_ref: 3186 },
        rx_call: "K7RX",
        rx_grid: "DN06",
        freq_hz: 14087600,
        snr_db: -18.0,
      }),
    }),
    env
  );
  assert.equal(s5Res.status, 201);

  // Schema 6 HF Check-In + Schema 7.0 Page/ACK
  const s6Res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_call: "K7HIKE",
        tx_ssid: 9,
        tx_grid: "CN85kc",
        tier: "OHFD30",
        schema_id: 6,
        telemetry: { voltage_v: 12.5, check_in_status: 2, check_in_status_label: "CAMPED" },
        rx_call: "K7RX",
        rx_grid: "DN06",
        freq_hz: 14087600,
        snr_db: -19.5,
      }),
    }),
    env
  );
  assert.equal(s6Res.status, 201);

  const s7Res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_call: "K7ACK",
        tx_ssid: 0,
        tx_grid: "CN85kb",
        tier: "OHFD30",
        schema_id: 7,
        telemetry: { sub_id: 0, kind: "page_ack", target_call: "NT7S", reason: 4, reason_label: "SPOT_OK" },
        rx_call: "K7RX",
        rx_grid: "DN06",
        freq_hz: 14087600,
        snr_db: -12.0,
      }),
    }),
    env
  );
  assert.equal(s7Res.status, 201);

  const spotsRes = await worker.fetch(new Request("https://ohfd.org/api/v1/spots?limit=10"), env);
  const spotsJson = await spotsRes.json();
  const wx = spotsJson.spots.find((s) => s.schema_id === 2);
  assert.equal(wx.telemetry.temp_c, -12.5);
  assert.equal(wx.telemetry.pressure_hpa, 1052);
  const s5 = spotsJson.spots.find((s) => s.schema_id === 5);
  assert.equal(s5.telemetry.freq_hz, 14062300);
  assert.equal(s5.telemetry.mode, "CW");
  assert.equal(s5.telemetry.activity, "US-3186");
  const s6 = spotsJson.spots.find((s) => s.schema_id === 6);
  assert.equal(s6.telemetry.check_in_status_label, "CAMPED");
  const s7 = spotsJson.spots.find((s) => s.schema_id === 7);
  assert.equal(s7.telemetry.target_call, "NT7S");
  assert.equal(s7.telemetry.reason_label, "SPOT_OK");

  const badgeS5 = await (await worker.fetch(new Request("https://ohfd.org/badge/NT7S%2FP.svg"), env)).text();
  assert.match(badgeS5, /SPOT 14\.0623 MHz CW US-3186/);

  const csv = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots.csv"), env)).text();
  assert.match(csv, /spot_freq_hz,spot_mode,activity,check_in_status_label,target_call,reason_label/);
  assert.match(csv, /14062300,CW,US-3186/);
  assert.match(csv, /CAMPED/);
  assert.match(csv, /NT7S,SPOT_OK/);
});

test("Issue #175: /api/v1/skimmers spots_24h reflects exact rolling 24h D1 count (never latched MAX)", async () => {
  const db = createMockD1();
  const env = createEnv(db);
  const nowSec = Math.floor(Date.now() / 1000);

  // Heartbeat advertises a stale/high self-reported count (64), which previously latched via MAX()
  const hb = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({
        callsign: "AA0NT",
        grid: "EM18ig",
        bands: ["40m", "30m", "20m"],
        software: "ohfd-decode 0.7.0-beta.4",
        spots_24h: 64,
      }),
    }),
    env
  );
  assert.equal(hb.status, 200);

  // Insert 2 aged-out spots (>24h ago) and 3 in-window spots directly in D1
  const ins = db.raw.prepare(
    "INSERT INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw) " +
      "VALUES (?, ?, 'NT7S', 0, 'CN85kb', 30, 'OHFD60', 0, NULL, 'AA0NT', 'EM18ig', '40m', 7046600, -18.0, 2263.2, 2.26)"
  );
  ins.run("k-old-1", nowSec - 90000);
  ins.run("k-old-2", nowSec - 86500);
  ins.run("k-new-1", nowSec - 3600);
  ins.run("k-new-2", nowSec - 1200);
  ins.run("k-new-3", nowSec - 60);

  const skRes = await (await worker.fetch(new Request("https://ohfd.org/api/v1/skimmers"), env)).json();
  const row = skRes.skimmers.find((s) => s.callsign === "AA0NT");
  assert.ok(row, "AA0NT must be listed");
  assert.equal(row.spots_24h, 3, "directory spots_24h must match exact rolling 24h D1 count, not latched 64");

  const spRes = await (
    await worker.fetch(new Request("https://ohfd.org/api/v1/spots?rx_call=AA0NT&since_sec=86400&limit=500"), env)
  ).json();
  assert.equal(spRes.spots.length, 3);
  assert.equal(row.spots_24h, spRes.spots.length);
});

// ============================================================================
// Stage 1: POTA Spotter Bridge Unit & Chaos Test Suite
// ============================================================================

async function registerSkimmer(env, callsign, ip, grid = "EM18ig") {
  const res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify({
        callsign,
        grid,
        bands: ["40m", "20m"],
        software: "ohfd-decode 0.7.0-beta.6",
      }),
    }),
    env
  );
  assert.equal(res.status, 200);
}

function makeMockPotaFetch(state) {
  return async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || "GET").toUpperCase();
    if (state.asyncDelayMs) {
      await new Promise((r) => setTimeout(r, state.asyncDelayMs));
    }
    if (method === "GET" && u.includes("/park/")) {
      state.parkGets.push(u);
      const ref = decodeURIComponent(u.split("/park/")[1]);
      if (state.parkResponses && Object.prototype.hasOwnProperty.call(state.parkResponses, ref)) {
        const spec = state.parkResponses[ref];
        const bodyStr = typeof spec.rawBody === "string" ? spec.rawBody : JSON.stringify(spec.body);
        return new Response(bodyStr, { status: spec.status ?? 200 });
      }
      if (ref === "US-3186") {
        return new Response(
          JSON.stringify({
            reference: "US-3186",
            name: "Fields Spring",
            active: 1,
            grid6: "DN16jb",
            latitude: 46.0801,
            longitude: -117.168,
            locationDesc: "US-WA",
          }),
          { status: 200 }
        );
      }
      if (ref === "JP-0123") {
        return new Response(
          JSON.stringify({ reference: "JP-0123", name: "Fuji", active: 1, grid6: "PM95", latitude: 35.36, longitude: 138.73 }),
          { status: 200 }
        );
      }
      if (ref === "US-0099") {
        return new Response(JSON.stringify({ reference: "US-0099", name: "Retired Park", active: 0 }), { status: 200 });
      }
      return new Response("null", { status: 200 });
    }
    if (method === "POST") {
      const body = opts.body ? JSON.parse(opts.body) : null;
      state.posts.push({ url: u, headers: opts.headers || {}, body });
      if (typeof state.postHandler === "function") {
        return state.postHandler(u, body, state.posts.length);
      }
      return new Response(JSON.stringify({ spotId: 90000 + state.posts.length }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };
}

test("POTA bridge helpers: ref extraction, kHz formatting, mode mapping, and Option A payload", () => {
  assert.equal(extractExplicitPotaRef({ activity_ref: 0 }), null); // US-0000 rejected (H1)
  assert.equal(extractExplicitPotaRef({ activity_ref: 0x10000 }), null); // CA-0000 rejected (H1)
  assert.equal(extractExplicitPotaRef({ activity: "US-0000" }), null);
  assert.equal(extractExplicitPotaRef({ activity_ref: 3186 }), "US-3186");
  assert.equal(extractExplicitPotaRef({ activity_ref: 0x2007b }), "JP-0123"); // Top-12 idx=4 (JP), num=123
  assert.equal(extractExplicitPotaRef({ activity_ref: 0x41234 }), null); // PotaGlobal excluded in v1
  assert.equal(extractExplicitPotaRef({ activity_ref: 0x50100 }), null); // SOTA excluded
  assert.equal(extractExplicitPotaRef({ activity_ref: 0x7f000 }), null); // General CQ excluded
  assert.equal(extractExplicitPotaRef({ activity: "CA-0042" }), "CA-0042");
  assert.equal(extractExplicitPotaRef({ activity: "POTA-1234" }), null);

  assert.equal(isSafeSinkUrl("https://sink.example.com/pota"), true);
  assert.equal(isSafeSinkUrl("https://localtest.me/sink"), false);
  assert.equal(isSafeSinkUrl("http://127.0.0.1:8788/sink"), false);
  assert.equal(isSafeSinkUrl("https://127.0.0.1/sink"), false);
  assert.equal(isSafeSinkUrl("https://[::1]/sink"), false);
  assert.equal(isSafeSinkUrl("https://169.254.169.254/latest"), false);
  assert.equal(isSafeSinkUrl("https://10.0.0.1/sink"), false);
  assert.equal(isSafeSinkUrl("https://internal.local/sink"), false);
  assert.equal(isSafeSinkUrl("http://example.com/pota"), false);
  assert.equal(isSafeSinkUrl("https://pota.app/spot"), false);
  assert.equal(isSafeSinkUrl("https://api.pota.app./spot"), false);
  assert.equal(getPotaConfig({ POTA_API_BASE: "https://127.0.0.1" }).apiBase, "https://api.pota.app");
  assert.equal(getPotaConfig({ POTA_BRIDGE_MODE: "live" }).minSkimmerAgeSec, 1800);
  assert.equal(getPotaConfig({ POTA_BRIDGE_MODE: "canary" }).minSkimmerAgeSec, 1800);
  assert.equal(getPotaConfig({ POTA_BRIDGE_MODE: "sink" }).minSkimmerAgeSec, 1800);
  assert.equal(getPotaConfig({ POTA_BRIDGE_MODE: "dry_run" }).minSkimmerAgeSec, 0);

  // M5: Legal cross-band amateur frequencies allowed; non-amateur frequencies rejected
  assert.equal(formatFreqKhz(144200000), "144200");
  assert.equal(formatFreqKhz(50125000), "50125");
  assert.equal(formatFreqKhz(100500000), null); // FM broadcast rejected
  assert.equal(formatFreqKhz(121500000), null); // Aviation guard rejected

  assert.equal(formatFreqKhz(14062300), "14062.3");
  assert.equal(formatFreqKhz(14062000), "14062");
  assert.equal(formatFreqKhz(7032500), "7032.5");
  assert.equal(formatFreqKhz(100000), null);

  assert.equal(normalizeActivatorCall("nt7s/p-2"), "NT7S/P");
  assert.equal(normalizeActivatorCall("N0CALL"), null);

  assert.deepEqual(mapOhfdModeToPota("CW", null, 14062300), { isQrt: false, potaMode: "CW", modeNote: null });
  assert.deepEqual(mapOhfdModeToPota("OHF500", null, 14085000), { isQrt: false, potaMode: "DATA", modeNote: "OHF500" });
  assert.deepEqual(mapOhfdModeToPota("QRT", "SSB", 14285000), { isQrt: true, potaMode: "SSB", modeNote: null });
  assert.equal(mapOhfdModeToPota("RESERVED", null, 14062300), null);

  const payload = buildPotaPayload({
    activator: "NT7S/P",
    reference: "US-3186",
    freqKhz: "14062.3",
    potaMode: "CW",
    isQrt: false,
    modeNote: null,
    spot: { tier: "OHFD30", rx_call: "AA0NT", snr_db: -18.2, tx_grid: "CN85kc" },
  });
  assert.deepEqual(payload, {
    activator: "NT7S/P",
    spotter: "NT7S/P",
    reference: "US-3186",
    frequency: "14062.3",
    mode: "CW",
    source: "OHFD",
    comments: "OHFD30 self-spot via AA0NT (-18.2 dB) [CN85kc]",
  });
});

test("POTA bridge Stage 1: dry_run validates & logs exact Option A payload with ZERO outbound POSTs", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [] };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "dry_run",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  await registerSkimmer(env, "AA0NT", "198.51.100.10");

  const res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tx_ssid: 1,
        tx_grid: "DN16jb",
        tx_pwr_dbm: 37,
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity: "US-3186", activity_ref: 3186 },
        rx_call: "AA0NT",
        rx_grid: "EM18ig",
        freq_hz: 14087600,
        snr_db: -18.0,
      }),
    }),
    env
  );
  assert.equal(res.status, 201);
  assert.equal(mock.parkGets.length, 1, "park GET should be executed once");
  assert.equal(mock.posts.length, 0, "dry_run MUST NOT perform any outbound POST");

  const statsRes = await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), env);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.ok, true);
  assert.equal(stats.bridges.pota.mode, "dry_run");
  assert.equal(stats.bridges.pota.stats_24h.dry_run, 1);
  assert.equal(stats.bridges.pota.stats_24h.bridged_ok, 0);
  assert.equal(stats.bridges.pota.recent[0].payload.activator, "NT7S/P");
  assert.equal(stats.bridges.pota.recent[0].payload.spotter, "NT7S/P");
  assert.equal(stats.bridges.pota.recent[0].payload.reference, "US-3186");
  assert.equal(stats.bridges.pota.recent[0].payload.frequency, "14062.3");
  assert.equal(stats.bridges.pota.recent[0].payload.source, "OHFD");
});

test("POTA bridge chaos: 10 skimmers fan-in collapses to 1 POST + 1 cached park GET; spoofing blocked", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [], asyncDelayMs: 5 };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "0",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  // Register 10 distinct active skimmers (valid ITU-format callsigns)
  const skimmers = Array.from({ length: 10 }, (_, i) => ({
    call: `K7SK${String.fromCharCode(65 + i)}`,
    ip: `198.51.100.${20 + i}`,
  }));
  for (const s of skimmers) {
    await registerSkimmer(env, s.call, s.ip);
  }

  // First try a spoofed spot from a wrong IP claiming to be K7SKA -> MUST be blocked
  const spoof1 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tx_grid: "DN16jb",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity: "US-3186", activity_ref: 3186 },
        rx_call: "K7SKA",
        rx_grid: "EM18ig",
        freq_hz: 14087600,
        snr_db: -15.0,
      }),
    }),
    env
  );
  assert.equal(spoof1.status, 201);
  assert.equal(mock.posts.length, 0, "spoofed IP must never trigger a POTA POST");

  // Unregistered skimmer -> MUST be blocked
  await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.100" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tx_grid: "DN16jb",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity: "US-3186", activity_ref: 3186 },
        rx_call: "W9FAKE",
        rx_grid: "EM18ig",
        freq_hz: 14087600,
        snr_db: -15.0,
      }),
    }),
    env
  );
  assert.equal(mock.posts.length, 0);

  // Now all 10 legitimate skimmers report the same RF transmission simultaneously
  await Promise.all(
    skimmers.map((s, idx) =>
      worker.fetch(
        new Request("https://ohfd.org/api/v1/spot", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": s.ip },
          body: JSON.stringify({
            tx_call: "W7POTA/P",
            tx_grid: "DN16jb",
            tier: "OHFD30",
            schema_id: 5,
            telemetry: { freq_hz: 14062300, mode: "CW", activity: "US-3186", activity_ref: 3186 },
            rx_call: s.call,
            rx_grid: "EM18ig",
            freq_hz: 14087600,
            snr_db: -20 + idx,
          }),
        }),
        env
      )
    )
  );

  assert.equal(mock.posts.length, 1, "10 concurrent skimmers must collapse to exactly 1 POTA POST");
  assert.equal(mock.parkGets.length, 1, "park lookup must be cached across all 10 skimmers");
  assert.equal(mock.posts[0].body.activator, "W7POTA/P");
  assert.equal(mock.posts[0].body.spotter, "W7POTA/P");
  assert.equal(mock.posts[0].body.reference, "US-3186");

  const stats = await (await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), env)).json();
  assert.equal(stats.bridges.pota.stats_24h.bridged_ok, 1);
  assert.equal(stats.bridges.pota.stats_24h.deduped_multi_skimmer, 9);
  assert.equal(stats.bridges.pota.stats_24h.rejected_untrusted_skimmer, 2);
});

test("POTA bridge chaos: invalid/inactive park cache, canary K-TEST, QSY/QRT, rate caps & circuit breaker", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [] };
  const baseEnv = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "canary",
    POTA_CANARY_CALLS: "NT7S,NT7S/P",
    POTA_FORCE_TEST_PARK: "1",
    POTA_MAX_PER_ACTIVATOR_PER_HOUR: "3",
    POTA_MAX_GLOBAL_PER_HOUR: "4",
    POTA_SAME_COOLDOWN_SEC: "300",
    POTA_QSY_COOLDOWN_SEC: "60",
    POTA_CB_ERROR_THRESHOLD: "3",
    POTA_CB_COOLDOWN_SEC: "900",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  await registerSkimmer(baseEnv, "AA0NT", "198.51.100.50");
  const skRow = db.raw.prepare("SELECT last_ip_hash FROM skimmers WHERE callsign = 'AA0NT'").get();
  const ipHash = skRow.last_ip_hash;
  const rawNow = Math.floor(Date.now() / 1000);
  // Keep t0 >= rawNow (so live /api/v1/bridge/stats sees open_until_ts in the future at EVERY
  // minute of the hour) while avoiding the last 5 minutes where t0 + 200 crosses an hourly bucket.
  const secInHour = rawNow % 3600;
  const t0 = secInHour >= 3300 ? rawNow + (3600 - secInHour) + 60 : rawNow;
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ?, last_seen_ts = ? WHERE callsign = 'AA0NT'").run(t0, t0);

  // 1. Canary rejects non-allowlisted activator AND baseCall suffix wildcard NT7S/M (M2)
  const rCanary = await processPotaSpot({
    spot: {
      tx_call: "W1AW",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -14,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: baseEnv,
    nowSec: t0,
  });
  assert.equal(rCanary.action, "rejected_canary");

  const rSuffix = await processPotaSpot({
    spot: {
      tx_call: "NT7S/M",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -14,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: baseEnv,
    nowSec: t0,
  });
  assert.equal(rSuffix.action, "rejected_canary", "canary allowlist must match exact normalized activator (M2)");
  assert.equal(mock.posts.length, 0);

  // 1b. Canary enforces 1800s skimmer age floor by default (M1)
  const rCanaryTooNew = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -14,
      tx_grid: "CN85kc",
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: baseEnv,
    nowSec: t0,
  });
  assert.equal(rCanaryTooNew.action, "rejected_untrusted_skimmer", "canary must enforce 1800s skimmer age floor (M1)");

  // 2. Age AA0NT past 1800s -> canary allows NT7S/P and forces reference to K-TEST
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'AA0NT'").run(t0 - 3600);
  const rKtest = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -14,
      tx_grid: "CN85kc",
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: baseEnv,
    nowSec: t0,
  });
  assert.equal(rKtest.action, "bridged_ok");
  assert.equal(mock.posts.length, 1);
  assert.equal(mock.posts[0].body.reference, "K-TEST");

  // 3. Live mode anti-Sybil age floor blocks brand-new skimmer until >=1800s old (or trusted)
  const liveEnv = { ...baseEnv, POTA_BRIDGE_MODE: "live", POTA_FORCE_TEST_PARK: "0" };
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'AA0NT'").run(t0);
  const rTooNewSkimmer = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 7032000, mode: "OHF500", activity_ref: 3186 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 5,
  });
  assert.equal(rTooNewSkimmer.action, "rejected_untrusted_skimmer");

  // Age AA0NT past the 30-min trust floor, then test OHF500 -> DATA, QSY 60s cooldown, and QRT inheritance
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'AA0NT'").run(t0 - 3600);
  const r1 = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 7032000, mode: "OHF500", activity_ref: 3186 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 10,
  });
  assert.equal(r1.action, "bridged_ok");
  assert.equal(mock.posts[1].body.mode, "DATA");
  assert.match(mock.posts[1].body.comments, /^\[OHF500\]/);

  const rTooSoonQsy = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 7035000, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 40,
  });
  assert.equal(rTooSoonQsy.action, "deduped_multi_skimmer");

  const rQrt = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { mode: "QRT", activity_ref: 3186 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 75,
  });
  assert.equal(rQrt.action, "bridged_ok");
  assert.equal(mock.posts[2].body.frequency, "7032");
  assert.equal(mock.posts[2].body.mode, "DATA");
  assert.match(mock.posts[2].body.comments, /^QRT /);

  // 4. Per-activator hourly cap (3/hr reached after K-TEST + OHF500 + QRT) blocks 4th spot
  const rCap = await processPotaSpot({
    spot: {
      tx_call: "NT7S/P",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 0x2007b }, // JP-0123
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 140,
  });
  assert.equal(rCap.action, "rejected_rate_limit");
  assert.equal(mock.posts.length, 3);

  // 5. Invalid & inactive park checks + negative caching
  const parkGetsBefore = mock.parkGets.length;
  const rMissing = await processPotaSpot({
    spot: {
      tx_call: "K7TWO",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 65000 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 150,
  });
  assert.equal(rMissing.action, "rejected_invalid_park");
  assert.equal(mock.parkGets.length, parkGetsBefore + 1);

  // Second attempt for US-65000 hits negative cache (0 extra GETs)
  const rMissingCached = await processPotaSpot({
    spot: {
      tx_call: "K7TWO",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 65000 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 160,
  });
  assert.equal(rMissingCached.action, "rejected_invalid_park");
  assert.equal(mock.parkGets.length, parkGetsBefore + 1, "negative park cache should prevent repeat GET");

  // Inactive park US-0099 rejected
  const rInactive = await processPotaSpot({
    spot: {
      tx_call: "K7TWO",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -12,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 99 },
    },
    ipHash,
    env: liveEnv,
    nowSec: t0 + 170,
  });
  assert.equal(rInactive.action, "rejected_invalid_park");

  // 6. Sink mode SSRF guard blocks api.pota.app and allows custom https sink
  const badSinkEnv = { ...liveEnv, POTA_BRIDGE_MODE: "sink", POTA_BRIDGE_URL: "https://api.pota.app/spot" };
  const rBadSink = await processPotaSpot({
    spot: {
      tx_call: "K7SINK",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -10,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: badSinkEnv,
    nowSec: t0 + 180,
  });
  assert.equal(rBadSink.action, "upstream_error");
  assert.equal(mock.posts.length, 3);

  // 7. 429 immediately trips circuit breaker open for 15 min -> subsequent spots blocked without POST
  mock.postHandler = () => new Response("Too Many Requests", { status: 429 });
  const r429 = await processPotaSpot({
    spot: {
      tx_call: "K7FOUR",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -10,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: { ...liveEnv, POTA_MAX_GLOBAL_PER_HOUR: "20" },
    nowSec: t0 + 190,
  });
  assert.equal(r429.action, "upstream_error");
  assert.equal(mock.posts.length, 4);

  const rCircuit = await processPotaSpot({
    spot: {
      tx_call: "K7FIVE",
      rx_call: "AA0NT",
      tier: "OHFD30",
      snr_db: -10,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
    },
    ipHash,
    env: { ...liveEnv, POTA_MAX_GLOBAL_PER_HOUR: "20" },
    nowSec: t0 + 200,
  });
  assert.equal(rCircuit.action, "rejected_circuit_open");
  assert.equal(mock.posts.length, 4, "circuit breaker must block outbound POST while open");

  const stats = await (await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), liveEnv)).json();
  assert.equal(stats.bridges.pota.circuit_breaker.open, true);
  assert.ok(stats.bridges.pota.circuit_breaker.open_until_utc);
});

test("POTA bridge review hardening: H1-H6, M1-M5, sink happy path, 3x500 & half-open, and cron pruning", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [], parkResponses: {} };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "1800",
    POTA_TRUSTED_SKIMMERS: "W7TRST",
    POTA_MAX_PARK_GETS_RX_PER_HOUR: "2",
    POTA_MAX_PARK_GETS_GLOBAL_PER_HOUR: "10",
    POTA_MAX_PER_ACTIVATOR_PER_HOUR: "2",
    POTA_MAX_GLOBAL_PER_HOUR: "2",
    POTA_SAME_COOLDOWN_SEC: "300",
    POTA_QSY_COOLDOWN_SEC: "60",
    POTA_CB_ERROR_THRESHOLD: "3",
    POTA_CB_COOLDOWN_SEC: "900",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  // H3: Unclaimed skimmer cannot be hijacked from another IP while online
  await registerSkimmer(env, "K7ORIG", "198.51.100.1");
  const hijackAttempt = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.55" },
      body: JSON.stringify({ callsign: "K7ORIG", grid: "EM18ig", bands: ["30m"], token: "steal-it-now" }),
    }),
    env
  );
  assert.equal(hijackAttempt.status, 403, "attacker IP must not hijack active unclaimed skimmer");

  // H3: Dormant unclaimed skimmer (>1h offline) from new IP resets first_seen_ts (cannot inherit trust age)
  const nowSec = Math.floor(Date.now() / 1000);
  db.raw
    .prepare("UPDATE skimmers SET first_seen_ts = ?, last_seen_ts = ?, band_ts_json = '{}' WHERE callsign = 'K7ORIG'")
    .run(nowSec - 7200, nowSec - 4000);
  const reAppear = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.56" },
      body: JSON.stringify({ callsign: "K7ORIG", grid: "EM18ig", bands: ["20m"] }),
    }),
    env
  );
  assert.equal(reAppear.status, 200);
  const reRow = db.raw.prepare("SELECT first_seen_ts FROM skimmers WHERE callsign = 'K7ORIG'").get();
  assert.ok(reRow.first_seen_ts >= nowSec - 2, "unclaimed dormant IP change must reset first_seen_ts");

  // H3 + M5: POTA_TRUSTED_SKIMMERS requires claimed token_hash, and token-claimed IP change bypasses 240s throttle
  await registerSkimmer(env, "W7TRST", "198.51.100.2"); // unclaimed!
  const untrustedNew = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: nowSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash: db.raw.prepare("SELECT last_ip_hash FROM skimmers WHERE callsign = 'W7TRST'").get().last_ip_hash,
    env,
    nowSec,
  });
  assert.equal(untrustedNew.action, "rejected_untrusted_skimmer", "unclaimed skimmer in POTA_TRUSTED_SKIMMERS must not bypass age floor");

  // Claim W7TRST after 24h continuous operation on same IP, then immediately move IP within 240s -> last_ip_hash updates!
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'W7TRST'").run(nowSec - 90000);
  const claimHb = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.2" },
      body: JSON.stringify({ callsign: "W7TRST", grid: "EM18ig", bands: ["30m"], token: "secret-trusted-token" }),
    }),
    env
  );
  assert.equal(claimHb.status, 200);
  const movedHb = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.99" },
      body: JSON.stringify({ callsign: "W7TRST", grid: "EM18ig", bands: ["30m"], token: "secret-trusted-token" }),
    }),
    env
  );
  assert.equal(movedHb.status, 200);
  const movedBody = await movedHb.json();
  assert.notEqual(movedBody.throttled, true, "token-authenticated IP change must bypass 240s throttle");
  const ipHash = db.raw.prepare("SELECT last_ip_hash FROM skimmers WHERE callsign = 'W7TRST'").get().last_ip_hash;
  // Anchor simulated processPotaSpot timestamps safely away from the end of the UTC hour so
  // simSec..simSec + 310 never straddles an hourly rate-limit bucket (even at :55..:59).
  const simSec = nowSec % 3600 >= 3200 ? nowSec + (3600 - (nowSec % 3600)) + 60 : nowSec;
  db.raw.prepare("UPDATE skimmers SET last_seen_ts = ? WHERE callsign = 'W7TRST'").run(simSec);

  // M5: Headerless spot (ipHash === null) fails closed
  const rNoIp = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash: null,
    env,
    nowSec: simSec,
  });
  assert.equal(rNoIp.action, "rejected_untrusted_skimmer");

  // M2: Stale buffered spot (>180s old) rejected
  const rStale = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec - 300, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec: simSec,
  });
  assert.equal(rStale.action, "rejected_stale_spot");

  // M3: dry_run uses isolated keys so it does NOT block subsequent live spot
  const rDry = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec, tx_grid: "FN42gv", telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: { ...env, POTA_BRIDGE_MODE: "dry_run" },
    nowSec: simSec,
  });
  assert.equal(rDry.action, "dry_run");
  const dryLog = db.raw.prepare("SELECT detail FROM spot_bridge_log ORDER BY id DESC LIMIT 1").get();
  assert.match(dryLog.detail, /grid_dist_warn=/, "faraway grid should log grid_dist_warn");

  // Off mode: 0 work
  const rOff = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: { ...env, POTA_BRIDGE_MODE: "off" },
    nowSec: simSec,
  });
  assert.equal(rOff.action, "skipped_off");

  // Sink mode happy path + live not blocked by prior dry_run!
  const sinkEnv = { ...env, POTA_BRIDGE_MODE: "sink", POTA_BRIDGE_URL: "https://sink.example.com/hook?tok=supersecret" };
  const rSink = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: sinkEnv,
    nowSec: simSec,
  });
  assert.equal(rSink.action, "bridged_ok");
  assert.equal(mock.posts[0].url, "https://sink.example.com/hook?tok=supersecret");

  // H4: Non-QRT spot missing freq_hz MUST NOT inherit existing claim's last_freq_khz
  const rMissingFreq = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec + 70, telemetry: { mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec: simSec + 70,
  });
  assert.equal(rMissingFreq.action, "rejected_invalid_payload");

  // Cooldown boundary: 299s deduped, 300s allowed; QRT followed by re-spot at +60s
  const r299 = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec + 299, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec: simSec + 299,
  });
  assert.equal(r299.action, "deduped_multi_skimmer");

  const r300 = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec + 300, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec: simSec + 300,
  });
  assert.equal(r300.action, "bridged_ok");

  // M1: Global hourly cap (2/hr already reached) blocks K7NEXT and refunds K7NEXT's activator quota!
  const rGlobalCap = await processPotaSpot({
    spot: { tx_call: "K7NEXT", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: simSec + 310, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec: simSec + 310,
  });
  assert.equal(rGlobalCap.action, "rejected_rate_limit");
  const actRlRow = db.raw.prepare("SELECT count FROM rate_limits WHERE key = 'pota_act:K7NEXT'").get();
  assert.equal(actRlRow.count, 0, "global cap rejection must refund activator quota");

  // H5: GET /park malformed 200 HTML does NOT poison cache; 403 immediately trips circuit breaker
  const tNextHr = simSec + 4000;
  db.raw.prepare("UPDATE skimmers SET last_seen_ts = ? WHERE callsign = 'W7TRST'").run(tNextHr);
  mock.parkResponses["US-4444"] = { status: 200, rawBody: "<html>WAF challenge</html>" };
  const rHtml = await processPotaSpot({
    spot: { tx_call: "K7NEXT", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tNextHr, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 4444 } },
    ipHash,
    env: { ...env, POTA_MAX_GLOBAL_PER_HOUR: "20", POTA_MAX_PER_ACTIVATOR_PER_HOUR: "20", POTA_MAX_PARK_GETS_RX_PER_HOUR: "2" },
    nowSec: tNextHr,
  });
  assert.equal(rHtml.action, "upstream_error");
  assert.equal(db.raw.prepare("SELECT * FROM pota_park_cache WHERE reference = 'US-4444'").get(), undefined, "malformed 200 HTML must not poison park cache");

  // H1: Per-skimmer uncached park GET cap (2/hr: US-4444 was 1, US-4445 is 2, US-4446 blocked BEFORE hitting network!)
  mock.parkResponses["US-4445"] = { status: 404, body: null };
  const getsBefore = mock.parkGets.length;
  await processPotaSpot({
    spot: { tx_call: "K7NEXT", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tNextHr + 1, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 4445 } },
    ipHash,
    env: { ...env, POTA_MAX_GLOBAL_PER_HOUR: "20", POTA_MAX_PER_ACTIVATOR_PER_HOUR: "20", POTA_MAX_PARK_GETS_RX_PER_HOUR: "2" },
    nowSec: tNextHr + 1,
  });
  assert.equal(mock.parkGets.length, getsBefore + 1);
  const rParkCap = await processPotaSpot({
    spot: { tx_call: "K7NEXT", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tNextHr + 2, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 4446 } },
    ipHash,
    env: { ...env, POTA_MAX_GLOBAL_PER_HOUR: "20", POTA_MAX_PER_ACTIVATOR_PER_HOUR: "20", POTA_MAX_PARK_GETS_RX_PER_HOUR: "2" },
    nowSec: tNextHr + 2,
  });
  assert.equal(rParkCap.action, "rejected_rate_limit");
  assert.equal(mock.parkGets.length, getsBefore + 1, "park GET cap must block outbound GET");

  // H6 + M4: 3x 500 trips breaker, raw response body never exposed on /api/v1/bridge/stats, half-open recovery & re-trip
  db.raw.prepare("DELETE FROM bridge_state").run();
  const hiEnv = { ...env, POTA_MAX_GLOBAL_PER_HOUR: "50", POTA_MAX_PER_ACTIVATOR_PER_HOUR: "50", POTA_BRIDGE_MODE: "sink", POTA_BRIDGE_URL: "https://sink.example.com/tok=SECRET999" };
  mock.postHandler = () => new Response("internal_secret_leak_xyz", { status: 500 });
  for (let i = 0; i < 3; i++) {
    const r500 = await processPotaSpot({
      spot: { tx_call: `W7ER${String.fromCharCode(65 + i)}`, rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tNextHr + 10 + i, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
      ipHash,
      env: hiEnv,
      nowSec: tNextHr + 10 + i,
    });
    assert.equal(r500.action, "upstream_error");
  }
  const cbRow = db.raw.prepare("SELECT consecutive_errors, open_until_ts, last_error FROM bridge_state WHERE bridge = 'pota'").get();
  assert.equal(cbRow.consecutive_errors, 3);
  assert.ok(cbRow.open_until_ts > tNextHr + 12);
  assert.doesNotMatch(cbRow.last_error, /internal_secret_leak_xyz|SECRET999/);

  // Half-open expiry after cooldown: failing probe immediately re-trips; succeeding probe resets to 0
  const tAfterCb = cbRow.open_until_ts + 1;
  db.raw.prepare("UPDATE skimmers SET last_seen_ts = ? WHERE callsign = 'W7TRST'").run(tAfterCb);
  const rProbeFail = await processPotaSpot({
    spot: { tx_call: "W7PRA", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tAfterCb, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: hiEnv,
    nowSec: tAfterCb,
  });
  assert.equal(rProbeFail.action, "upstream_error");
  const cbRow2 = db.raw.prepare("SELECT open_until_ts FROM bridge_state WHERE bridge = 'pota'").get();
  assert.ok(cbRow2.open_until_ts >= tAfterCb + 900, "failed half-open probe must immediately re-trip breaker");

  const tRecover = cbRow2.open_until_ts + 1;
  db.raw.prepare("UPDATE skimmers SET last_seen_ts = ? WHERE callsign = 'W7TRST'").run(tRecover);
  mock.postHandler = () => new Response(JSON.stringify({ spotId: 77777 }), { status: 200 });
  const rRecover = await processPotaSpot({
    spot: { tx_call: "W7PRB", rx_call: "W7TRST", tier: "OHFD30", snr_db: -15, ts: tRecover, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: hiEnv,
    nowSec: tRecover,
  });
  assert.equal(rRecover.action, "bridged_ok");
  assert.equal(db.raw.prepare("SELECT consecutive_errors FROM bridge_state WHERE bridge = 'pota'").get().consecutive_errors, 0);

  // Cron pruning cleans expired bridge log, claims, and park cache
  db.raw.prepare("INSERT INTO spot_bridge_log (ts, bridge, bridge_mode, tx_call, rx_call, reference, outcome) VALUES (1000, 'pota', 'live', 'W1AW', 'W7TRST', 'US-3186', 'bridged_ok')").run();
  db.raw.prepare("INSERT INTO spot_bridge_claims (claim_key, bridge, activator, reference, last_freq_khz, last_mode, last_op_mode, first_ts, last_ts) VALUES ('pota|OLD|US-1', 'pota', 'OLD', 'US-1', '14062', 'CW', 'CW', 1000, 1000)").run();
  db.raw.prepare("INSERT INTO pota_park_cache (reference, exists_in_pota, active, fetched_ts) VALUES ('US-OLD', 1, 1, 1000)").run();
  await worker.scheduled({}, env);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_bridge_log WHERE ts = 1000").get().c, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_bridge_claims WHERE claim_key = 'pota|OLD|US-1'").get().c, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM pota_park_cache WHERE reference = 'US-OLD'").get().c, 0);
});

test("POTA bridge Grok review hardening: H1 NULL last_ip_hash, M3 400/422 half-open, M4 dormant token claim, L2 strict 200, L4 XFF-only", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [], parkResponses: {} };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_CB_ERROR_THRESHOLD: "3",
    POTA_CB_COOLDOWN_SEC: "900",
    FETCH_FN: makeMockPotaFetch(mock),
  };
  const nowSec = Math.floor(Date.now() / 1000);

  // H1: Online legacy row with NULL last_ip_hash REJECTS BOTH token AND tokenless takeover (403)!
  await registerSkimmer(env, "K7NULL", "198.51.100.1");
  db.raw
    .prepare("UPDATE skimmers SET last_ip_hash = NULL, first_seen_ts = ?, band_ts_json = '{}' WHERE callsign = 'K7NULL'")
    .run(nowSec - 86400);

  const claimNullAttempt = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify({ callsign: "K7NULL", grid: "EM18ig", bands: ["30m"], token: "steal-null-row" }),
    }),
    env
  );
  assert.equal(claimNullAttempt.status, 403, "online NULL last_ip_hash row must reject token claim (H1)");

  const tokenlessOnlineNull = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify({ callsign: "K7NULL", grid: "EM18ig", bands: ["30m"] }),
    }),
    env
  );
  assert.equal(tokenlessOnlineNull.status, 403, "online NULL last_ip_hash row must reject tokenless takeover (H1)");

  // Once dormant (>60m offline), tokenless heartbeat fills IP & resets first_seen_ts,
  // AND immediate 2-step follow-up token claim is REJECTED (403) because <24h established (M4)!
  db.raw
    .prepare("UPDATE skimmers SET last_seen_ts = ?, band_ts_json = '{}' WHERE callsign = 'K7NULL'")
    .run(nowSec - 5000);

  const dormantClaim1 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.88" },
      body: JSON.stringify({ callsign: "K7NULL", grid: "EM18ig", bands: ["20m"], token: "hijack-dormant" }),
    }),
    env
  );
  assert.equal(dormantClaim1.status, 403, "1-step dormant token claim from new IP rejected (M4)");

  const fillDormant = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.88" },
      body: JSON.stringify({ callsign: "K7NULL", grid: "EM18ig", bands: ["20m"] }),
    }),
    env
  );
  assert.equal(fillDormant.status, 200);
  const nullRow = db.raw.prepare("SELECT first_seen_ts, last_ip_hash, token_hash FROM skimmers WHERE callsign = 'K7NULL'").get();
  assert.ok(nullRow.first_seen_ts >= nowSec - 2, "dormant IP fill must reset first_seen_ts (H1)");
  assert.equal(nullRow.token_hash, null);

  // 2-step follow-up token claim from the new IP is ALSO rejected (403) because <24h on that IP!
  const twoStepClaim = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.88" },
      body: JSON.stringify({ callsign: "K7NULL", grid: "EM18ig", bands: ["30m"], token: "two-step-hijack" }),
    }),
    env
  );
  assert.equal(twoStepClaim.status, 403, "2-step dormant token claim must be rejected (<24h on IP) (M4)");

  // Attacker immediately trying to bridge on K7NULL is blocked by 1800s age floor!
  const rNullBridge = await processPotaSpot({
    spot: { tx_call: "NT7S/P", rx_call: "K7NULL", tier: "OHFD30", snr_db: -12, ts: nowSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash: nullRow.last_ip_hash,
    env,
    nowSec,
  });
  assert.equal(rNullBridge.action, "rejected_untrusted_skimmer");

  // L4: Spot with ONLY X-Forwarded-For (no CF-Connecting-IP) fails closed
  await registerSkimmer(env, "K7CFIP", "198.51.100.77");
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'K7CFIP'").run(nowSec - 3600);
  const xffSpot = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.77" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7CFIP",
        rx_grid: "EM18ig",
        freq_hz: 14087600,
        snr_db: -15,
      }),
    }),
    env
  );
  assert.equal(xffSpot.status, 201);
  assert.equal(mock.posts.length, 0, "X-Forwarded-For without CF-Connecting-IP must fail closed (L4)");

  // L2: Strict 200 park JSON shape (empty {} or mismatched ref or missing active MUST NOT poison cache)
  const ipHash = db.raw.prepare("SELECT last_ip_hash FROM skimmers WHERE callsign = 'K7CFIP'").get().last_ip_hash;
  mock.parkResponses["US-5551"] = { status: 200, body: {} };
  mock.parkResponses["US-5552"] = { status: 200, body: { reference: "US-9999", name: "Wrong", active: 1 } };
  mock.parkResponses["US-5553"] = { status: 200, body: { reference: "US-5553", name: "MissingActive" } };
  for (const num of [5551, 5552, 5553]) {
    const rBadPark = await processPotaSpot({
      spot: { tx_call: "NT7S/P", rx_call: "K7CFIP", tier: "OHFD30", snr_db: -12, ts: nowSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: num } },
      ipHash,
      env: { ...env, POTA_CB_ERROR_THRESHOLD: "10" },
      nowSec,
    });
    assert.equal(rBadPark.action, "upstream_error");
    assert.equal(
      db.raw.prepare("SELECT * FROM pota_park_cache WHERE reference = ?").get(`US-${num}`),
      undefined,
      `weak 200 body for US-${num} must not poison pota_park_cache (L2)`
    );
  }

  // M3: Half-open probe getting POST 400 or 422 MUST re-open breaker for full cbCooldownSec (900s)
  db.raw.prepare("DELETE FROM bridge_state").run();
  db.raw
    .prepare("INSERT INTO bridge_state (bridge, consecutive_errors, open_until_ts, last_error, updated_ts) VALUES ('pota', 3, ?, 'post_http_429', ?)")
    .run(nowSec - 1, nowSec - 901);
  mock.postHandler = () => new Response("Unprocessable Entity", { status: 422 });
  const rProbe422 = await processPotaSpot({
    spot: { tx_call: "W7PRBE", rx_call: "K7CFIP", tier: "OHFD30", snr_db: -12, ts: nowSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env,
    nowSec,
  });
  assert.equal(rProbe422.action, "upstream_error");
  const cbAfter422 = db.raw.prepare("SELECT open_until_ts FROM bridge_state WHERE bridge = 'pota'").get();
  assert.ok(cbAfter422.open_until_ts >= nowSec + 900, "half-open probe 422 must re-open breaker for full cooldown (M3)");

  // Verify redirect: "error" is enforced on outbound fetch (M6)
  let capturedRedirect = null;
  const redirEnv = {
    ...env,
    POTA_BRIDGE_MODE: "sink",
    POTA_BRIDGE_URL: "https://sink.example.com/pota",
    FETCH_FN: async (url, opts) => {
      capturedRedirect = opts?.redirect;
      return new Response(JSON.stringify({ spotId: 1 }), { status: 200 });
    },
  };
  db.raw.prepare("DELETE FROM bridge_state").run();
  const rRedirCheck = await processPotaSpot({
    spot: { tx_call: "W7REDR", rx_call: "K7CFIP", tier: "OHFD30", snr_db: -12, ts: nowSec, telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 } },
    ipHash,
    env: redirEnv,
    nowSec,
  });
  assert.equal(rRedirCheck.action, "bridged_ok");
  assert.equal(capturedRedirect, "error", "bridge fetch must pass redirect: 'error' (M6)");
});

test("Dual-stack IPv6 /64 normalization, dual-family hashes, and cryptographic spot token auth", async () => {
  // 1. Unit tests for normalizeClientIp
  assert.deepEqual(normalizeClientIp("198.51.100.10"), { family: "v4", normalized: "198.51.100.10", raw: "198.51.100.10" });
  assert.deepEqual(normalizeClientIp("::ffff:198.51.100.10"), { family: "v4", normalized: "198.51.100.10", raw: "::ffff:198.51.100.10" });
  const v6a = normalizeClientIp("2001:db8:85a3:1:1111:2222:3333:4444");
  const v6b = normalizeClientIp("2001:0DB8:85A3:0001:aaaa:bbbb:cccc:dddd");
  const v6other = normalizeClientIp("2001:db8:85a3:2::1");
  assert.equal(v6a.family, "v6");
  assert.equal(v6a.normalized, "2001:0db8:85a3:0001::/64");
  assert.equal(v6a.normalized, v6b.normalized, "rotating IPv6 privacy addresses in same /64 must match");
  assert.notEqual(v6a.normalized, v6other.normalized, "different /64 prefixes must not match");
  assert.equal(normalizeClientIp("not-an-ip"), null);

  const db = createMockD1();
  const mock = { parkGets: [], posts: [] };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "0",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  // 2. IPv6 privacy address rotation: heartbeat from v6a, spot from v6b (same /64) -> MUST PASS!
  await registerSkimmer(env, "K7VSX", "2001:db8:85a3:1:1111:2222:3333:4444");
  const rSame64 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "2001:db8:85a3:1:aaaa:bbbb:cccc:dddd" },
      body: JSON.stringify({
        tx_call: "NT7S/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7VSX",
        rx_grid: "CN85kb",
        freq_hz: 7046600,
        snr_db: 5.0,
      }),
    }),
    env
  );
  assert.equal(rSame64.status, 201);
  assert.equal(mock.posts.length, 1, "IPv6 RFC 4941 rotation in same /64 must pass Gate 2");

  // Spot from a different /64 -> MUST BE REJECTED!
  await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "2001:db8:85a3:99::1" },
      body: JSON.stringify({
        tx_call: "W1AW/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7VSX",
        rx_grid: "CN85kb",
        freq_hz: 7046600,
        snr_db: 5.0,
      }),
    }),
    env
  );
  assert.equal(mock.posts.length, 1, "different /64 prefix must fail Gate 2");

  // 3. Dual-stack claimed skimmer preserves BOTH v4 and v6 hashes, AND spot token auth works from ANY IP!
  const hbV4 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.40" },
      body: JSON.stringify({ callsign: "K7DUAL", grid: "CN85kb", bands: ["40m"], token: "dual-stack-secret-123" }),
    }),
    env
  );
  assert.equal(hbV4.status, 200);
  const hbV6 = await worker.fetch(
    new Request("https://ohfd.org/api/v1/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "2001:db8:cafe:1::55" },
      body: JSON.stringify({ callsign: "K7DUAL", grid: "CN85kb", bands: ["40m"], token: "dual-stack-secret-123" }),
    }),
    env
  );
  assert.equal(hbV6.status, 200);

  // Spot arriving over original IPv4 still matches last_ipv4_hash even after IPv6 heartbeat!
  await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.40" },
      body: JSON.stringify({
        tx_call: "K7VTX/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7DUAL",
        rx_grid: "CN85kb",
        freq_hz: 7046600,
        snr_db: 2.0,
      }),
    }),
    env
  );
  assert.equal(mock.posts.length, 2, "dual-stack skimmer must still match IPv4 after IPv6 heartbeat");

  // Spot with valid token succeeds from a completely different CGNAT/roaming IP, and wrong token is rejected!
  await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.222" },
      body: JSON.stringify({
        tx_call: "K7BADT/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7DUAL",
        rx_grid: "CN85kb",
        freq_hz: 7046600,
        snr_db: 2.0,
        token: "wrong-secret-token",
      }),
    }),
    env
  );
  assert.equal(mock.posts.length, 2, "invalid spot token must fail Gate 2");

  await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.222" },
      body: JSON.stringify({
        tx_call: "K7TOKT/P",
        tier: "OHFD30",
        schema_id: 5,
        telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
        rx_call: "K7DUAL",
        rx_grid: "CN85kb",
        freq_hz: 7046600,
        snr_db: 2.0,
        token: "dual-stack-secret-123",
      }),
    }),
    env
  );
  assert.equal(mock.posts.length, 3, "valid spot token must pass Gate 2 from any IP");
  const statsStr = await (await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), env)).text();
  assert.doesNotMatch(statsStr, /dual-stack-secret-123/, "spot token must never leak to bridge stats");
});

test("PWA TX gain, ALC calibration tone, and RX listener helpers", () => {
  assert.ok(Math.abs(dbToLinearGain(0) - 0.95) < 1e-6);
  assert.ok(Math.abs(dbToLinearGain(-6) - Math.pow(10, -6 / 20)) < 1e-6);
  assert.ok(Math.abs(dbToLinearGain(-12) - Math.pow(10, -12 / 20)) < 1e-6);
  assert.ok(dbToLinearGain(-24) < dbToLinearGain(-12));
  // M3 regression: empty string / null must default to -12 dB, NOT 0 dB full scale
  assert.ok(Math.abs(dbToLinearGain("") - dbToLinearGain(-12)) < 1e-6);
  assert.ok(Math.abs(dbToLinearGain(null) - dbToLinearGain(-12)) < 1e-6);
  assert.ok(Math.abs(dbToLinearGain(undefined) - dbToLinearGain(-12)) < 1e-6);

  const tone = generateCalibrationTone(2575, 2.0, 48000, 0.5);
  assert.equal(tone.length, 96000);
  assert.ok(Math.abs(tone[0]) < 1e-6, "start of ALC tone must be zero-tapered");
  assert.ok(Math.abs(tone[tone.length - 1]) < 1e-6, "end of ALC tone must be zero-tapered");
  const mid = measureAudioLevel(tone.subarray(24000, 72000));
  assert.ok(mid.peakDb > -6.5 && mid.peakDb < -5.5, `expected ~-6 dBFS peak, got ${mid.peakDb}`);
  assert.equal(mid.clipping, false);

  const hot = new Float32Array([0.95, -0.96, 0.5, -0.4]);
  assert.equal(measureAudioLevel(hot).clipping, true);
  // M2 regression: NaN / Infinity samples must never poison measureAudioLevel
  const dirty = new Float32Array([NaN, Infinity, -Infinity, 0.25, -0.25]);
  const dirtyLvl = measureAudioLevel(dirty);
  assert.ok(Number.isFinite(dirtyLvl.rmsDb) && Number.isFinite(dirtyLvl.peakDb));
  assert.equal(dirtyLvl.clipping, false);

  assert.equal(normalizeTargetMatchCall("NT7S/P"), "NT7S");
  assert.equal(normalizeTargetMatchCall("nt7s-7"), "NT7S");
  assert.equal(normalizeTargetMatchCall("VE7/NT7S-2"), "NT7S");
  assert.equal(normalizeTargetMatchCall("W1AW/QRP"), "W1AW");
  // L1 regression: 3-char callsigns with CEPT prefix or portable modifiers / SSID
  assert.equal(normalizeTargetMatchCall("HB9/K1A"), "K1A");
  assert.equal(normalizeTargetMatchCall("VP2E/W1A"), "W1A");
  assert.equal(normalizeTargetMatchCall("K7A/POTA"), "K7A");
  assert.equal(normalizeTargetMatchCall("NT7S-7/P"), "NT7S");

  // L3 regression: negative/invalid sample rate must safely default to 48 kHz
  const badRs = new StreamingResampler48k(-48000);
  assert.equal(badRs.inRate, 48000);
  assert.equal(badRs.process(new Float32Array([0.1, NaN, 0.2])).every(Number.isFinite), true);

  const fakeAck = {
    schema: 7,
    tier: "OHFD30",
    full_callsign: "K7GW",
    snr_db: -11.5,
    audio_hz: 2575,
    payload: { kind: "page_ack", target_call: "NT7S", reason: 4, reason_label: "SPOT_OK" },
  };
  const m1 = classifyAckForStation(fakeAck, "NT7S/P");
  assert.ok(m1 && m1.kind === "ok" && m1.reasonLabel === "SPOT_OK");
  assert.equal(classifyAckForStation(fakeAck, "W1AW"), null);

  const dedupe = makeDecodeDeduper(60_000);
  const f = { tier: "OHFD30", full_callsign: "K7GW", seq: 0, schema: 7, summary: "ACK" };
  assert.equal(dedupe([f], 1000).length, 1);
  assert.equal(dedupe([f], 20_000).length, 0);
  assert.equal(dedupe([f], 70_000).length, 1);

  const rs = new StreamingResampler48k(44100);
  const in44 = new Float32Array(44100);
  for (let i = 0; i < in44.length; i++) in44[i] = Math.sin((2 * Math.PI * 1000 * i) / 44100);
  let outTotal = 0;
  for (let off = 0; off < in44.length; off += 2048) {
    outTotal += rs.process(in44.subarray(off, Math.min(off + 2048, in44.length))).length;
  }
  assert.ok(Math.abs(outTotal - 48000) <= 4, `expected ~48000 resampled samples, got ${outTotal}`);
});

test("WASM TX->RX end-to-end round-trip: Schema 7.0 SPOT_OK (-12 dB AWGN), 1500 Hz @ 44.1 kHz, and 2500 Hz narrow SPOT_REJECTED", async () => {
  const encBytes = readFileSync(new URL("../public/tx/ohfd_encode.wasm", import.meta.url));
  const decBytes = readFileSync(new URL("../public/tx/ohfd_decode.wasm", import.meta.url));
  const enc = await loadOhfdWasm(encBytes);
  const dec = await loadOhfdDecoderWasm(decBytes);

  function pushInChunks(samples, sampleRate, chunkSize = 2048) {
    let last = null;
    for (let off = 0; off < samples.length; off += chunkSize) {
      last = dec.pushAudio(samples.subarray(off, Math.min(off + chunkSize, samples.length)), sampleRate);
    }
    return last;
  }

  // A) Standard 2600 Hz center (2500-2700 Hz), -12 dB AWGN SNR, Schema 7.0 SPOT_OK
  dec.init({ centerHz: 2600, tiersMask: 1, osdOrder: 2 });
  const ackOkFrame = enc.encodeFrame({
    tier: 0,
    callsign: "K7GW",
    ssid: 0,
    grid: "CN85kc",
    powerDbm: 37,
    seq: 1,
    schema: 7,
    payload: { subId: 0, targetCall: "NT7S", reason: 4 },
  });
  const ackOkPcm = modulateOhfdAudio(ackOkFrame.symbols, 0, {
    sampleRate: 48000,
    tone0Hz: 2575,
    amplitude: 0.35,
    snr2500Db: -12,
    leadSec: 0.8,
    trailSec: 0.8,
  });
  const statsA = pushInChunks(ackOkPcm, 48000);
  assert.ok(statsA.bufferedSec >= 28.0, `expected >= 28s buffered, got ${statsA.bufferedSec}`);

  const spec = dec.computeSpectrum();
  assert.equal(spec.length, 128, "spectrum should have 128 bins over 400 Hz span");
  assert.ok(spec.every((v) => Number.isFinite(v)), "all spectrum bins must be finite dB");

  const t0 = performance.now();
  const decodedA = dec.decode();
  const sweepMs = performance.now() - t0;
  assert.ok(decodedA.length >= 1, `expected >= 1 decoded frame at -12 dB SNR, got ${decodedA.length}`);
  const fA = decodedA[0];
  assert.equal(fA.full_callsign, "K7GW");
  assert.equal(fA.schema, 7);
  assert.equal(fA.payload?.kind, "page_ack");
  assert.equal(fA.payload?.target_call, "NT7S");
  assert.equal(fA.payload?.reason, 4);
  assert.equal(fA.payload?.reason_label, "SPOT_OK");
  const classifiedA = classifyAckForStation(fA, "NT7S/P");
  assert.ok(classifiedA && classifiedA.kind === "ok");
  assert.ok(sweepMs < 10_000, `WASM decode sweep unexpectedly slow: ${sweepMs.toFixed(0)} ms`);

  // B) Mid-band 1500 Hz center + 44100 Hz input sample rate (iOS/Android resampling), Schema 5 Self-Spot
  dec.init({ centerHz: 1500, tiersMask: 1, osdOrder: 2 });
  const spotFrame = enc.encodeFrame({
    tier: 0,
    callsign: "NT7S/P",
    ssid: 0,
    grid: "CN85kc",
    powerDbm: 37,
    seq: 2,
    schema: 5,
    payload: { freqHz: 14062300, mode: 0, activity: "US-3186" },
  });
  const spotPcm44k = modulateOhfdAudio(spotFrame.symbols, 0, {
    sampleRate: 44100,
    tone0Hz: 1475,
    amplitude: 0.4,
    leadSec: 0.8,
    trailSec: 0.8,
  });
  pushInChunks(spotPcm44k, 44100);
  const decodedB = dec.decode();
  assert.ok(decodedB.length >= 1, "expected 44.1 kHz resampled 1500 Hz Schema 5 frame to decode");
  assert.equal(decodedB[0].full_callsign, "NT7S/P");
  assert.equal(decodedB[0].schema, 5);
  assert.match(decodedB[0].summary, /US-3186/);
  assert.match(decodedB[0].summary, /14\.0623/);

  // C) Narrow 2500 Hz center (2400-2600 Hz preset), Schema 7.0 SPOT_REJECTED
  dec.init({ centerHz: 2500, tiersMask: 1, osdOrder: 2 });
  const rejFrame = enc.encodeFrame({
    tier: 0,
    callsign: "K7GW",
    ssid: 0,
    grid: "CN85kc",
    powerDbm: 37,
    seq: 3,
    schema: 7,
    payload: { subId: 0, targetCall: "NT7S", reason: 5 },
  });
  const rejPcm = modulateOhfdAudio(rejFrame.symbols, 0, {
    sampleRate: 48000,
    tone0Hz: 2475,
    amplitude: 0.4,
    leadSec: 0.8,
    trailSec: 0.8,
  });
  pushInChunks(rejPcm, 48000);
  // M4 regression: empty pushAudio chunk must preserve bufferedSec, not reset to 0
  const emptyStats = dec.pushAudio(new Float32Array(0), 48000);
  assert.ok(emptyStats.bufferedSec >= 28.0, `empty pushAudio reset bufferedSec to ${emptyStats.bufferedSec}`);
  // M2 regression: NaN/Infinity injected into WASM decoder must never poison spectrum bins
  dec.pushAudio(new Float32Array([NaN, Infinity, -Infinity, 0.1, -0.1, 0.0]), 48000);
  const specAfterNan = dec.computeSpectrum();
  assert.equal(specAfterNan.length, 128);
  assert.ok(specAfterNan.every((v) => Number.isFinite(v)), "spectrum bins poisoned by NaN/Infinity");
  const decodedC = dec.decode();
  assert.ok(decodedC.length >= 1, "expected 2500 Hz narrow-window SPOT_REJECTED frame to decode");
  const classifiedC = classifyAckForStation(decodedC[0], "NT7S");
  assert.ok(classifiedC && classifiedC.kind === "rejected" && classifiedC.reasonLabel === "SPOT_REJECTED");
});

test("PWA offline service worker precaches RX decoder assets and Worker serves proper MIME + CSP", async () => {
  const swText = readFileSync(new URL("../public/tx/sw.js", import.meta.url), "utf8");
  for (const asset of ["./ohfd_decode.wasm", "./ohfd-rx.js", "./ohfd-rx-worker.js", "./ohfd-mic-worklet.js"]) {
    assert.ok(swText.includes(asset), `sw.js must precache ${asset}`);
  }
  const htmlText = readFileSync(new URL("../public/tx/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(htmlText, /JTEncode v1\.6\.0/, "stale JTEncode v1.6.0 text should be updated to v1.7.0");

  const env = {
    ...createEnv(createMockD1()),
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/tx/" || p === "/tx/index.html") {
          return new Response(htmlText, { status: 200, headers: { "Content-Type": "text/html" } });
        }
        return new Response("ok", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      },
    },
  };

  const htmlResp = await worker.fetch(new Request("https://ohfd.org/tx/"), env);
  const csp = htmlResp.headers.get("Content-Security-Policy") || "";
  assert.match(csp, /'wasm-unsafe-eval'/);
  assert.match(csp, /worker-src 'self'/);

  const wasmResp = await worker.fetch(new Request("https://ohfd.org/tx/ohfd_decode.wasm"), env);
  assert.equal(wasmResp.headers.get("Content-Type"), "application/wasm");

  const workerResp = await worker.fetch(new Request("https://ohfd.org/tx/ohfd-rx-worker.js"), env);
  assert.equal(workerResp.headers.get("Content-Type"), "application/javascript; charset=utf-8");

  const workletResp = await worker.fetch(new Request("https://ohfd.org/tx/ohfd-mic-worklet.js"), env);
  assert.equal(workletResp.headers.get("Content-Type"), "application/javascript; charset=utf-8");
});

test("Closed-loop Spot-ACK queue: auth, hearing priority, atomic lease, failure handoff, stats & pruning", async () => {
  assert.equal(normalizeAckTargetCall("NT7S/P"), "NT7S");
  assert.equal(normalizeAckTargetCall("ve7/nt7s/p"), "NT7S");
  assert.equal(normalizeAckTargetCall("K7TEST-7"), "K7TEST");
  assert.equal(normalizeAckTargetCall("TOOLONG7"), null);
  assert.equal(normalizeAckTargetCall("NODIGIT"), null);

  const db = createMockD1();
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "0",
    ACK_MIN_GATEWAY_AGE_SEC: "0",
    POTA_FORCE_TEST_PARK: "0",
  };

  const tokA = "gw-token-alpha-secret-0001";
  const tokB = "gw-token-bravo-secret-0002";

  // Register two claimed TX gateways (NT7S and K7GW) plus one unclaimed skimmer (W7NOA)
  for (const [call, tok, ip] of [
    ["NT7S", tokA, "198.51.100.10"],
    ["K7GW", tokB, "198.51.100.20"],
    ["W7NOA", null, "198.51.100.30"],
  ]) {
    const hbBody = { callsign: call, grid: "CN85kc", bands: ["20m", "40m"], software: "ohf-modemd 0.7.1" };
    if (tok) hbBody.token = tok;
    const r = await worker.fetch(
      new Request("https://ohfd.org/api/v1/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
        body: JSON.stringify(hbBody),
      }),
      env
    );
    assert.equal(r.status, 200);
  }

  // Mock POTA upstream: US-3186 active + POST /spot -> 200; US-99999 -> 404
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/park/US-3186")) {
      return new Response(
        JSON.stringify({ reference: "US-3186", name: "Test Park", active: 1, grid6: "CN85kc", latitude: 45.1, longitude: -123.2 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.endsWith("/park/US-65000")) {
      return new Response("Not Found", { status: 404 });
    }
    if (u.endsWith("/spot") && init?.method === "POST") {
      return new Response(JSON.stringify({ spotId: 77701 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const nowIso = new Date(Date.now()).toISOString();

    // 1) dry_run mode MUST NOT enqueue any ACK
    const dryEnv = { ...env, POTA_BRIDGE_MODE: "dry_run" };
    const drySpot = await worker.fetch(
      new Request("https://ohfd.org/api/v1/spot", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({
          tx_call: "W7DRY/P",
          tx_ssid: 0,
          tx_grid: "CN85kc",
          tier: "OHFD30",
          schema_id: 5,
          telemetry: { freq_hz: 14062300, band: "20m", mode: "CW", activity: "US-3186" },
          rx_call: "NT7S",
          rx_grid: "CN85kc",
          freq_hz: 14087600,
          snr_db: -14.0,
          ts_utc: nowIso,
          token: tokA,
        }),
      }),
      dryEnv
    );
    assert.equal(drySpot.status, 201);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_ack_queue").get().c, 0);

    // 2) Live bridged_ok -> enqueues SPOT_OK (reason=4), target_call normalized to "W1AW"
    const okSpot = await worker.fetch(
      new Request("https://ohfd.org/api/v1/spot", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({
          tx_call: "W1AW/P",
          tx_ssid: 0,
          tx_grid: "CN85kc",
          tier: "OHFD30",
          schema_id: 5,
          telemetry: { freq_hz: 14062300, band: "20m", mode: "CW", activity: "US-3186" },
          rx_call: "NT7S",
          rx_grid: "CN85kc",
          freq_hz: 14087600,
          snr_db: -12.0,
          ts_utc: nowIso,
          token: tokA,
        }),
      }),
      env
    );
    assert.equal(okSpot.status, 201);

    // 3) Live invalid park -> enqueues SPOT_REJECTED (reason=5) for K7BAD
    const badParkSpot = await worker.fetch(
      new Request("https://ohfd.org/api/v1/spot", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({
          tx_call: "K7BAD/P",
          tx_ssid: 0,
          tx_grid: "CN85kc",
          tier: "OHFD30",
          schema_id: 5,
          telemetry: { freq_hz: 14062300, band: "20m", mode: "CW", activity: "US-65000" },
          rx_call: "NT7S",
          rx_grid: "CN85kc",
          freq_hz: 14087600,
          snr_db: -15.0,
          ts_utc: nowIso,
          token: tokA,
        }),
      }),
      env
    );
    assert.equal(badParkSpot.status, 201);

    const rows = db.raw.prepare("SELECT * FROM spot_ack_queue ORDER BY id ASC").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].target_call, "W1AW");
    assert.equal(rows[0].reason, ACK_REASON_SPOT_OK);
    assert.equal(rows[1].target_call, "K7BAD");
    assert.equal(rows[1].reason, ACK_REASON_SPOT_REJECTED);

    // 4) Auth enforcement on /api/v1/ack/claim
    const unauth = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callsign: "W7NOA", token: "fake-token-12345678", band: "20m" }),
      }),
      env
    );
    assert.equal(unauth.status, 403);

    const badTok = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callsign: "NT7S", token: "wrong-token-12345678", band: "20m" }),
      }),
      env
    );
    assert.equal(badTok.status, 403);

    // 5) Hearing-skimmer priority: within 10 s, K7GW (not rx_call_best) gets ack: null on 20m
    const earlyB = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(earlyB.ok, true);
    assert.equal(earlyB.ack, null);

    // 6) NT7S (rx_call_best) on wrong band (40m) gets ack: null; clear rate-limit bucket & claim on 20m -> wins row 0!
    const wrongBand = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "40m" }),
        }),
        env
      )
    ).json();
    assert.equal(wrongBand.ack, null);

    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const claimA = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(claimA.ok, true);
    assert.equal(claimA.ack.target_call, "W1AW");
    assert.equal(claimA.ack.reason, 4);
    assert.equal(claimA.ack.reason_label, "SPOT_OK");

    // 7) Active-lease cap: NT7S cannot claim row 1 while still holding row 0
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const secondA = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(secondA.ack, null);
    assert.equal(secondA.throttled, "active_lease_exists");

    // 8) Wrong gateway cannot complete NT7S's lease (409)
    const stealComplete = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callsign: "K7GW", token: tokB, ack_id: claimA.ack.id, outcome: "sent" }),
      }),
      env
    );
    assert.equal(stealComplete.status, 409);

    // 9) Pre-TX skip handoff: NT7S reports outcome="skipped" (never keyed) -> returns to pending with last_failed_by="NT7S"
    const skipA = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, ack_id: claimA.ack.id, outcome: "skipped", detail: "tx_hold" }),
        }),
        env
      )
    ).json();
    assert.equal(skipA.ok, true);
    assert.equal(skipA.status, "pending");

    // Age created_ts by 15s so K7GW is eligible; concurrent claims from NT7S and K7GW:
    // NT7S skips row 0 (last_failed_by="NT7S") and takes row 1, while K7GW rescues row 0!
    db.raw.prepare("UPDATE spot_ack_queue SET created_ts = created_ts - 15").run();
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const [rescueB, nextA] = await Promise.all([
      worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, band: "20m" }),
        }),
        env
      ).then((r) => r.json()),
      worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      ).then((r) => r.json()),
    ]);
    assert.equal(rescueB.ack.id, rows[0].id);
    assert.equal(rescueB.ack.target_call, "W1AW");
    assert.equal(nextA.ack.id, rows[1].id);
    assert.equal(nextA.ack.target_call, "K7BAD");
    assert.equal(nextA.ack.reason, 5);

    // 10) Both complete as "sent" -> stats reflect sent_24h=2, zero secrets leaked
    const sentB = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, ack_id: rescueB.ack.id, outcome: "sent" }),
        }),
        env
      )
    ).json();
    assert.equal(sentB.status, "sent");

    const sentA = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, ack_id: nextA.ack.id, outcome: "sent" }),
        }),
        env
      )
    ).json();
    assert.equal(sentA.status, "sent");

    const statsText = await (
      await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), env)
    ).text();
    assert.ok(!statsText.includes(tokA) && !statsText.includes(tokB), "stats must never leak gateway tokens");
    const stats = JSON.parse(statsText);
    assert.equal(stats.bridges.ack_queue.sent_24h, 2);
    assert.equal(stats.bridges.ack_queue.pending, 0);

    // 11) Cron pruning removes rows older than 7 days
    db.raw.prepare("UPDATE spot_ack_queue SET created_ts = created_ts - 8 * 86400 WHERE id = ?").run(rows[0].id);
    await worker.scheduled({}, env);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_ack_queue").get().c, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Spot-ACK review hardening: H1 dry_run/sink isolation, H2 reject-flood cap & OK priority, H3 Sybil/band checks, M1 IP cap & M3 attempt limit", async () => {
  const db = createMockD1();
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "0",
    POTA_FORCE_TEST_PARK: "0",
    ACK_MIN_GATEWAY_AGE_SEC: "1800",
    ACK_MAX_ENQ_REJECT_GLOBAL_PER_HOUR: "2",
  };
  const tokA = "gw-hard-alpha-token-0001";
  const tokB = "gw-hard-bravo-token-0002";
  const tokSybil = "gw-hard-sybil-token-0003";

  for (const [call, tok, bands, ip] of [
    ["NT7S", tokA, ["20m"], "198.51.100.11"],
    ["K7GW", tokB, ["20m"], "198.51.100.12"],
    ["W7SYBL", tokSybil, ["20m", "40m"], "198.51.100.13"],
  ]) {
    const r = await worker.fetch(
      new Request("https://ohfd.org/api/v1/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
        body: JSON.stringify({ callsign: call, grid: "CN85kc", bands, software: "ohf-modemd 0.7.1", token: tok }),
      }),
      env
    );
    assert.equal(r.status, 200);
  }
  // Age NT7S and K7GW past 1800s floor; leave W7SYBL brand-new
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = first_seen_ts - 3600 WHERE callsign IN ('NT7S', 'K7GW')").run();

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/park/US-3186")) {
      return new Response(
        JSON.stringify({ reference: "US-3186", name: "Test Park", active: 1, grid6: "CN85kc", latitude: 45.1, longitude: -123.2 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.endsWith("/park/US-65000")) {
      return new Response("Not Found", { status: 404 });
    }
    if ((u.endsWith("/spot") || u.endsWith("/sink")) && init?.method === "POST") {
      return new Response(JSON.stringify({ spotId: 88801 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const nowIso = new Date(Date.now()).toISOString();
    const postSpot = (call, ref, useEnv) =>
      worker.fetch(
        new Request("https://ohfd.org/api/v1/spot", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({
            tx_call: call,
            tx_ssid: 0,
            tx_grid: "CN85kc",
            tier: "OHFD30",
            schema_id: 5,
            telemetry: { freq_hz: 14062300, band: "20m", mode: "CW", activity: ref },
            rx_call: "NT7S",
            rx_grid: "CN85kc",
            freq_hz: 14087600,
            snr_db: -14.0,
            ts_utc: nowIso,
            token: tokA,
          }),
        }),
        useEnv
      );

    // H1a: dry_run + invalid park MUST NOT enqueue SPOT_REJECTED
    assert.equal((await postSpot("W7DRYA/P", "US-65000", { ...env, POTA_BRIDGE_MODE: "dry_run" })).status, 201);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_ack_queue").get().c, 0);

    // H1b: sink mode + 200 OK MUST NOT enqueue SPOT_OK
    assert.equal(
      (await postSpot("W7SNKA/P", "US-3186", { ...env, POTA_BRIDGE_MODE: "sink", POTA_SINK_URL: "https://example.com/sink" })).status,
      201
    );
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_ack_queue").get().c, 0);

    // H2: Flood 3 distinct invalid-park spots -> capped at ACK_MAX_ENQ_REJECT_GLOBAL_PER_HOUR = 2
    for (const c of ["W7BADA/P", "W7BADB/P", "W7BADC/P"]) {
      assert.equal((await postSpot(c, "US-65000", env)).status, 201);
    }
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM spot_ack_queue WHERE reason = 5").get().c, 2);

    // Enqueue 1 SPOT_OK AFTER the 2 SPOT_REJECTED rows -> claim MUST still return SPOT_OK first!
    assert.equal((await postSpot("W1OKA/P", "US-3186", env)).status, 201);

    // H3a: Brand-new Sybil gateway W7SYBL is rejected by 1800s age floor (403)
    const sybilResp = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.13" },
        body: JSON.stringify({ callsign: "W7SYBL", token: tokSybil, band: "20m" }),
      }),
      env
    );
    assert.equal(sybilResp.status, 403);

    // H3b: NT7S only monitors 20m -> claiming on 40m is rejected (403)
    const wrongBandAuth = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
        body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "40m" }),
      }),
      env
    );
    assert.equal(wrongBandAuth.status, 403);

    // H2 priority: NT7S claiming on 20m gets W1OKA (SPOT_OK) ahead of older W7BADA/W7BADB (SPOT_REJECTED)
    const okFirst = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(okFirst.ack.target_call, "W1OKA");
    assert.equal(okFirst.ack.reason, 4);

    // M3: 2-gateway pre-TX skip ping-pong stops cleanly at attempts=3 (final skip marks status='failed')
    db.raw.prepare("UPDATE spot_ack_queue SET created_ts = created_ts - 15").run();
    const skip1 = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, ack_id: okFirst.ack.id, outcome: "skipped" }),
        }),
        env
      )
    ).json();
    assert.equal(skip1.status, "pending"); // attempt 1 -> pending

    const claim2 = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(claim2.ack.id, okFirst.ack.id);
    const skip2 = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, ack_id: okFirst.ack.id, outcome: "skipped" }),
        }),
        env
      )
    ).json();
    assert.equal(skip2.status, "pending"); // attempt 2 -> pending

    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const claim3 = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(claim3.ack.id, okFirst.ack.id);
    const skip3 = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, ack_id: okFirst.ack.id, outcome: "skipped" }),
        }),
        env
      )
    ).json();
    assert.equal(skip3.status, "failed"); // attempt 3 -> permanently failed (no infinite ping-pong!)

    // Abort-after-keying (`outcome: "failed"`): NEVER requeued to `pending`, so no peer can double-TX!
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const cFail = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(cFail.ack.target_call, "W7BADA");
    const abortAfterKey = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, ack_id: cFail.ack.id, outcome: "failed", detail: "aborted" }),
        }),
        env
      )
    ).json();
    assert.equal(abortAfterKey.status, "failed", "post-keying abort/failure must be terminal, never requeued");
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const peerAfterAbort = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.notEqual(peerAfterAbort.ack?.id, cFail.ack.id, "peer must never reclaim an ACK that failed after keying");
    // Release K7GW's claim on W7BADB so expired-lease check below exercises W7BADB cleanly
    if (peerAfterAbort.ack) {
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, ack_id: peerAfterAbort.ack.id, outcome: "skipped" }),
        }),
        env
      );
    }

    // M3b: Expired uncompleted lease is NEVER silently reclaimed by ANY gateway (self OR peer),
    // preventing duplicate RF TX if /api/v1/ack/complete was lost after a real key-up!
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const cExp = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.equal(cExp.ack.target_call, "W7BADB");
    db.raw.prepare("UPDATE spot_ack_queue SET lease_until_ts = lease_until_ts - 120 WHERE id = ?").run(cExp.ack.id);
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const selfReclaim = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
          body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.notEqual(selfReclaim.ack?.id, cExp.ack.id, "gateway must not re-claim its own expired lease");
    db.raw.prepare("DELETE FROM rate_limits WHERE key LIKE 'ack_claim:%'").run();
    const peerReclaim = await (
      await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
          body: JSON.stringify({ callsign: "K7GW", token: tokB, band: "20m" }),
        }),
        env
      )
    ).json();
    assert.notEqual(peerReclaim.ack?.id, cExp.ack.id, "peer gateway must not silently re-claim an expired uncompleted lease");

    // Concurrent spots straddling a 180 s bucket boundary (t=179 and t=180) enqueue at most 1 row
    const [e1, e2] = await Promise.all([
      enqueueSpotAck({
        env,
        nowSec: 1800000179,
        bridge: "pota",
        targetCallRaw: "W1BND/P",
        reason: ACK_REASON_SPOT_OK,
        band: "20m",
        rxCall: "NT7S",
        reference: "US-3186",
      }),
      enqueueSpotAck({
        env,
        nowSec: 1800000180,
        bridge: "pota",
        targetCallRaw: "W1BND/P",
        reason: ACK_REASON_SPOT_OK,
        band: "20m",
        rxCall: "K7GW",
        reference: "US-3186",
      }),
    ]);
    assert.equal(Number(e1.enqueued) + Number(e2.enqueued), 1, "concurrent 180s boundary enqueues must produce exactly 1 row");

    // POTA_MIN_SKIMMER_AGE_SEC=0 must NOT bypass ACK_MIN_GATEWAY_AGE_SEC default 1800s floor
    const decoupledEnv = { ...env, POTA_MIN_SKIMMER_AGE_SEC: "0" };
    delete decoupledEnv.ACK_MIN_GATEWAY_AGE_SEC;
    const sybilWithPotaZero = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.13" },
        body: JSON.stringify({ callsign: "W7SYBL", token: tokSybil, band: "20m" }),
      }),
      decoupledEnv
    );
    assert.equal(sybilWithPotaZero.status, 403, "POTA_MIN_SKIMMER_AGE_SEC=0 must not disable ACK 1800s age floor");

    // Pre-migration-0005 safety: DB missing 0005_spot_ack_queue.sql must never 500 on stats/claim/cron
    const preDb = new DatabaseSync(":memory:");
    for (const f of ["0001_init.sql", "0002_skimmer_band_ts.sql", "0003_spot_bridges.sql", "0004_skimmer_dual_stack.sql", "0006_skimmer_dual_stack_asn.sql"]) {
      preDb.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
    }
    const wrapPre = (sql, params = []) => ({
      bind(...a) { return wrapPre(sql, a); },
      async first() { return preDb.prepare(sql).get(...params) ?? null; },
      async all() { return { results: preDb.prepare(sql).all(...params) }; },
      async run() { const i = preDb.prepare(sql).run(...params); return { success: true, meta: { changes: Number(i.changes || 0) } }; },
    });
    const preEnv = createEnv({ raw: preDb, prepare: (sql) => wrapPre(sql) });
    await worker.fetch(
      new Request("https://ohfd.org/api/v1/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
        body: JSON.stringify({ callsign: "NT7S", grid: "CN85kc", bands: ["20m"], software: "ohf-modemd", token: tokA }),
      }),
      preEnv
    );
    preDb.prepare("UPDATE skimmers SET first_seen_ts = first_seen_ts - 3600 WHERE callsign = 'NT7S'").run();
    const preStats = await worker.fetch(new Request("https://ohfd.org/api/v1/bridge/stats"), preEnv);
    assert.equal(preStats.status, 200);
    const preStatsJson = await preStats.json();
    assert.equal(preStatsJson.bridges.ack_queue.migration_pending, true);
    const preClaim = await worker.fetch(
      new Request("https://ohfd.org/api/v1/ack/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
        body: JSON.stringify({ callsign: "NT7S", token: tokA, band: "20m" }),
      }),
      preEnv
    );
    assert.equal(preClaim.status, 503);
    await worker.scheduled({}, preEnv);

    // M1: Pre-auth IP rate limit blocks brute-force storms (30/min per IP -> 31st gets 429)
    let got429 = false;
    for (let i = 0; i < 32; i++) {
      const r = await worker.fetch(
        new Request("https://ohfd.org/api/v1/ack/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
          body: JSON.stringify({ callsign: "NT7S", token: `wrong-guess-${String(i).padStart(4, "0")}`, band: "20m" }),
        }),
        env
      );
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, "pre-auth per-IP rate limit must trigger 429 on token brute force");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Strict ITU callsign validation rejects OSD false-decode garbage and accepts international/compound calls", async () => {
  const valid = [
    "NT7S",
    "NT7S-2",
    "NT7S/P",
    "VE7/NT7S/P",
    "W1AW/7",
    "S53M",
    "D4C",
    "3DA0RU",
    "2E0ABC",
    "4U1UN",
    "9A1A",
    "VK100ANZAC",
    "OK1HRA",
    "GM0DYU",
    "HB9BRJ",
    "JN1OLJ",
    "ZL1BCK",
    "SM7RME",
    "M9IAN",
    "VP2E/W1AW",
    "SV9/OH1VR/P",
  ];
  for (const call of valid) {
    assert.equal(validateCallsign(call), call, `${call} must be accepted`);
  }

  const invalid = [
    "RGT9IW5P", // real 80m OSD false decode (3-letter prefix + interleaved digit)
    "RGT9IW5P-15",
    "ABCD1234",
    "K7V6",
    "W7P422",
    "999999",
    "ABCDEF",
    "N0CALL",
    "N0CALL/P",
    "VE7/N0CALL",
    "NT7S/P/M/Q", // > 2 slashes
    "NT7S-16", // SSID out of 0..15 range
    "/NT7S",
    "NT7S/",
    "NT7S//P",
    "P/M", // no ITU core callsign
  ];
  for (const call of invalid) {
    assert.equal(validateCallsign(call), null, `${call} must be rejected`);
  }

  // Verify live POST /api/v1/spot rejects RGT9IW5P with HTTP 400
  const db = createMockD1();
  const env = createEnv(db);
  const res = await worker.fetch(
    new Request("https://ohfd.org/api/v1/spot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.50" },
      body: JSON.stringify({
        tx_call: "RGT9IW5P",
        tx_ssid: 15,
        tx_grid: "QH75lx",
        tier: "OHFD30",
        rx_call: "OK1HRA",
        rx_grid: "JO70ur",
        freq_hz: 3587600,
        snr_db: 10.2,
      }),
    }),
    env
  );
  assert.equal(res.status, 400);
});

test("Unclaimed dual-stack skimmer binds complementary IPv4/IPv6 on same ASN without inheriting trust age or allowing hijack", async () => {
  const db = createMockD1();
  const mock = { parkGets: [], posts: [] };
  const env = {
    ...createEnv(db),
    POTA_BRIDGE_MODE: "live",
    POTA_MIN_SKIMMER_AGE_SEC: "1800",
    FETCH_FN: makeMockPotaFetch(mock),
  };

  const makeCfReq = (url, ip, asn, body) => {
    const req = new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify(body),
    });
    if (asn !== null && asn !== undefined) {
      Object.defineProperty(req, "cf", { value: { asn }, configurable: true });
    }
    return req;
  };

  // 1. IZ3NVR registers unclaimed over IPv4 on Fastweb AS12874 (aged > 24h)
  const hbV4 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "198.51.100.77", 12874, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["20m"],
      software: "ohfd-decode 0.7.1-beta.2",
    }),
    env
  );
  assert.equal(hbV4.status, 200);
  const oldTs = Math.floor(Date.now() / 1000) - 90000;
  db.raw.prepare("UPDATE skimmers SET first_seen_ts = ? WHERE callsign = 'IZ3NVR'").run(oldTs);

  // 2. Attacker on a DIFFERENT ASN (9999) trying IPv6 MUST be rejected with 403
  const badAsnV6 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "2001:db8:bad:1::1", 9999, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["30m"],
    }),
    env
  );
  assert.equal(badAsnV6.status, 403);

  // 3. Same-ASN IPv6 trying to claim a token directly MUST be rejected with 403
  const tokAttemptV6 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "2001:db8:1287:1::5", 12874, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["30m"],
      token: "attacker-token-claim",
    }),
    env
  );
  assert.equal(tokAttemptV6.status, 403);

  // 4. Legitimate Happy Eyeballs tokenless IPv6 on SAME ASN (12874) succeeds even within 240s cooldown!
  const hbV6 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "2001:db8:1287:1::5", 12874, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["20m"],
      software: "ohfd-decode 0.7.1-beta.2",
    }),
    env
  );
  assert.equal(hbV6.status, 200);
  const row = db.raw.prepare("SELECT last_ipv4_hash, last_ipv6_hash, first_seen_ts, ipv4_first_seen_ts, ipv6_first_seen_ts, last_asn FROM skimmers WHERE callsign = 'IZ3NVR'").get();
  assert.ok(row.last_ipv4_hash, "IPv4 hash must be preserved");
  assert.ok(row.last_ipv6_hash, "IPv6 hash must now be populated");
  assert.equal(row.last_asn, 12874);
  assert.equal(row.first_seen_ts, oldTs, "primary first_seen_ts must stay aged");
  assert.equal(row.ipv4_first_seen_ts, null, "primary IPv4 inherits aged first_seen_ts");
  assert.ok(row.ipv6_first_seen_ts > oldTs + 80000, "newly bound IPv6 must start its own age clock");

  // 5. Second IPv6 /64 on the SAME ASN (12874) MUST be rejected with 403 now that v6 slot is bound
  const secondV6 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "2001:db8:1287:99::5", 12874, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["40m"],
    }),
    env
  );
  assert.equal(secondV6.status, 403);

  // 6. Newly bound IPv6 CANNOT claim a station token immediately (must wait 24h on v6)
  const tokFollowupV6 = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/heartbeat", "2001:db8:1287:1::5", 12874, {
      callsign: "IZ3NVR",
      grid: "JN65ep",
      bands: ["40m"],
      token: "too-early-v6-claim",
    }),
    env
  );
  assert.equal(tokFollowupV6.status, 403);

  // 7. Newly bound IPv6 CANNOT bypass 1800s POTA bridge age floor, while aged IPv4 STILL bridges immediately!
  const spotV6TooNew = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/spot", "2001:db8:1287:1::5", 12874, {
      tx_call: "NT7S/P",
      tier: "OHFD30",
      schema_id: 5,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
      rx_call: "IZ3NVR",
      rx_grid: "JN65ep",
      freq_hz: 14087600,
      snr_db: -10.0,
    }),
    env
  );
  assert.equal(spotV6TooNew.status, 201);
  assert.equal(mock.posts.length, 0, "newly bound IPv6 must not inherit IPv4 trust age for POTA bridging");

  const spotV4Aged = await worker.fetch(
    makeCfReq("https://ohfd.org/api/v1/spot", "198.51.100.77", 12874, {
      tx_call: "W1AW/P",
      tier: "OHFD30",
      schema_id: 5,
      telemetry: { freq_hz: 14062300, mode: "CW", activity_ref: 3186 },
      rx_call: "IZ3NVR",
      rx_grid: "JN65ep",
      freq_hz: 14087600,
      snr_db: -10.0,
    }),
    env
  );
  assert.equal(spotV4Aged.status, 201);
  assert.equal(mock.posts.length, 1, "original aged IPv4 must continue bridging normally");
});

test("NOAA SWPC space-weather collector parses both schemas, deduplicates, serves API, and prunes >365d", async () => {
  const { parseNoaaF107Json, parseNoaaKpJson, fetchAndStoreSpaceWeather } = await import("../src/space_weather.js");

  // 1. Parser unit checks (SCN 26-21 objects + legacy 2D array + out-of-range filtering)
  const f107 = parseNoaaF107Json([
    { time_tag: "2026-12-30T18:00:00", flux: 142.3 },
    { time_tag: "2026-12-30T23:00:00", flux: "155.7" },
    { time_tag: "2026-12-31T00:00:00", flux: 9999 }, // invalid out-of-range ignored
  ]);
  assert.deepEqual(f107, { sfi: 155.7, timeTag: "2026-12-30T23:00:00" });

  const kpObj = parseNoaaKpJson([
    { time_tag: "2026-12-30T18:00:00", Kp: 2.33, a_running: 9 },
    { time_tag: "2026-12-30T21:00:00", Kp: "3.67", a_running: "22" },
  ]);
  assert.deepEqual(kpObj, { kp: 3.67, aIndex: 22, timeTag: "2026-12-30T21:00:00" });

  const kpLegacy = parseNoaaKpJson([
    ["time_tag", "Kp", "a_running", "station_count"],
    ["2026-12-30 18:00:00.000", "1.67", "6", "8"],
    ["2026-12-30 21:00:00.000", "4.00", "27", "8"],
  ]);
  assert.deepEqual(kpLegacy, { kp: 4, aIndex: 27, timeTag: "2026-12-30 21:00:00.000" });

  // 2. End-to-end 15-min cron collection, dedupe, partial-outage resilience, API read, and daily prune
  const db = createMockD1();
  let mode = "ok1";
  const mockFetch = async (url) => {
    if (url.includes("f107_cm_flux")) {
      if (mode === "partial_f107_down") return new Response("err", { status: 503 });
      const flux = mode === "ok2" ? 161.2 : 155.7;
      const tag = mode === "ok2" ? "2026-12-31T02:00:00" : "2026-12-30T23:00:00";
      return new Response(JSON.stringify([{ time_tag: tag, flux }]), { status: 200 });
    }
    if (url.includes("noaa-planetary-k-index")) {
      const kpVal = mode === "partial_f107_down" ? 4.33 : 2.67;
      const tag = mode === "partial_f107_down" ? "2026-12-31T03:00:00" : "2026-12-30T21:00:00";
      return new Response(JSON.stringify([{ time_tag: tag, Kp: kpVal, a_running: 12 }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const env = { DB: db, __fetchImpl: mockFetch };

  // Run 15-min cron trigger
  await worker.scheduled({ cron: "*/15 * * * *" }, env);
  const res1 = await worker.fetch(new Request("https://ohfd.org/api/v1/space-weather"), env);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.ok, true);
  assert.equal(body1.count, 1);
  assert.equal(body1.latest.sfi, 155.7);
  assert.equal(body1.latest.kp, 2.67);
  assert.equal(body1.latest.a_index, 12);

  // Repeat immediately with unchanged NOAA values -> deduplicated (still 1 row)
  const dup = await fetchAndStoreSpaceWeather({ env, nowSec: body1.latest.ts + 900, fetchImpl: mockFetch });
  assert.equal(dup.stored, false);
  assert.equal(dup.reason, "unchanged");

  // Partial outage (F10.7 503, Kp updated) -> preserves previous SFI and stores new Kp
  mode = "partial_f107_down";
  const part = await fetchAndStoreSpaceWeather({ env, nowSec: body1.latest.ts + 1800, fetchImpl: mockFetch });
  assert.equal(part.stored, true);
  assert.equal(part.sfi, 155.7);
  assert.equal(part.kp, 4.33);

  // Insert an old >365d row and verify daily cron prunes it while keeping recent rows
  const ancientTs = Math.floor(Date.now() / 1000) - 400 * 86400;
  db.raw.prepare("INSERT INTO space_weather_log (ts, sfi, kp, a_index) VALUES (?, 100, 1, 4)").run(ancientTs);
  await worker.scheduled({ cron: "0 4 * * *" }, env);
  const res2 = await worker.fetch(new Request("https://ohfd.org/api/v1/space-weather?limit=10"), env);
  const body2 = await res2.json();
  assert.equal(body2.count, 2, "daily cron must prune >365d space_weather_log rows and keep recent rows");
  assert.equal(body2.latest.kp, 4.33);
});

test("enriched geophysical collectors (solar wind, GOES X-ray/protons, KC2G ionosonde, skimmer presence) + archive-before-prune R2", async () => {
  const { gunzipSync } = await import("node:zlib");
  const {
    parseNoaaSwMagJson,
    parseNoaaSwSpeedJson,
    parseNoaaGoesXrayJson,
    parseNoaaGoesProtonJson,
    parseKc2gStationsJson,
    xrayFluxToClass,
  } = await import("../src/space_weather.js");

  // 1. Parser verification
  assert.equal(xrayFluxToClass(1.36e-6), "C1.4");
  assert.equal(xrayFluxToClass(2.5e-5), "M2.5");
  assert.equal(xrayFluxToClass(1.2e-4), "X1.2");
  assert.deepEqual(
    parseNoaaSwMagJson([{ bt: 5.4, bz_gsm: -3.2, time_tag: "2027-01-02T00:40:00Z" }]),
    { bt: 5.4, bzGsm: -3.2, timeTag: "2027-01-02T00:40:00Z" }
  );
  assert.deepEqual(
    parseNoaaSwSpeedJson([{ proton_speed: 539.1, time_tag: "2027-01-02T00:40:00Z" }]),
    { swSpeed: 539.1, timeTag: "2027-01-02T00:40:00Z" }
  );
  const xr = parseNoaaGoesXrayJson([
    { time_tag: "2027-01-02T00:41:00Z", flux: 1.82e-8, energy: "0.05-0.4nm" },
    { time_tag: "2027-01-02T00:41:00Z", flux: 1.36e-6, energy: "0.1-0.8nm" },
  ]);
  assert.equal(xr.xrayClass, "C1.4");
  assert.equal(xr.xrayShort, 1.82e-8);
  const pr = parseNoaaGoesProtonJson([
    { time_tag: "2027-01-02T00:35:00Z", flux: 2.45, energy: ">=10 MeV" },
    { time_tag: "2027-01-02T00:35:00Z", flux: 0.21, energy: ">=100 MeV" },
  ]);
  assert.equal(pr.proton10mev, 2.45);
  assert.equal(pr.proton100mev, 0.21);

  const nowSec = Math.floor(Date.parse("2027-01-02T04:00:00Z") / 1000);
  const kc = parseKc2gStationsJson(
    [
      {
        time: "2027-01-02T03:45:00",
        fof2: 6.2,
        mufd: 21.5,
        hmf2: 245.1,
        foes: 2.3,
        tec: 18.4,
        cs: 85,
        source: "giro",
        station: { code: "BC840", name: "Boulder", latitude: "40.0", longitude: "254.7" },
      },
      {
        time: "2025-01-01T00:00:00", // stale -> filtered out
        fof2: 5.0,
        cs: 100,
        station: { code: "OLD01", name: "Stale", latitude: "40.0", longitude: "10.0" },
      },
    ],
    nowSec
  );
  assert.equal(kc.length, 1);
  assert.equal(kc[0].stationCode, "BC840");
  assert.equal(kc[0].lon, -105.3); // wrapped 254.7 -> -105.3

  // 2. End-to-end 15-min + hourly collection + R2 archive-before-prune invariant
  const db = createMockD1();
  const r2Store = new Map();
  let failR2Put = false;
  const mockR2 = {
    async put(key, body, opts = {}) {
      if (failR2Put) throw new Error("Simulated R2 outage");
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
      r2Store.set(key, { bytes, size: bytes.byteLength, opts });
      return { key, size: bytes.byteLength };
    },
    async head(key) {
      const obj = r2Store.get(key);
      return obj ? { key, size: obj.size, customMetadata: obj.opts?.customMetadata } : null;
    },
    async get(key) {
      const obj = r2Store.get(key);
      return obj ? { arrayBuffer: async () => obj.bytes.buffer.slice(obj.bytes.byteOffset, obj.bytes.byteOffset + obj.bytes.byteLength) } : null;
    },
  };

  // Seed one online skimmer + one old spot (100 days old) + one yesterday spot + one today spot
  const oldDaySec = Math.floor(Date.parse("2026-09-20T12:00:00Z") / 1000);
  const yestSec = Math.floor(Date.parse("2027-01-01T15:00:00Z") / 1000);
  db.raw.prepare(
    "INSERT INTO skimmers (callsign, grid, lat, lon, region, bands_json, band_ts_json, first_seen_ts, last_seen_ts) " +
      "VALUES ('KD0CQ', 'EM38hi', 38.35, -93.38, 'NA', '[\"20m\"]', ?, ?, ?)"
  ).run(JSON.stringify({ "20m": { ts: nowSec - 60, dial_hz: 14085000 } }), nowSec - 3600, nowSec - 60);

  db.raw.prepare(
    "INSERT INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw) " +
      "VALUES ('old1', ?, 'NT7S', 2, 'CN85kb', 27, 'OHFD60', 2, '{\"temp_c\":6.5}', 'KD0CQ', 'EM38hi', '20m', 14087565, -22.6, 2563.3, 5.1)"
  ).run(oldDaySec);
  db.raw.prepare(
    "INSERT INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw) " +
      "VALUES ('yest1', ?, 'NT7S', 2, 'CN85kb', 27, 'OHFD60', 2, '{\"temp_c\":6.0}', 'KD0CQ', 'EM38hi', '20m', 14087565, -22.0, 2563.3, 5.1)"
  ).run(yestSec);
  db.raw.prepare(
    "INSERT INTO spots (dedupe_key, ts, tx_call, tx_ssid, tx_grid, tx_pwr_dbm, tier, schema_id, telemetry_json, rx_call, rx_grid, band, freq_hz, snr_db, distance_km, km_per_mw) " +
      "VALUES ('today1', ?, 'NT7S', 2, 'CN85kb', 27, 'OHFD120', 2, NULL, 'KD0CQ', 'EM38hi', '20m', 14087565, -18.0, 2563.3, 5.1)"
  ).run(nowSec - 120);

  const mockFetch = async (url) => {
    if (url.includes("f107_cm_flux")) return new Response(JSON.stringify([{ time_tag: "2027-01-02T00:00:00", flux: 112.0 }]));
    if (url.includes("noaa-planetary-k-index")) return new Response(JSON.stringify([{ time_tag: "2027-01-02T00:00:00", Kp: 4.0, a_running: 27 }]));
    if (url.includes("solar-wind-mag-field")) return new Response(JSON.stringify([{ bt: 5, bz_gsm: -2, time_tag: "2027-01-02T03:55:00Z" }]));
    if (url.includes("solar-wind-speed")) return new Response(JSON.stringify([{ proton_speed: 539, time_tag: "2027-01-02T03:55:00Z" }]));
    if (url.includes("xrays-6-hour")) return new Response(JSON.stringify([{ time_tag: "2027-01-02T03:55:00Z", flux: 1.36e-6, energy: "0.1-0.8nm" }]));
    if (url.includes("integral-protons-6-hour")) return new Response(JSON.stringify([{ time_tag: "2027-01-02T03:55:00Z", flux: 1.25, energy: ">=10 MeV" }]));
    if (url.includes("prop.kc2g.com")) {
      return new Response(
        JSON.stringify([
          {
            time: "2027-01-02T03:45:00",
            fof2: 6.2,
            mufd: 21.5,
            hmf2: 245.1,
            cs: 85,
            source: "giro",
            station: { code: "BC840", name: "Boulder", latitude: "40.0", longitude: "254.7" },
          },
        ])
      );
    }
    return new Response("not found", { status: 404 });
  };

  // Run 15-min cron (top-of-hour = true) with R2 outage -> data stored in D1, archive fails safely
  failR2Put = true;
  const env = { DB: db, ARCHIVE: mockR2, SPOT_RETENTION_DAYS: "90", __fetchImpl: mockFetch, __nowSec: nowSec };
  await worker.scheduled({ cron: "*/15 * * * *" }, env);

  const swResp = await (await worker.fetch(new Request("https://ohfd.org/api/v1/space-weather"), env)).json();
  assert.equal(swResp.latest.bz_gsm, -2);
  assert.equal(swResp.latest.bt, 5);
  assert.equal(swResp.latest.sw_speed, 539);
  assert.equal(swResp.latest.xray_class, "C1.4");
  assert.equal(swResp.latest.proton_10mev, 1.25);

  const presCnt = db.raw.prepare("SELECT COUNT(*) AS c FROM skimmer_presence_log").get().c;
  const ionoCnt = db.raw.prepare("SELECT COUNT(*) AS c FROM ionosonde_log").get().c;
  assert.equal(presCnt, 1, "online skimmer presence must be snapshotted");
  assert.equal(ionoCnt, 1, "fresh KC2G ionosonde sounding must be stored");

  // Run daily prune while R2 is DOWN -> old 100d spot MUST NOT be deleted!
  await worker.scheduled({ cron: "0 4 * * *" }, env);
  assert.equal(
    db.raw.prepare("SELECT COUNT(*) AS c FROM spots").get().c,
    3,
    "archive-before-prune MUST NOT delete old spots when R2 archive failed"
  );

  // Restore R2 and run daily cron -> archives 2026-09-20 & 2027-01-01 (not today 2027-01-02), then prunes only 2026-09-20!
  failR2Put = false;
  await worker.scheduled({ cron: "0 4 * * *" }, env);

  assert.ok(r2Store.has("v1/spots/2026/09/spots-2026-09-20.ndjson.gz"), "old day archived to R2");
  assert.ok(r2Store.has("v1/spots/2027/01/spots-2027-01-01.ndjson.gz"), "yesterday archived to R2");
  assert.ok(!r2Store.has("v1/spots/2027/01/spots-2027-01-02.ndjson.gz"), "incomplete today must not be archived yet");
  assert.ok(r2Store.has("v1/manifest.json"), "R2 manifest updated");

  // Verify gzipped NDJSON round-trip integrity
  const gzObj = r2Store.get("v1/spots/2026/09/spots-2026-09-20.ndjson.gz");
  const text = gunzipSync(gzObj.bytes).toString("utf8").trim();
  const parsed = JSON.parse(text);
  assert.equal(parsed.dedupe_key, "old1");
  assert.equal(parsed.telemetry.temp_c, 6.5);

  // Verify D1 now pruned ONLY the archived >90d spot, keeping yesterday + today
  const remainingKeys = db.raw
    .prepare("SELECT dedupe_key FROM spots ORDER BY ts ASC")
    .all()
    .map((r) => r.dedupe_key);
  assert.deepEqual(remainingKeys, ["yest1", "today1"]);
});
