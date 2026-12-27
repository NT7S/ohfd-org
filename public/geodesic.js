/**
 * Geodesic great-circle path math, antimeridian splitting, PSKReporter-style
 * band/SNR color ramps, and spot aggregation for the ohfd.org Live Spots map.
 *
 * Coordinate convention matches world-land.js & terminator.js:
 *   viewBox = "0 0 1000 500" (equirectangular Plate Carrée)
 *   x = ((lon + 180) / 360) * 1000
 *   y = ((90 - lat) / 180) * 500
 */

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

export function lonToX(lon) {
  return ((lon + 180) / 360) * 1000;
}

export function latToY(lat) {
  return ((90 - lat) / 180) * 500;
}

/**
 * Classic PSKReporter / amateur band color palette (high contrast on dark ocean).
 */
export const BAND_COLORS = {
  "160m": "#a855f7",
  "80m": "#818cf8",
  "60m": "#60a5fa",
  "40m": "#38bdf8",
  "30m": "#2dd4bf",
  "20m": "#22c55e",
  "17m": "#a3e635",
  "15m": "#facc15",
  "12m": "#fb923c",
  "10m": "#f87171",
  "6m": "#f472b6",
};

export function bandColor(band) {
  return BAND_COLORS[String(band || "").toLowerCase()] || "#94a3b8";
}

/**
 * Deep-SNR color scale tailored for OHFD (-28 dB .. +10 dB, 2500 Hz ref).
 */
export function snrColor(snrDb) {
  const s = Number(snrDb);
  if (!Number.isFinite(s)) return "#94a3b8";
  if (s >= -10) return "#34d399"; // strong (emerald)
  if (s >= -18) return "#38bdf8"; // moderate (sky)
  if (s >= -23) return "#f59e0b"; // weak OHFD30/60 (amber)
  return "#e879f9"; // deep-SNR OHFD60/120 (fuchsia)
}

/**
 * Compute antimeridian-safe great-circle segments between (lat1, lon1) and (lat2, lon2).
 * Returns { segments: Array<Array<{lat, lon, x, y}>>, midpoint: {lat, lon, x, y} }.
 */
export function buildGeodesicSegments(lat1, lon1, lat2, lon2, steps = 40) {
  const phi1 = lat1 * DEG;
  const lam1 = lon1 * DEG;
  const phi2 = lat2 * DEG;
  const lam2 = lon2 * DEG;

  const ax = Math.cos(phi1) * Math.cos(lam1);
  const ay = Math.cos(phi1) * Math.sin(lam1);
  const az = Math.sin(phi1);

  const bx = Math.cos(phi2) * Math.cos(lam2);
  const by = Math.cos(phi2) * Math.sin(lam2);
  const bz = Math.sin(phi2);

  const dot = Math.max(-1, Math.min(1, ax * bx + ay * by + az * bz));
  const omega = Math.acos(dot);

  const raw = [];
  if (omega < 1e-5) {
    const p1 = { lat: lat1, lon: lon1, x: lonToX(lon1), y: latToY(lat1) };
    const p2 = { lat: lat2, lon: lon2, x: lonToX(lon2), y: latToY(lat2) };
    return {
      segments: [[p1, p2]],
      midpoint: {
        lat: (lat1 + lat2) / 2,
        lon: (lon1 + lon2) / 2,
        x: (p1.x + p2.x) / 2,
        y: (p1.y + p2.y) / 2,
      },
    };
  }

  const sinO = Math.sin(omega);
  const n = Math.max(8, Math.min(72, Math.round(steps)));
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    let px, py, pz;
    if (Math.abs(Math.PI - omega) < 1e-4) {
      // Near-antipodal fallback: pick an orthogonal axis
      const ux = -ay;
      const uy = ax;
      const un = Math.hypot(ux, uy) || 1;
      const ca = Math.cos(f * Math.PI);
      const sa = Math.sin(f * Math.PI);
      px = ca * ax + sa * (ux / un);
      py = ca * ay + sa * (uy / un);
      pz = ca * az;
    } else {
      const wa = Math.sin((1 - f) * omega) / sinO;
      const wb = Math.sin(f * omega) / sinO;
      px = wa * ax + wb * bx;
      py = wa * ay + wb * by;
      pz = wa * az + wb * bz;
    }
    const norm = Math.hypot(px, py, pz) || 1;
    const lat = Math.asin(Math.max(-1, Math.min(1, pz / norm))) * RAD;
    const lon = Math.atan2(py, px) * RAD;
    raw.push({ lat, lon, x: lonToX(lon), y: latToY(lat) });
  }

  const midpoint = raw[Math.floor(raw.length / 2)];

  // Split polyline cleanly whenever consecutive longitudes wrap across +/-180 deg.
  const segments = [];
  let cur = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = raw[i - 1];
    const next = raw[i];
    const dlon = next.lon - prev.lon;
    if (Math.abs(dlon) > 180) {
      // Interpolate crossing latitude at +/-180 deg meridian
      const sign = prev.lon > 0 ? 1 : -1;
      const edgeLonPrev = sign * 180;
      const edgeLonNext = -sign * 180;
      const span = (edgeLonPrev - prev.lon) + (next.lon - edgeLonNext);
      const frac = Math.abs(span) > 1e-6 ? (edgeLonPrev - prev.lon) / span : 0.5;
      const crossLat = prev.lat + frac * (next.lat - prev.lat);
      cur.push({
        lat: crossLat,
        lon: edgeLonPrev,
        x: lonToX(edgeLonPrev),
        y: latToY(crossLat),
      });
      segments.push(cur);
      cur = [
        {
          lat: crossLat,
          lon: edgeLonNext,
          x: lonToX(edgeLonNext),
          y: latToY(crossLat),
        },
        next,
      ];
    } else {
      cur.push(next);
    }
  }
  if (cur.length > 0) segments.push(cur);
  return { segments, midpoint };
}

/**
 * Convert one polyline segment into an SVG path `d` string.
 */
export function segmentToPathD(seg) {
  return seg
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
}

/**
 * Aggregate raw spot rows (ordered newest-first) into deduplicated propagation links
 * keyed by (tx_full, rx_call, band) and unique station pins (tx, rx, or both).
 */
export function aggregateSpotMapData(spots) {
  const linkMap = new Map();
  const stationMap = new Map();

  const touchStation = (call, grid, lat, lon, role, spot) => {
    if (!call || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    let st = stationMap.get(call);
    if (!st) {
      st = {
        callsign: call,
        grid: grid || "",
        lat,
        lon,
        isTx: false,
        isRx: false,
        bands: new Set(),
        tiers: new Set(),
        spots: 0,
        bestSnr: -Infinity,
        maxDistKm: 0,
        latestTs: 0,
      };
      stationMap.set(call, st);
    }
    if (role === "tx") st.isTx = true;
    if (role === "rx") st.isRx = true;
    if (spot.band) st.bands.add(spot.band);
    if (spot.tier) st.tiers.add(spot.tier);
    const rowCount = Number(spot.path_count) > 0 ? Number(spot.path_count) : 1;
    const rowBestSnr = Number.isFinite(spot.best_snr_db) ? spot.best_snr_db : spot.snr_db;
    st.spots += rowCount;
    if (Number.isFinite(rowBestSnr) && rowBestSnr > st.bestSnr) st.bestSnr = rowBestSnr;
    if (Number.isFinite(spot.distance_km) && spot.distance_km > st.maxDistKm) {
      st.maxDistKm = spot.distance_km;
    }
    if (spot.ts > st.latestTs) {
      st.latestTs = spot.ts;
      st.lat = lat;
      st.lon = lon;
      if (grid) st.grid = grid;
    }
  };

  for (const s of spots || []) {
    const txFull = s.tx_ssid ? `${s.tx_call}-${s.tx_ssid}` : s.tx_call;
    const hasTx = Number.isFinite(s.tx_lat) && Number.isFinite(s.tx_lon);
    const hasRx = Number.isFinite(s.rx_lat) && Number.isFinite(s.rx_lon);

    if (hasTx) touchStation(txFull, s.tx_grid, s.tx_lat, s.tx_lon, "tx", s);
    if (hasRx) touchStation(s.rx_call, s.rx_grid, s.rx_lat, s.rx_lon, "rx", s);

    if (!hasTx || !hasRx) continue;

    const rowCount = Number(s.path_count) > 0 ? Number(s.path_count) : 1;
    const rowBestSnr = Number.isFinite(s.best_snr_db) ? s.best_snr_db : s.snr_db;
    const key = `${txFull}|${s.rx_call}|${s.band}`;
    let link = linkMap.get(key);
    if (!link) {
      link = {
        key,
        tx_full: txFull,
        tx_call: s.tx_call,
        tx_grid: s.tx_grid,
        tx_lat: s.tx_lat,
        tx_lon: s.tx_lon,
        rx_call: s.rx_call,
        rx_grid: s.rx_grid,
        rx_lat: s.rx_lat,
        rx_lon: s.rx_lon,
        band: s.band,
        tier: s.tier,
        tiers: new Set([s.tier]),
        latest_ts: s.ts,
        latest_snr: s.snr_db,
        best_snr: rowBestSnr,
        tx_pwr_dbm: s.tx_pwr_dbm,
        distance_km: s.distance_km,
        km_per_mw: s.km_per_mw,
        telemetry: s.telemetry,
        spot_ids: [s.id],
        count: rowCount,
      };
      linkMap.set(key, link);
    } else {
      link.count += rowCount;
      link.spot_ids.push(s.id);
      link.tiers.add(s.tier);
      if (Number.isFinite(rowBestSnr) && rowBestSnr > link.best_snr) link.best_snr = rowBestSnr;
      if (s.ts > link.latest_ts) {
        link.latest_ts = s.ts;
        link.latest_snr = s.snr_db;
        link.tier = s.tier;
        link.tx_pwr_dbm = s.tx_pwr_dbm;
        link.telemetry = s.telemetry;
      }
    }
  }

  const links = Array.from(linkMap.values()).map((l) => ({
    ...l,
    tiers: Array.from(l.tiers),
  }));
  const stations = Array.from(stationMap.values()).map((st) => ({
    ...st,
    bands: Array.from(st.bands),
    tiers: Array.from(st.tiers),
  }));
  return { links, stations };
}

/**
 * Compute a clean 2:1 aspect-ratio SVG viewBox tightly framing the active stations
 * (with comfortable padding), or full world "0 0 1000 500" when stations span the globe.
 */
export function computeFitViewBox(stations, links = []) {
  if (!stations || stations.length === 0) {
    return { x: 0, y: 0, w: 1000, h: 500, isZoomed: false };
  }
  const xs = [];
  const ys = [];
  for (const st of stations) {
    xs.push(lonToX(st.lon));
    ys.push(latToY(st.lat));
  }
  // Include geodesic midpoints so northern curved arcs aren't clipped at the top edge
  for (const l of links) {
    const geo = buildGeodesicSegments(l.tx_lat, l.tx_lon, l.rx_lat, l.rx_lon, 16);
    if (geo.segments.length === 1) {
      for (const pt of geo.segments[0]) {
        xs.push(pt.x);
        ys.push(pt.y);
      }
    } else {
      // Crosses antimeridian -> stay on full world view
      return { x: 0, y: 0, w: 1000, h: 500, isZoomed: false };
    }
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  // If already spanning most of the globe, keep full world view
  if (spanX > 650 || spanY > 340) {
    return { x: 0, y: 0, w: 1000, h: 500, isZoomed: false };
  }

  // Target 2:1 box with generous margin and sensible minimum zoom size (180x90)
  const padX = Math.max(45, spanX * 0.35);
  const padY = Math.max(24, spanY * 0.35);
  let w = Math.max(190, spanX + 2 * padX);
  let h = Math.max(95, spanY + 2 * padY);
  if (w < h * 2) w = h * 2;
  else h = w / 2;

  if (w >= 960 || h >= 480) {
    return { x: 0, y: 0, w: 1000, h: 500, isZoomed: false };
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const x = Math.max(0, Math.min(1000 - w, cx - w / 2));
  const y = Math.max(0, Math.min(500 - h, cy - h / 2));
  return { x, y, w, h, isZoomed: true };
}
