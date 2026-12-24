import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { VALID_BAND_SET, classifyRegion, computeKmPerMw, distanceKm, gridToLatLon, normalizeGrid } from "../src/geo.js";
import { validateCallsign, validateWebUrl } from "../src/validate.js";
import { buildTerminatorPaths, computeSolarPosition } from "../public/terminator.js";
import worker from "../src/index.js";

/**
 * Minimal Cloudflare D1-compatible adapter backed by in-memory SQLite (node:sqlite).
 */
function createMockD1() {
  const db = new DatabaseSync(":memory:");
  const migrationSql = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
  db.exec(migrationSql);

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
  assert.deepEqual(hbJson.bands, ["20m", "30m"]);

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

  // GET /api/v1/spots shows spot + Sub-Milliwatt Club leaderboard entry
  const listRes = await (await worker.fetch(new Request("https://ohfd.org/api/v1/spots?submw=1"), env)).json();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.spots.length, 1);
  assert.equal(listRes.spots[0].telemetry.voltage_v, 4.8);
  assert.equal(listRes.submw_leaderboard.length, 1);
  assert.equal(listRes.submw_leaderboard[0].tx_call, "NT7S");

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
