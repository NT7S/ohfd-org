/**
 * OHFD Telemetry Hub helpers — schema metadata, bitmask decoders,
 * flat spot normalization (Home Assistant / Grafana / CSV),
 * Atom 1.0 feeds, and dynamic dark-mode SVG status badges.
 */

export const SCHEMA_NAMES = {
  0: "Beacon / Status",
  1: "Balloon / Mobile",
  2: "Weather / Solar Site",
  3: "APRS T# Telemetry",
  4: "Short Text / POTA",
  5: "Self-Spot & Rendezvous",
  6: "Precision Pos / Check-In",
  7: "Control Plane (Page/ACK/EmComm)",
};

export const CAPS_BITS = [
  [0x01, "QRP"],
  [0x02, "POTA"],
  [0x04, "SOTA"],
  [0x08, "IGATE"],
  [0x10, "BBS"],
  [0x20, "WINLINK"],
  [0x40, "WIDE"],
  [0x80, "SPOTTER"],
];

export const ALARM_BITS = [
  [0x01, "MAINS_OK"],
  [0x02, "SOLAR_CHG"],
  [0x04, "LOW_BATT"],
  [0x08, "TEMP_ALM"],
  [0x10, "TAMPER"],
  [0x20, "AUX"],
];

export const SHORT_TEXT_CATEGORIES = {
  0: "General",
  1: "POTA",
  2: "SOTA",
  3: "EmComm",
};

export function schemaName(id) {
  return SCHEMA_NAMES[id] ?? `Schema ${id}`;
}

export function decodeCapsFlags(mask) {
  if (typeof mask !== "number" || !Number.isFinite(mask) || mask <= 0) return [];
  const out = [];
  for (const [bit, label] of CAPS_BITS) {
    if ((mask & bit) !== 0) out.push(label);
  }
  return out;
}

export function decodeAlarmFlags(mask) {
  if (typeof mask !== "number" || !Number.isFinite(mask) || mask <= 0) return [];
  const out = [];
  for (const [bit, label] of ALARM_BITS) {
    if ((mask & bit) !== 0) out.push(label);
  }
  return out;
}

/**
 * Parse a station selector such as "NT7S", "NT7S-2", or "VE7/NT7S".
 * Returns { baseCall, ssid: number | null, full: string } or null if invalid.
 */
export function parseStationSelector(raw) {
  if (typeof raw !== "string") return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw).trim().toUpperCase();
  } catch {
    return null;
  }
  if (!decoded || decoded.length < 2 || decoded.length > 16) return null;
  if (!/^[A-Z0-9][A-Z0-9/-]{1,15}$/.test(decoded)) return null;
  const m = decoded.match(/^([A-Z0-9/]+)-([0-9]|1[0-5])$/);
  if (m) {
    return { baseCall: m[1], ssid: Number(m[2]), full: decoded };
  }
  return { baseCall: decoded, ssid: null, full: decoded };
}

/**
 * Flatten an API spot object (including parsed `telemetry`) into a uniform record
 * suited for Home Assistant `rest:` sensors, Grafana Infinity, and CSV export.
 */
export function flattenSpot(spot) {
  const t = spot.telemetry && typeof spot.telemetry === "object" ? spot.telemetry : {};
  const tempC = typeof t.temp_c === "number" ? t.temp_c : null;
  const tempF = tempC !== null ? Math.round((tempC * 9 / 5 + 32) * 10) / 10 : null;
  const ch = Array.isArray(t.channels) && t.channels.length === 4 ? t.channels : null;
  const alarmFlags = typeof t.alarm_flags === "number" ? t.alarm_flags : null;
  const caps = typeof t.caps === "number" ? t.caps : null;
  const txCallFull = spot.tx_ssid ? `${spot.tx_call}-${spot.tx_ssid}` : spot.tx_call;

  return {
    id: spot.id,
    ts: spot.ts,
    ts_utc: spot.ts_utc,
    tx_call: spot.tx_call,
    tx_ssid: spot.tx_ssid,
    tx_call_full: txCallFull,
    tx_grid: spot.tx_grid ?? null,
    tx_lat: spot.tx_lat ?? null,
    tx_lon: spot.tx_lon ?? null,
    tx_pwr_dbm: spot.tx_pwr_dbm ?? null,
    tier: spot.tier,
    schema_id: spot.schema_id,
    schema_name: schemaName(spot.schema_id),
    rx_call: spot.rx_call,
    rx_grid: spot.rx_grid,
    rx_lat: spot.rx_lat ?? null,
    rx_lon: spot.rx_lon ?? null,
    band: spot.band,
    freq_hz: spot.freq_hz,
    snr_db: spot.snr_db,
    distance_km: spot.distance_km ?? null,
    km_per_mw: spot.km_per_mw ?? null,
    // Flattened telemetry fields (null when not present in this frame)
    temp_c: tempC,
    temp_f: tempF,
    pressure_hpa: typeof t.pressure_hpa === "number" ? t.pressure_hpa : null,
    humidity_pct: typeof t.humidity_pct === "number" ? t.humidity_pct : null,
    voltage_v: typeof t.voltage_v === "number" ? t.voltage_v : null,
    wind_kt: typeof t.wind_kt === "number" ? t.wind_kt : null,
    altitude_m: typeof t.altitude_m === "number" ? t.altitude_m : null,
    speed_kt: typeof t.speed_kt === "number" ? t.speed_kt : null,
    course_deg: typeof t.course_deg === "number" ? t.course_deg : null,
    gps_live: typeof t.gps_live === "boolean" ? t.gps_live : null,
    gps_even_sec: typeof t.gps_even_sec === "number" ? t.gps_even_sec : null,
    alarm_flags: alarmFlags,
    alarms: alarmFlags !== null ? decodeAlarmFlags(alarmFlags) : [],
    caps,
    caps_list: caps !== null ? decodeCapsFlags(caps) : [],
    tag: typeof t.tag === "string" ? t.tag : null,
    text: typeof t.text === "string" ? t.text : null,
    category: typeof t.category === "number" ? t.category : null,
    spot_freq_hz: typeof t.freq_hz === "number" ? t.freq_hz : null,
    spot_band: typeof t.band === "string" ? t.band : null,
    spot_mode: typeof t.mode === "string" ? t.mode : null,
    activity: typeof t.activity === "string" ? t.activity : null,
    check_in_status: typeof t.check_in_status === "number" ? t.check_in_status : null,
    check_in_status_label: typeof t.check_in_status_label === "string" ? t.check_in_status_label : null,
    sub_id: typeof t.sub_id === "number" ? t.sub_id : null,
    target_call: typeof t.target_call === "string" ? t.target_call : null,
    reason_label: typeof t.reason_label === "string" ? t.reason_label : null,
    severity: typeof t.severity === "number" ? t.severity : null,
    needs_mask: typeof t.needs_mask === "number" ? t.needs_mask : null,
    call_suffix: typeof t.call_suffix === "string" ? t.call_suffix : null,
    ch0: ch ? ch[0] : null,
    ch1: ch ? ch[1] : null,
    ch2: ch ? ch[2] : null,
    ch3: ch ? ch[3] : null,
    digital_bits: typeof t.digital_bits === "number" ? t.digital_bits : null,
    bits38: typeof t.bits38 === "string" ? t.bits38 : null,
  };
}

/**
 * Concise single-line human summary of a spot's telemetry payload.
 */
export function formatTelemetrySummary(spot) {
  const t = spot?.telemetry && typeof spot.telemetry === "object" ? spot.telemetry : null;
  if (!t) return "";
  const parts = [];
  if (typeof t.activity === "string" || typeof t.mode === "string") {
    const fMhz = typeof t.freq_hz === "number" ? `${(t.freq_hz / 1e6).toFixed(4)} MHz` : "";
    const spotStr = ["SPOT", fMhz, t.mode || "", t.activity || ""].filter(Boolean).join(" ");
    if (spotStr) parts.push(spotStr);
  }
  if (typeof t.check_in_status_label === "string" && t.check_in_status_label && t.check_in_status_label !== "NONE") {
    parts.push(`CHK ${t.check_in_status_label}`);
  }
  if (typeof t.target_call === "string" && t.target_call) {
    parts.push(`PAGE ${t.target_call}${t.reason_label ? ` ${t.reason_label}` : ""}`);
  }
  if (typeof t.severity === "number") {
    const needs = typeof t.needs_mask === "number" ? ` needs=0x${t.needs_mask.toString(16).toUpperCase()}` : "";
    parts.push(`EMCOMM sev=${t.severity}${needs}`);
  }
  if (typeof t.call_suffix === "string" && t.call_suffix) {
    parts.push(`EXT ${t.call_suffix}`);
  }
  if (typeof t.temp_c === "number") parts.push(`${t.temp_c}°C`);
  if (typeof t.pressure_hpa === "number") parts.push(`${t.pressure_hpa} hPa`);
  if (typeof t.humidity_pct === "number") parts.push(`${t.humidity_pct}%`);
  if (typeof t.voltage_v === "number") parts.push(`${t.voltage_v}V`);
  if (typeof t.wind_kt === "number") parts.push(`${t.wind_kt}kt`);
  if (typeof t.altitude_m === "number") parts.push(`${t.altitude_m}m`);
  if (typeof t.speed_kt === "number" && typeof t.altitude_m !== "number") parts.push(`${t.speed_kt}kt`);
  if (typeof t.tag === "string" && t.tag) parts.push(`"${t.tag}"`);
  if (typeof t.text === "string" && t.text) parts.push(`"${t.text}"`);
  if (Array.isArray(t.channels) && t.channels.length === 4) {
    parts.push(`T#[${t.channels.join(",")}]`);
  }
  if (typeof t.caps === "number" && t.caps > 0) {
    const flags = decodeCapsFlags(t.caps);
    if (flags.length > 0) parts.push(flags.join("/"));
  }
  return parts.join(" · ");
}

export const CSV_COLUMNS = [
  "ts_utc",
  "ts",
  "tx_call",
  "tx_ssid",
  "tx_grid",
  "tx_pwr_dbm",
  "tier",
  "band",
  "freq_hz",
  "snr_db",
  "rx_call",
  "rx_grid",
  "distance_km",
  "km_per_mw",
  "schema_id",
  "schema_name",
  "temp_c",
  "temp_f",
  "pressure_hpa",
  "humidity_pct",
  "voltage_v",
  "wind_kt",
  "altitude_m",
  "speed_kt",
  "course_deg",
  "gps_live",
  "alarm_flags",
  "caps",
  "tag",
  "text",
  "category",
  "ch0",
  "ch1",
  "ch2",
  "ch3",
  "digital_bits",
  "spot_freq_hz",
  "spot_mode",
  "activity",
  "check_in_status_label",
  "target_call",
  "reason_label",
];

function escapeCsvCell(val) {
  if (val === null || val === undefined) return "";
  const s = String(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function renderSpotsCsv(spots) {
  const lines = [CSV_COLUMNS.join(",")];
  for (const spot of spots) {
    const flat = flattenSpot(spot);
    lines.push(CSV_COLUMNS.map((col) => escapeCsvCell(flat[col])).join(","));
  }
  return lines.join("\n") + "\n";
}

export function escapeXml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatAgeShort(ageSec) {
  if (ageSec < 60) return `${ageSec}s ago`;
  if (ageSec < 3600) return `${Math.floor(ageSec / 60)}m ago`;
  if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}h ago`;
  return `${Math.floor(ageSec / 86400)}d ago`;
}

/**
 * Render a dark-mode dynamic SVG status badge for QRZ.com, blogs, and GitHub READMEs.
 */
export function renderStationBadgeSvg(stationLabel, latestSpot, nowSec) {
  const leftText = `OHFD · ${stationLabel}`;
  let rightText = "no spots (30d)";
  let dotColor = "#64748b";
  let rightAccent = "#94a3b8";

  if (latestSpot) {
    const ageSec = Math.max(0, nowSec - latestSpot.ts);
    if (ageSec <= 3600) {
      dotColor = "#34d399";
      rightAccent = "#e6edf6";
    } else if (ageSec <= 86400) {
      dotColor = "#38bdf8";
      rightAccent = "#e6edf6";
    } else {
      dotColor = "#f59e0b";
      rightAccent = "#cbd5e1";
    }
    const snrStr = `${latestSpot.snr_db > 0 ? "+" : ""}${latestSpot.snr_db} dB`;
    const telemStr = formatTelemetrySummary(latestSpot);
    const parts = [];
    if (telemStr) {
      parts.push(telemStr);
    } else {
      parts.push(`${latestSpot.band} ${latestSpot.tier}`);
    }
    parts.push(`${snrStr} via ${latestSpot.rx_call}`);
    parts.push(formatAgeShort(ageSec));
    rightText = parts.join(" · ");
    if (rightText.length > 74) {
      rightText = rightText.slice(0, 71) + "...";
    }
  }

  // Approximate monospace character width (~6.6 px at font-size 11)
  const leftW = Math.max(88, Math.round(leftText.length * 6.9) + 26);
  const rightW = Math.max(106, Math.round(rightText.length * 6.5) + 20);
  const totalW = leftW + rightW;
  const h = 24;
  const aria = escapeXml(`${leftText}: ${rightText}`);

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${h}" role="img" aria-label="${aria}">` +
    `<title>${aria}</title>` +
    `<clipPath id="r"><rect width="${totalW}" height="${h}" rx="5" fill="#fff"/></clipPath>` +
    `<g clip-path="url(#r)">` +
    `<rect width="${leftW}" height="${h}" fill="#0f1826"/>` +
    `<rect x="${leftW}" width="${rightW}" height="${h}" fill="#162436"/>` +
    `<line x1="${leftW}" y1="0" x2="${leftW}" y2="${h}" stroke="#253549" stroke-width="1"/>` +
    `</g>` +
    `<rect x="0.5" y="0.5" width="${totalW - 1}" height="${h - 1}" rx="4.5" fill="none" stroke="#2c4159"/>` +
    `<circle cx="11" cy="12" r="3.5" fill="${dotColor}"/>` +
    `<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="11" text-anchor="start">` +
    `<text x="20" y="16" fill="#38bdf8" font-weight="700">${escapeXml(leftText)}</text>` +
    `<text x="${leftW + 10}" y="16" fill="${rightAccent}">${escapeXml(rightText)}</text>` +
    `</g>` +
    `</svg>`
  );
}

/**
 * Render an Atom 1.0 XML feed for a station's decoded OHFD spots & telemetry.
 */
export function renderAtomFeedXml(stationLabel, spots, primaryHost, nowSec) {
  const base = `https://${primaryHost}`;
  const stationUrl = `${base}/s/${encodeURIComponent(stationLabel)}`;
  const selfUrl = `${base}/feed/${encodeURIComponent(stationLabel)}.xml`;
  const updated = spots.length > 0
    ? new Date(spots[0].ts * 1000).toISOString()
    : new Date(nowSec * 1000).toISOString();

  const entries = spots.map((s) => {
    const txFull = s.tx_ssid ? `${s.tx_call}-${s.tx_ssid}` : s.tx_call;
    const snrStr = `${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB`;
    const telemStr = formatTelemetrySummary(s);
    const title = `[${s.band} ${s.tier} ${snrStr}] ${txFull} via ${s.rx_call}${telemStr ? ` — ${telemStr}` : ""}`;
    const distPart = s.distance_km !== null ? `${s.distance_km} km` : "unknown distance";
    const pwrPart = s.tx_pwr_dbm !== null ? `${s.tx_pwr_dbm > 0 ? "+" : ""}${s.tx_pwr_dbm} dBm` : "N/A";
    const summaryParts = [
      `TX: ${txFull} (${s.tx_grid || "NO_FIX"}) at ${pwrPart}`,
      `RX: ${s.rx_call} (${s.rx_grid}) · ${distPart}`,
      `Band: ${s.band} (${(s.freq_hz / 1e6).toFixed(4)} MHz) · ${s.tier} · SNR ${snrStr}`,
      `Schema ${s.schema_id} (${schemaName(s.schema_id)})${telemStr ? `: ${telemStr}` : ""}`,
    ];
    return [
      "  <entry>",
      `    <id>tag:${escapeXml(primaryHost)},2026:spot/${escapeXml(s.id)}</id>`,
      `    <title>${escapeXml(title)}</title>`,
      `    <updated>${escapeXml(s.ts_utc)}</updated>`,
      `    <link rel="alternate" href="${escapeXml(stationUrl)}" />`,
      `    <summary type="text">${escapeXml(summaryParts.join(" | "))}</summary>`,
      "  </entry>",
    ].join("\n");
  });

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(selfUrl)}</id>`,
    `  <title>${escapeXml(`OHFD Telemetry — ${stationLabel}`)}</title>`,
    `  <subtitle>${escapeXml(`Live decoded OHFD30/OHFD60/OHFD120 spots and telemetry for ${stationLabel} on ${primaryHost}`)}</subtitle>`,
    `  <updated>${escapeXml(updated)}</updated>`,
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(selfUrl)}" />`,
    `  <link rel="alternate" type="text/html" href="${escapeXml(stationUrl)}" />`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}
