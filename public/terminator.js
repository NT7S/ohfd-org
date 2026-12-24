/**
 * Solar subsolar point and day/night terminator paths for an equirectangular
 * 1000x500 world map (lon in [-180, 180], lat in [-90, 90]).
 *
 * Uses standard low-precision Astronomical Almanac / USNO solar coordinates
 * (accurate to ~0.01 deg) and IAU Greenwich Mean Sidereal Time.
 */

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

function mod360(deg) {
  return ((deg % 360) + 360) % 360;
}

function wrapLon(deg) {
  let d = mod360(deg + 180) - 180;
  if (d === -180) d = 180;
  return d;
}

export function computeSolarPosition(date = new Date()) {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const n = jd - 2451545.0; // days since J2000.0

  const meanLon = mod360(280.46 + 0.9856474 * n);
  const meanAnom = mod360(357.528 + 0.9856003 * n) * DEG;

  const eclLon = (meanLon + 1.915 * Math.sin(meanAnom) + 0.02 * Math.sin(2 * meanAnom)) * DEG;
  const obliq = (23.439 - 0.0000004 * n) * DEG;

  const sinEcl = Math.sin(eclLon);
  const cosEcl = Math.cos(eclLon);
  const sinObl = Math.sin(obliq);
  const cosObl = Math.cos(obliq);

  const raDeg = mod360(Math.atan2(cosObl * sinEcl, cosEcl) * RAD);
  const decRad = Math.asin(Math.max(-1, Math.min(1, sinObl * sinEcl)));
  const decDeg = decRad * RAD;

  const gmstDeg = mod360(280.46061837 + 360.98564736629 * n);
  const subsolarLon = wrapLon(raDeg - gmstDeg);

  return {
    lat: decDeg,
    lon: subsolarLon,
    decRad,
  };
}

/**
 * Returns SVG path `d` strings for the night shadow polygon (extended slightly
 * beyond [-180, 180] and top/bottom so an SVG Gaussian blur has zero border fade)
 * and the crisp 0-degree geometric terminator polyline across [-180, 180].
 */
export function buildTerminatorPaths(date = new Date(), stepDeg = 1) {
  const { lat: decDeg, lon: sunLon, decRad } = computeSolarPosition(date);
  const rawTan = Math.tan(decRad);
  const tanDec = Math.abs(rawTan) < 1e-4 ? (decRad >= 0 ? 1e-4 : -1e-4) : rawTan;

  const lonToX = (lon) => ((lon + 180) / 360) * 1000;
  const latToY = (lat) => ((90 - lat) / 180) * 500;

  const termLat = (lon) => Math.atan(-Math.cos((lon - sunLon) * DEG) / tanDec) * RAD;

  // Extended polygon for artifact-free blurred night shading
  const padLon = 16;
  const polyParts = [];
  for (let lon = -180 - padLon; lon <= 180 + padLon; lon += stepDeg) {
    const x = lonToX(lon).toFixed(1);
    const y = latToY(termLat(lon)).toFixed(1);
    polyParts.push(`${polyParts.length === 0 ? "M" : "L"}${x} ${y}`);
  }
  // When dec < 0 (northern winter), the North Pole (y = 0) is in night.
  // When dec >= 0 (northern summer), the South Pole (y = 500) is in night.
  const poleY = decRad < 0 ? -40 : 540;
  polyParts.push(`L${lonToX(180 + padLon).toFixed(1)} ${poleY}`);
  polyParts.push(`L${lonToX(-180 - padLon).toFixed(1)} ${poleY}`);
  polyParts.push("Z");

  // Exact terminator hairline across [-180, 180]
  const lineParts = [];
  for (let lon = -180; lon <= 180; lon += stepDeg) {
    const x = lonToX(lon).toFixed(1);
    const y = latToY(termLat(lon)).toFixed(1);
    lineParts.push(`${lineParts.length === 0 ? "M" : "L"}${x} ${y}`);
  }

  return {
    nightPath: polyParts.join(" "),
    linePath: lineParts.join(" "),
    subsolarLat: decDeg,
    subsolarLon: sunLon,
  };
}

/**
 * Returns [lat, lon] coordinate arrays for Leaflet / Web Mercator maps
 * spanning [-540, +540] longitude so panning across the antimeridian stays seamless.
 */
export function buildTerminatorLatLngs(date = new Date(), stepDeg = 2) {
  const { lat: decDeg, lon: sunLon, decRad } = computeSolarPosition(date);
  const rawTan = Math.tan(decRad);
  const tanDec = Math.abs(rawTan) < 1e-4 ? (decRad >= 0 ? 1e-4 : -1e-4) : rawTan;
  const clampLat = (lat) => Math.max(-85, Math.min(85, lat));
  const termLat = (lon) => clampLat(Math.atan(-Math.cos((lon - sunLon) * DEG) / tanDec) * RAD);

  const line = [];
  for (let lon = -540; lon <= 540; lon += stepDeg) {
    line.push([Number(termLat(lon).toFixed(3)), lon]);
  }
  const poleLat = decRad < 0 ? 85 : -85;
  const nightPolygon = [
    ...line,
    [poleLat, 540],
    [poleLat, -540],
  ];

  return {
    nightPolygon,
    line,
    subsolarLat: decDeg,
    subsolarLon: sunLon,
  };
}
