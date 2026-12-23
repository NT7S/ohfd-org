/**
 * Maidenhead locator math, great-circle distance, region classification,
 * and canonical open-hf-2800 OHFD band/frequency helpers.
 */

export const OHFD_BANDS = [
  { band: "160m", dial_hz: 1850000,  center_hz: 1852600,  min_hz: 1800000,  max_hz: 2000000,  label: "1.8500 MHz" },
  { band: "80m",  dial_hz: 3585000,  center_hz: 3587600,  min_hz: 3500000,  max_hz: 4000000,  label: "3.5850 MHz" },
  { band: "60m",  dial_hz: 5354000,  center_hz: 5356600,  min_hz: 5250000,  max_hz: 5450000,  label: "5.3540 MHz" },
  { band: "40m",  dial_hz: 7044000,  center_hz: 7046600,  min_hz: 7000000,  max_hz: 7300000,  label: "7.0440 MHz" },
  { band: "30m",  dial_hz: 10145000, center_hz: 10147600, min_hz: 10100000, max_hz: 10155000, label: "10.1450 MHz" },
  { band: "20m",  dial_hz: 14085000, center_hz: 14087600, min_hz: 14000000, max_hz: 14350000, label: "14.0850 MHz" },
  { band: "17m",  dial_hz: 18106200, center_hz: 18108800, min_hz: 18068000, max_hz: 18168000, label: "18.1062 MHz" },
  { band: "15m",  dial_hz: 21085000, center_hz: 21087600, min_hz: 21000000, max_hz: 21450000, label: "21.0850 MHz" },
  { band: "12m",  dial_hz: 24926000, center_hz: 24928600, min_hz: 24890000, max_hz: 24990000, label: "24.9260 MHz" },
  { band: "10m",  dial_hz: 28105000, center_hz: 28107600, min_hz: 28000000, max_hz: 29700000, label: "28.1050 MHz" },
  { band: "6m",   dial_hz: 50335000, center_hz: 50337600, min_hz: 50000000, max_hz: 54000000, label: "50.3350 MHz" },
  { band: "4m",   dial_hz: 70275000, center_hz: 70277600, min_hz: 70000000, max_hz: 70500000, label: "70.2750 MHz" },
];

export const VALID_BAND_SET = new Set(OHFD_BANDS.map((b) => b.band));

/**
 * Normalize a 4- or 6-character Maidenhead grid locator (e.g. "cn85KC" -> "CN85kc").
 * Returns null if invalid.
 */
export function normalizeGrid(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s.length !== 4 && s.length !== 6) return null;
  const f1 = s.charCodeAt(0) & ~32; // uppercase ASCII
  const f2 = s.charCodeAt(1) & ~32;
  const d1 = s.charCodeAt(2);
  const d2 = s.charCodeAt(3);
  if (f1 < 65 || f1 > 82 || f2 < 65 || f2 > 82) return null; // A-R
  if (d1 < 48 || d1 > 57 || d2 < 48 || d2 > 57) return null; // 0-9
  const base = String.fromCharCode(f1, f2, d1, d2);
  if (s.length === 4) return base;
  const s1 = s.charCodeAt(4) | 32; // lowercase ASCII
  const s2 = s.charCodeAt(5) | 32;
  if (s1 < 97 || s1 > 120 || s2 < 97 || s2 > 120) return null; // a-x
  return base + String.fromCharCode(s1, s2);
}

/**
 * Convert a valid 4- or 6-character Maidenhead locator to center { lat, lon } in degrees.
 */
export function gridToLatLon(grid) {
  const g = normalizeGrid(grid);
  if (!g) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180;
  let lat = (g.charCodeAt(1) - 65) * 10 - 90;
  lon += (g.charCodeAt(2) - 48) * 2;
  lat += (g.charCodeAt(3) - 48) * 1;
  if (g.length === 6) {
    lon += (g.charCodeAt(4) - 97 + 0.5) * (2 / 24);
    lat += (g.charCodeAt(5) - 97 + 0.5) * (1 / 24);
  } else {
    lon += 1.0;
    lat += 0.5;
  }
  return {
    lat: Math.round(lat * 10000) / 10000,
    lon: Math.round(lon * 10000) / 10000,
  };
}

/**
 * Great-circle Haversine distance in kilometers.
 */
export function distanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.round(R * c * 10) / 10;
}

/**
 * Coarse continental region label from lat/lon for quick skimmer filtering.
 */
export function classifyRegion(lat, lon) {
  if (lat < -60) return "AN";
  if (lon >= -170 && lon < -30) {
    return lat >= 12 ? "NA" : "SA";
  }
  if (lon >= -30 && lon < 45) {
    return lat >= 35 ? "EU" : "AF";
  }
  if (lon >= 110 && lat < -10) {
    return "OC";
  }
  if (lon >= 150 && lat < 15) {
    return "OC";
  }
  return "AS";
}

/**
 * Map an RF frequency in Hz to its canonical amateur band name, or null.
 */
export function freqHzToBand(freqHz) {
  if (!Number.isFinite(freqHz)) return null;
  for (const b of OHFD_BANDS) {
    if (freqHz >= b.min_hz && freqHz <= b.max_hz) return b.band;
  }
  return null;
}

/**
 * Compute km/mW figure of merit for a given distance (km) and TX power (dBm).
 */
export function computeKmPerMw(distKm, pwrDbm) {
  if (!Number.isFinite(distKm) || distKm <= 0) return null;
  if (!Number.isFinite(pwrDbm) || pwrDbm < -30 || pwrDbm > 60) return null;
  const mw = Math.pow(10, pwrDbm / 10);
  if (mw <= 0) return null;
  return Math.round((distKm / mw) * 10) / 10;
}
