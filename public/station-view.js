/**
 * OHFD.ORG Station Telemetry Dashboard (/s/:call and /s)
 * Pure-SVG responsive time-series charts, live sensor readout cards,
 * Schema 0 capability & Schema 2 alarm decoders, and copy-paste
 * Home Assistant / Grafana / CSV / Badge / Atom integrations.
 */

import { bandColor, snrColor } from "./geodesic.js";

const SCHEMA_NAMES = {
  0: "Beacon / Status",
  1: "Balloon / Mobile",
  2: "Weather / Solar Site",
  3: "APRS T# Telemetry",
  4: "Short Text / POTA",
  5: "Self-Spot & Rendezvous",
  6: "Precision Pos / Check-In",
  7: "Control Plane (Page/ACK/EmComm)",
};

const CAPS_BITS = [
  [0x01, "QRP", "Low-power QRP station"],
  [0x02, "POTA", "Parks on the Air"],
  [0x04, "SOTA", "Summits on the Air"],
  [0x08, "IGATE", "APRS-IS / SondeHub / PSKReporter iGate"],
  [0x10, "BBS", "Hosting OHF-2800 BBS / mailbox"],
  [0x20, "WINLINK", "Hosting OHF-2800 Winlink relay"],
  [0x40, "WIDE", "Listening for 2.8 kHz wide OHF-2800 ARQ QSOs"],
  [0x80, "SPOTTER", "Reporting OHFD spots as a skimmer"],
];

const ALARM_BITS = [
  [0x01, "MAINS_OK", "ok"],
  [0x02, "SOLAR_CHG", "accent"],
  [0x04, "LOW_BATT", "warn"],
  [0x08, "TEMP_ALM", "err"],
  [0x10, "TAMPER", "err"],
  [0x20, "AUX", "accent"],
];

const SHORT_TEXT_CATS = {
  0: "General",
  1: "POTA",
  2: "SOTA",
  3: "EmComm",
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function formatAge(ageSec) {
  if (ageSec === null || ageSec === undefined) return "—";
  if (ageSec < 60) return `${ageSec}s ago`;
  if (ageSec < 3600) return `${Math.floor(ageSec / 60)}m ago`;
  if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}h ago`;
  return `${Math.floor(ageSec / 86400)}d ago`;
}

function formatUtcShort(ts) {
  const d = new Date(ts * 1000);
  return d.toISOString().slice(5, 16).replace("T", " ") + "Z";
}

function formatUtcAxis(ts, spanSec) {
  const d = new Date(ts * 1000);
  if (spanSec <= 36 * 3600) return d.toISOString().slice(11, 16) + "Z";
  return d.toISOString().slice(5, 10);
}

function formatPower(dbm) {
  if (dbm === null || dbm === undefined) return "N/A";
  const mw = Math.pow(10, dbm / 10);
  let human;
  if (mw >= 1000) human = `${(mw / 1000).toFixed(1)} W`;
  else if (mw >= 1) human = `${mw < 10 ? mw.toFixed(1) : Math.round(mw)} mW`;
  else human = `${Math.round(mw * 1000)} µW`;
  return `${dbm > 0 ? "+" : ""}${dbm} dBm (${human})`;
}

function makeCopyButton(textProvider, label = "Copy") {
  const btn = el("button", {
    class: "btn tiny",
    type: "button",
    text: label,
    onclick: async () => {
      const val = typeof textProvider === "function" ? textProvider() : textProvider;
      try {
        await navigator.clipboard.writeText(val);
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = label; }, 1300);
      } catch {
        btn.textContent = "Select & Copy";
        setTimeout(() => { btn.textContent = label; }, 1600);
      }
    },
  });
  return btn;
}

function renderTelemetryChips(telem) {
  if (!telem) return [];
  const chips = [];
  if (telem.activity || telem.mode) {
    const fMhz = typeof telem.freq_hz === "number" ? `${(telem.freq_hz / 1e6).toFixed(4)} MHz` : "";
    chips.push(`📍 ${[fMhz, telem.mode || "", telem.activity || ""].filter(Boolean).join(" ")}`);
  }
  if (telem.check_in_status_label && telem.check_in_status_label !== "NONE") {
    chips.push(`🧭 ${telem.check_in_status_label}`);
  }
  if (telem.target_call) {
    chips.push(`📣 PAGE ${telem.target_call}${telem.reason_label ? ` ${telem.reason_label}` : ""}`);
  }
  if (typeof telem.severity === "number") {
    chips.push(`🚨 EMCOMM sev=${telem.severity}`);
  }
  if (telem.call_suffix) chips.push(`EXT ${telem.call_suffix}`);
  if (telem.voltage_v !== undefined) chips.push(`⚡ ${telem.voltage_v} V`);
  if (telem.temp_c !== undefined) chips.push(`🌡 ${telem.temp_c} °C`);
  if (telem.pressure_hpa !== undefined) chips.push(`⏱ ${telem.pressure_hpa} hPa`);
  if (telem.humidity_pct !== undefined) chips.push(`💧 ${telem.humidity_pct}%`);
  if (telem.wind_kt !== undefined) chips.push(`🌬 ${telem.wind_kt} kt`);
  if (telem.altitude_m !== undefined) chips.push(`🎈 ${telem.altitude_m} m`);
  if (telem.speed_kt !== undefined) chips.push(`💨 ${telem.speed_kt} kt`);
  if (telem.tag) chips.push(`🏷 ${telem.tag}`);
  if (telem.text) chips.push(`💬 ${telem.text}`);
  if (Array.isArray(telem.channels)) chips.push(`T# ${telem.channels.join(",")}`);
  if (typeof telem.caps === "number" && telem.caps > 0) {
    const flags = CAPS_BITS.filter(([b]) => (telem.caps & b) !== 0).map(([, n]) => n);
    if (flags.length > 0) chips.push(`📡 ${flags.join("/")}`);
  }
  return chips.map((c) => el("span", { class: "telem-chip", text: c }));
}

/**
 * Pure-SVG responsive time-series line/scatter chart with interactive hover tooltip.
 * points: Array<{ ts: number, value: number, label?: string, color?: string, sub?: string }>
 */
function buildTimeSeriesChart({
  title,
  unit = "",
  color = "#38bdf8",
  points,
  yMinPad = null,
  yMaxPad = null,
  refLines = [],
  seriesList = null,
}) {
  const allPts = seriesList
    ? seriesList.flatMap((s) => s.points)
    : points;

  const W = 540;
  const H = 195;
  const padL = 48;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const tsVals = allPts.map((p) => p.ts);
  const yVals = allPts.map((p) => p.value);
  let tMin = Math.min(...tsVals);
  let tMax = Math.max(...tsVals);
  if (tMax - tMin < 60) {
    tMin -= 300;
    tMax += 300;
  }

  let yMin = Math.min(...yVals, ...refLines.map((r) => r.y));
  let yMax = Math.max(...yVals, ...refLines.map((r) => r.y));
  if (yMinPad !== null) yMin = Math.min(yMin, yMinPad);
  if (yMaxPad !== null) yMax = Math.max(yMax, yMaxPad);
  if (Math.abs(yMax - yMin) < 1e-6) {
    yMin -= 1;
    yMax += 1;
  } else {
    const margin = (yMax - yMin) * 0.12;
    yMin -= margin;
    yMax += margin;
  }

  const xOf = (ts) => padL + ((ts - tMin) / (tMax - tMin)) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const wrap = el("div", { class: "chart-card" });
  const latestPt = allPts.reduce((a, b) => (b.ts >= a.ts ? b : a), allPts[0]);
  const latestStr = seriesList
    ? `${allPts.length} pts`
    : `${latestPt.value}${unit ? ` ${unit}` : ""}`;

  wrap.appendChild(
    el("div", { class: "chart-head" }, [
      el("span", { class: "chart-title", text: title }),
      el("span", { class: "chart-val mono", style: `color:${color};`, text: latestStr }),
    ])
  );

  const svgWrap = el("div", { class: "chart-svg-wrap" });
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img", "aria-label": title });
  const tip = el("div", { class: "chart-tooltip" });

  // Horizontal gridlines & Y ticks (4 intervals)
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const frac = i / ticks;
    const val = yMin + (1 - frac) * (yMax - yMin);
    const y = padT + frac * plotH;
    svg.appendChild(svgEl("line", {
      x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
      stroke: "#1b2838", "stroke-width": 1,
    }));
    const lbl = svgEl("text", {
      x: padL - 6, y: (y + 3.5).toFixed(1),
      fill: "#8ea1b8", "font-size": 10, "text-anchor": "end",
      "font-family": "ui-monospace, SFMono-Regular, monospace",
    });
    const prec = Math.abs(yMax - yMin) < 10 ? 1 : 0;
    lbl.textContent = val.toFixed(prec);
    svg.appendChild(lbl);
  }

  // Reference lines (e.g., -24 dB deep SNR)
  for (const rl of refLines) {
    const y = yOf(rl.y);
    if (y >= padT && y <= padT + plotH) {
      svg.appendChild(svgEl("line", {
        x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
        stroke: rl.color || "#64748b", "stroke-width": 1,
        "stroke-dasharray": "4 4", opacity: 0.75,
      }));
      if (rl.label) {
        const t = svgEl("text", {
          x: W - padR - 4, y: (y - 4).toFixed(1),
          fill: rl.color || "#94a3b8", "font-size": 9.5, "text-anchor": "end",
          "font-family": "ui-monospace, SFMono-Regular, monospace",
        });
        t.textContent = rl.label;
        svg.appendChild(t);
      }
    }
  }

  // X ticks (3 labels: start, mid, end)
  const spanSec = tMax - tMin;
  for (const frac of [0, 0.5, 1]) {
    const ts = tMin + frac * spanSec;
    const x = padL + frac * plotW;
    const anchor = frac === 0 ? "start" : frac === 1 ? "end" : "middle";
    const lbl = svgEl("text", {
      x: x.toFixed(1), y: H - 8,
      fill: "#8ea1b8", "font-size": 10, "text-anchor": anchor,
      "font-family": "ui-monospace, SFMono-Regular, monospace",
    });
    lbl.textContent = formatUtcAxis(ts, spanSec);
    svg.appendChild(lbl);
  }

  const seriesToDraw = seriesList || [{ name: title, color, points, area: true }];

  for (const s of seriesToDraw) {
    const sorted = [...s.points].sort((a, b) => a.ts - b.ts);
    if (sorted.length >= 2) {
      const polyPts = sorted.map((p) => `${xOf(p.ts).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
      if (s.area) {
        const firstX = xOf(sorted[0].ts).toFixed(1);
        const lastX = xOf(sorted[sorted.length - 1].ts).toFixed(1);
        const baseY = (padT + plotH).toFixed(1);
        svg.appendChild(svgEl("polygon", {
          points: `${firstX},${baseY} ${polyPts} ${lastX},${baseY}`,
          fill: s.color,
          opacity: 0.12,
        }));
      }
      svg.appendChild(svgEl("polyline", {
        points: polyPts,
        fill: "none",
        stroke: s.color,
        "stroke-width": 2,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
      }));
    }

    for (const p of sorted) {
      const cx = xOf(p.ts);
      const cy = yOf(p.value);
      const dotColor = p.color || s.color;
      const dot = svgEl("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: sorted.length > 60 ? 3.0 : 4.0,
        fill: dotColor,
        stroke: "#0b1017",
        "stroke-width": 1.4,
        style: "cursor:pointer;",
      });
      const showTip = (ev) => {
        tip.replaceChildren(
          el("div", { class: "mono", style: `font-weight:700;color:${dotColor};` },
            `${s.name ? `${s.name}: ` : ""}${p.value}${unit ? ` ${unit}` : ""}`),
          el("div", { class: "mono small muted", text: formatUtcShort(p.ts) }),
          p.sub ? el("div", { class: "small", text: p.sub }) : null
        );
        const rect = svgWrap.getBoundingClientRect();
        const left = Math.min(rect.width - 190, Math.max(8, ev.clientX - rect.left + 10));
        const top = Math.max(6, ev.clientY - rect.top - 52);
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
        tip.style.display = "block";
      };
      dot.addEventListener("mouseenter", showTip);
      dot.addEventListener("mousemove", showTip);
      dot.addEventListener("mouseleave", () => { tip.style.display = "none"; });
      svg.appendChild(dot);
    }
  }

  svgWrap.appendChild(svg);
  svgWrap.appendChild(tip);
  wrap.appendChild(svgWrap);

  if (seriesList) {
    const leg = el("div", { class: "chart-legend" });
    for (const s of seriesList) {
      leg.appendChild(
        el("span", { class: "legend-item mono small" }, [
          el("i", { class: "legend-swatch", style: `background:${s.color};` }),
          s.name,
        ])
      );
    }
    wrap.appendChild(leg);
  }

  return wrap;
}

/**
 * Build copy-paste Home Assistant configuration.yaml snippet for a station.
 */
function buildHomeAssistantYaml(call, origin) {
  const safeSlug = call.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const url = `${origin}/api/v1/station/${encodeURIComponent(call)}/latest`;
  return `# configuration.yaml — Home Assistant REST Telemetry Sensor for ${call}
# Polls OHFD.ORG every 2 minutes over HTTPS (zero API key required).
rest:
  - resource: "${url}"
    scan_interval: 120
    sensor:
      - name: "OHFD ${call} Temperature"
        unique_id: ohfd_${safeSlug}_temp_c
        value_template: "{{ value_json.latest.temp_c if value_json.found else none }}"
        unit_of_measurement: "°C"
        device_class: temperature
        state_class: measurement

      - name: "OHFD ${call} Pressure"
        unique_id: ohfd_${safeSlug}_pressure_hpa
        value_template: "{{ value_json.latest.pressure_hpa if value_json.found else none }}"
        unit_of_measurement: "hPa"
        device_class: atmospheric_pressure
        state_class: measurement

      - name: "OHFD ${call} Humidity"
        unique_id: ohfd_${safeSlug}_humidity_pct
        value_template: "{{ value_json.latest.humidity_pct if value_json.found else none }}"
        unit_of_measurement: "%"
        device_class: humidity
        state_class: measurement

      - name: "OHFD ${call} Supply Voltage"
        unique_id: ohfd_${safeSlug}_voltage_v
        value_template: "{{ value_json.latest.voltage_v if value_json.found else none }}"
        unit_of_measurement: "V"
        device_class: voltage
        state_class: measurement

      - name: "OHFD ${call} Last RX SNR"
        unique_id: ohfd_${safeSlug}_snr_db
        value_template: "{{ value_json.latest.snr_db if value_json.found else none }}"
        unit_of_measurement: "dB"
        json_attributes_path: "$.latest"
        json_attributes:
          - rx_call
          - band
          - tier
          - distance_km
          - tag
          - text
          - ts_utc`;
}

/**
 * Build Grafana Infinity Data Source setup instructions for a station.
 */
function buildGrafanaGuide(call, origin) {
  const csvUrl = `${origin}/api/v1/spots.csv?tx_call=${encodeURIComponent(call)}&since_sec=604800&limit=500`;
  const jsonUrl = `${origin}/api/v1/station/${encodeURIComponent(call)}/latest`;
  return `# Grafana (Free Infinity Data Source Plugin — No Database Needed)
# 1. Install the official "Infinity" data source plugin (yesoreyeram-infinity-datasource).
# 2. Add a Time Series panel -> Data source: Infinity:
#    Type:   CSV
#    Parser: Backend (or Default)
#    Source: URL
#    Method: GET
#    URL:    ${csvUrl}
#
# 3. Under "Parsing options & Result fields" -> Columns:
#    - ts_utc        -> Type: Time
#    - temp_c        -> Type: Number
#    - pressure_hpa  -> Type: Number
#    - humidity_pct  -> Type: Number
#    - voltage_v     -> Type: Number
#    - snr_db        -> Type: Number
#
# 4. For Stat / Gauge panels showing current readings, use JSON URL:
#    ${jsonUrl}
#    Rows/Root: latest`;
}

export class StationViewController {
  constructor(rootEl, { onNavigateStation, onNavigateSpots }) {
    this.rootEl = rootEl;
    this.onNavigateStation = onNavigateStation;
    this.onNavigateSpots = onNavigateSpots;
    this.callsign = "";
    this.sinceSec = 604800; // default 7 days
    this.schemaFilter = "";
    this.activeConnectTab = "ha";
    this.latestData = null;
    this.historyData = null;
    this.recentStations = [];
  }

  async open(callsign = "") {
    this.callsign = (callsign || "").trim().toUpperCase();
    if (!this.callsign) {
      await this.loadDirectoryPicker();
      return;
    }
    await this.loadStationData();
  }

  async refreshIfActive() {
    if (this.callsign) {
      await this.loadStationData(true);
    } else {
      await this.loadDirectoryPicker();
    }
  }

  async loadDirectoryPicker() {
    this.rootEl.replaceChildren(
      el("div", { class: "card" }, [
        el("div", { class: "card-header" }, [
          el("h2", { text: "OHFD Station Telemetry Hub" }),
          el("span", { class: "small muted", text: "Select an active transmitter or enter any callsign" }),
        ]),
        el("div", { class: "muted small", text: "Loading active transmitters..." }),
      ])
    );

    try {
      const res = await fetch("/api/v1/spots?limit=300");
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "API error");

      const byStation = new Map();
      for (const s of data.spots || []) {
        const key = s.tx_ssid ? `${s.tx_call}-${s.tx_ssid}` : s.tx_call;
        if (!byStation.has(key)) {
          byStation.set(key, {
            call: key,
            grid: s.tx_grid || "NO_FIX",
            lastTs: s.ts,
            lastBand: s.band,
            lastTier: s.tier,
            lastSnr: s.snr_db,
            lastRx: s.rx_call,
            schemaId: s.schema_id,
            telemetry: s.telemetry,
            count: 0,
            schemas: new Set(),
          });
        }
        const st = byStation.get(key);
        st.count++;
        st.schemas.add(s.schema_id);
      }
      this.recentStations = [...byStation.values()];
      this.renderPicker();
    } catch (err) {
      this.rootEl.replaceChildren(
        el("div", { class: "card" }, [
          el("div", { class: "empty-state", text: `Failed to load active stations: ${err.message}` }),
        ])
      );
    }
  }

  renderPicker() {
    const input = el("input", {
      type: "search",
      class: "spot-input mono",
      style: "width:240px;",
      placeholder: "Enter callsign (e.g. NT7S or NT7S-2)...",
      maxlength: 16,
      autocomplete: "off",
      spellcheck: "false",
    });
    const go = () => {
      const val = input.value.trim().toUpperCase();
      if (val) this.onNavigateStation(val);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") go();
    });

    const pickerCard = el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: "OHFD Station Telemetry Hub" }),
        el("div", { class: "filter-row" }, [
          input,
          el("button", { class: "btn tiny primary", text: "Open Station →", onclick: go }),
        ]),
      ]),
      el("p", {
        class: "small muted",
        style: "margin-top:0;",
        text: "Every OHFD transmitter gets a live telemetry page (/s/CALL), time-series sensor charts, Home Assistant & Grafana feeds, CSV export, Atom RSS feed, and an embeddable SVG badge.",
      }),
    ]);

    if (this.recentStations.length === 0) {
      pickerCard.appendChild(
        el("div", { class: "empty-state", text: "No transmitting stations logged in the last 30 days yet." })
      );
    } else {
      const grid = el("div", { class: "station-picker-grid" });
      const nowSec = Math.floor(Date.now() / 1000);
      for (const st of this.recentStations) {
        const age = Math.max(0, nowSec - st.lastTs);
        const dotCls = age <= 3600 ? "online" : age <= 86400 ? "listed" : "stale";
        const card = el("a", {
          href: `/s/${encodeURIComponent(st.call)}`,
          class: "station-pick-card",
          onclick: (ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            this.onNavigateStation(st.call);
          },
        }, [
          el("div", { class: "station-pick-top" }, [
            el("span", { class: "mono", style: "font-weight:700;font-size:1.05rem;color:var(--text);" }, [
              el("i", { class: `dot ${dotCls}`, style: "margin-right:0.45rem;" }),
              st.call,
            ]),
            el("span", { class: "mono small muted", text: st.grid }),
          ]),
          el("div", { class: "mono small", style: "margin-top:0.35rem;" }, [
            el("span", { style: `color:${snrColor(st.lastSnr)};font-weight:700;`, text: `${st.lastSnr > 0 ? "+" : ""}${st.lastSnr} dB` }),
            el("span", { class: "muted", text: ` · ${st.lastBand} ${st.lastTier} via ${st.lastRx} · ${formatAge(age)}` }),
          ]),
          el("div", { style: "margin-top:0.45rem;" }, [
            ...renderTelemetryChips(st.telemetry),
            el("span", { class: "band-pill", text: `${st.count} spot${st.count === 1 ? "" : "s"}` }),
          ]),
        ]);
        grid.appendChild(card);
      }
      pickerCard.appendChild(grid);
    }

    this.rootEl.replaceChildren(pickerCard);
  }

  async loadStationData(silent = false) {
    if (!silent) {
      this.rootEl.replaceChildren(
        el("div", { class: "card" }, [
          el("div", { class: "muted small mono", text: `Loading live telemetry for ${this.callsign}...` }),
        ])
      );
    }

    const qs = new URLSearchParams();
    qs.set("tx_call", this.callsign);
    qs.set("limit", "500");
    if (this.sinceSec) qs.set("since_sec", String(this.sinceSec));
    if (this.schemaFilter !== "") qs.set("schema", this.schemaFilter);

    try {
      const [latestRes, histRes] = await Promise.all([
        fetch(`/api/v1/station/${encodeURIComponent(this.callsign)}/latest`),
        fetch(`/api/v1/spots?${qs}`),
      ]);
      const latestJson = await latestRes.json();
      const histJson = await histRes.json();
      if (!latestJson.ok) throw new Error(latestJson.error || "Station API error");
      if (!histJson.ok) throw new Error(histJson.error || "Spots API error");

      this.latestData = latestJson;
      this.historyData = histJson;
      this.renderStation();
    } catch (err) {
      this.rootEl.replaceChildren(
        el("div", { class: "card" }, [
          el("div", { class: "empty-state", text: `Failed to load station ${this.callsign}: ${err.message}` }),
        ])
      );
    }
  }

  renderStation() {
    const d = this.latestData;
    const spots = this.historyData?.spots || [];
    const latest = d.latest;
    const stats = d.stats || {};
    const origin = window.location.origin;

    const switchInput = el("input", {
      type: "search",
      class: "spot-input mono",
      style: "width:155px;",
      placeholder: "Switch callsign...",
      maxlength: 16,
      autocomplete: "off",
      spellcheck: "false",
    });
    switchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        const val = switchInput.value.trim().toUpperCase();
        if (val) this.onNavigateStation(val);
      }
    });

    const winSelect = el("select", { class: "btn tiny", "aria-label": "Telemetry window" }, [
      el("option", { value: "21600", text: "6 hours" }),
      el("option", { value: "86400", text: "24 hours" }),
      el("option", { value: "604800", text: "7 days" }),
      el("option", { value: "", text: "All (30d)" }),
    ]);
    winSelect.value = this.sinceSec ? String(this.sinceSec) : "";
    winSelect.addEventListener("change", () => {
      this.sinceSec = winSelect.value ? Number(winSelect.value) : 0;
      this.loadStationData();
    });

    const schemaSelect = el("select", { class: "btn tiny", "aria-label": "Schema filter" }, [
      el("option", { value: "", text: "All Schemas" }),
      ...Object.entries(SCHEMA_NAMES).map(([id, name]) =>
        el("option", { value: id, text: `S${id}: ${name}` })
      ),
    ]);
    schemaSelect.value = this.schemaFilter;
    schemaSelect.addEventListener("change", () => {
      this.schemaFilter = schemaSelect.value;
      this.loadStationData();
    });

    const dotCls = !latest
      ? "offline"
      : d.age_sec <= 3600
        ? "online"
        : d.age_sec <= 86400
          ? "listed"
          : "stale";

    const baseCall = d.base_call || d.station.replace(/-(?:[0-9]|1[0-5])$/, "");
    const activeSsid = d.ssid ?? null;
    const ssidSet = new Set(stats.ssids_seen || []);
    if (activeSsid !== null) ssidSet.add(activeSsid);
    const ssidsList = [...ssidSet].sort((a, b) => a - b);

    const ssidPills = [];
    if (ssidsList.length > 0) {
      ssidPills.push(
        el("a", {
          href: `/s/${encodeURIComponent(baseCall)}`,
          class: `chip${activeSsid === null ? " active" : ""}`,
          title: `Show all SSIDs for ${baseCall}`,
          text: "All SSIDs",
          style: "text-decoration:none;",
          onclick: (ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            this.onNavigateStation(baseCall);
          },
        })
      );
      for (const s of ssidsList) {
        const target = `${baseCall}-${s}`;
        ssidPills.push(
          el("a", {
            href: `/s/${encodeURIComponent(target)}`,
            class: `chip${activeSsid === s ? " active" : ""}`,
            title: `Filter strictly to ${target}`,
            text: `-${s}`,
            style: "text-decoration:none;",
            onclick: (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              this.onNavigateStation(target);
            },
          })
        );
      }
    }

    // Header toolbar card
    const headerCard = el("div", { class: "card" }, [
      el("div", { class: "card-header", style: "margin-bottom:0;" }, [
        el("div", { style: "display:flex;align-items:center;gap:0.65rem;flex-wrap:wrap;" }, [
          el("span", { class: `dot ${dotCls}` }),
          el("span", { class: "mono", style: "font-size:1.35rem;font-weight:700;color:var(--text);", text: d.station }),
          latest?.tx_grid
            ? el("span", { class: "band-pill", text: latest.tx_grid })
            : null,
          ...(stats.bands_seen || []).map((b) =>
            el("span", {
              class: "band-pill",
              style: `border-color:${bandColor(b)};color:${bandColor(b)};`,
              text: b,
            })
          ),
          ...(ssidPills.length > 0
            ? [el("div", { class: "filter-row", style: "margin-left:0.25rem;" }, ssidPills)]
            : []),
        ]),
        el("div", { class: "filter-row" }, [
          switchInput,
          winSelect,
          schemaSelect,
          el("button", { class: "btn tiny", text: "Refresh", onclick: () => this.loadStationData() }),
          el("a", {
            href: "/s",
            class: "btn tiny",
            text: "All Stations",
            onclick: (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              this.onNavigateStation("");
            },
          }),
          el("a", {
            href: "/spots",
            class: "btn tiny primary",
            text: "Propagation Map →",
            onclick: (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              this.onNavigateSpots(d.station);
            },
          }),
        ]),
      ]),
    ]);

    // 4-up KPI Summary Strip
    const kpiGrid = el("div", { class: "grid-4", style: "margin-bottom:1.1rem;" }, [
      el("div", { class: "stat-box" }, [
        el("div", { class: "stat-label", text: "Last Decoded" }),
        el("div", { class: "stat-val", text: latest ? formatAge(d.age_sec) : "Never (30d)" }),
        el("div", {
          class: "small muted mono",
          text: latest ? `${latest.band} ${latest.tier} via ${latest.rx_call}` : "No spots in D1",
        }),
      ]),
      el("div", { class: "stat-box" }, [
        el("div", { class: "stat-label", text: "Latest / Deepest SNR" }),
        el("div", {
          class: "stat-val",
          style: latest ? `color:${snrColor(latest.snr_db)};` : "",
          text: latest ? `${latest.snr_db > 0 ? "+" : ""}${latest.snr_db} dB` : "—",
        }),
        el("div", {
          class: "small muted mono",
          text: stats.deepest_snr_db !== null && stats.deepest_snr_db !== undefined
            ? `Deepest: ${stats.deepest_snr_db} dB · Best: ${stats.best_snr_db > 0 ? "+" : ""}${stats.best_snr_db} dB`
            : "—",
        }),
      ]),
      el("div", { class: "stat-box" }, [
        el("div", { class: "stat-label", text: "Decoded Spots (24h / 30d)" }),
        el("div", { class: "stat-val", text: `${stats.spots_24h ?? 0} / ${stats.spots_30d ?? 0}` }),
        el("div", {
          class: "small muted mono",
          text: `Heard by ${stats.skimmers_30d ?? 0} skimmer${stats.skimmers_30d === 1 ? "" : "s"}`,
        }),
      ]),
      el("div", { class: "stat-box" }, [
        el("div", { class: "stat-label", text: "Max Reach / Efficiency" }),
        el("div", {
          class: "stat-val",
          text: stats.max_distance_km !== null && stats.max_distance_km !== undefined
            ? `${Math.round(stats.max_distance_km).toLocaleString()} km`
            : "—",
        }),
        el("div", {
          class: "small muted mono",
          text: stats.best_km_per_mw !== null && stats.best_km_per_mw !== undefined
            ? `Best: ${Number(stats.best_km_per_mw).toLocaleString()} km/mW`
            : latest ? formatPower(latest.tx_pwr_dbm) : "—",
        }),
      ]),
    ]);

    const children = [headerCard, kpiGrid];

    // Live Latest Telemetry Readout Card
    if (latest) {
      children.push(this.renderLatestTelemetryCard(latest, d.telemetry));
    } else {
      children.push(
        el("div", { class: "card" }, [
          el("div", { class: "empty-state" }, [
            `No OHFD spots logged for ${d.station} in the last 30 days. `,
            "Transmit a Schema 0/1/2/3/4 OHFD frame on any canonical band and as soon as a skimmer decodes it, live telemetry cards and charts will appear here automatically.",
          ]),
        ])
      );
    }

    // Time-Series Charts Card
    if (spots.length > 0) {
      children.push(this.renderChartsCard(spots));
    }

    // Decoded Tags / Short Text Message Log (if any)
    const msgSpots = spots.filter((s) => s.telemetry && (s.telemetry.tag || s.telemetry.text));
    if (msgSpots.length > 0) {
      children.push(this.renderMessagesCard(msgSpots));
    }

    // Connect Your Data (Home Assistant / Grafana / API / Badge / RSS)
    children.push(this.renderConnectCard(d.station, origin));

    // Recent Raw Frames Table
    if (spots.length > 0) {
      children.push(this.renderHistoryTableCard(spots));
    }

    this.rootEl.replaceChildren(...children);
  }

  renderLatestTelemetryCard(latest, rawTelem) {
    const tiles = [];

    if (latest.temp_c !== null) {
      tiles.push(this.makeSensorTile("Temperature", `${latest.temp_c} °C`, `${latest.temp_f} °F`, "#f59e0b"));
    }
    if (latest.pressure_hpa !== null) {
      const inHg = (latest.pressure_hpa * 0.02953).toFixed(2);
      tiles.push(this.makeSensorTile("Barometric Pressure", `${latest.pressure_hpa} hPa`, `${inHg} inHg`, "#38bdf8"));
    }
    if (latest.humidity_pct !== null) {
      tiles.push(this.makeSensorTile("Relative Humidity", `${latest.humidity_pct}%`, "Ambient RH", "#60a5fa"));
    }
    if (latest.voltage_v !== null) {
      tiles.push(this.makeSensorTile("Supply / Battery", `${latest.voltage_v} V`, "DC rail / supercap", "#34d399"));
    }
    if (latest.wind_kt !== null) {
      const mph = Math.round(latest.wind_kt * 1.15078);
      tiles.push(this.makeSensorTile("Wind Speed", `${latest.wind_kt} kt`, `${mph} mph`, "#94a3b8"));
    }
    if (latest.altitude_m !== null) {
      const ft = Math.round(latest.altitude_m * 3.28084).toLocaleString();
      tiles.push(this.makeSensorTile("Altitude", `${latest.altitude_m.toLocaleString()} m`, `${ft} ft`, "#a78bfa"));
    }
    if (latest.speed_kt !== null) {
      const kmh = Math.round(latest.speed_kt * 1.852);
      tiles.push(this.makeSensorTile("Groundspeed", `${latest.speed_kt} kt`, `${kmh} km/h`, "#38bdf8"));
    }
    if (latest.tag) {
      tiles.push(this.makeSensorTile("Beacon Tag (Schema 0)", `"${latest.tag}"`, `${latest.tier} · ${latest.band}`, "#34d399"));
    }
    if (latest.text) {
      const cat = SHORT_TEXT_CATS[latest.category] || "Text";
      tiles.push(this.makeSensorTile(`Short Text (${cat})`, `"${latest.text}"`, `Schema 4 · ${latest.tier}`, "#38bdf8"));
    }
    if (latest.ch0 !== null) {
      tiles.push(this.makeSensorTile("APRS T# Ch 0..3", `${latest.ch0}, ${latest.ch1}, ${latest.ch2}, ${latest.ch3}`, "4 × 8-bit analog", "#a78bfa"));
    }
    if (latest.bits38) {
      tiles.push(this.makeSensorTile("Raw 38-bit Payload", `0x${latest.bits38}`, "Schema 7 experimental", "#e879f9"));
    }
    if (tiles.length === 0) {
      tiles.push(this.makeSensorTile("TX Power", formatPower(latest.tx_pwr_dbm), `Schema ${latest.schema_id}: ${latest.schema_name}`, "#38bdf8"));
      tiles.push(this.makeSensorTile("Last Path", `${latest.tx_grid || "NO_FIX"} → ${latest.rx_call}`, latest.distance_km ? `${latest.distance_km} km` : latest.rx_grid, "#34d399"));
    }

    const extraBadges = [];
    if (latest.gps_live !== null) {
      extraBadges.push(el("span", {
        class: `flag-pill ${latest.gps_live ? "ok" : "warn"}`,
        text: latest.gps_live ? "GPS: LIVE FIX" : "GPS: CACHED",
      }));
    }
    if (latest.alarm_flags !== null && latest.alarm_flags > 0) {
      for (const [bit, label, tone] of ALARM_BITS) {
        if ((latest.alarm_flags & bit) !== 0) {
          extraBadges.push(el("span", { class: `flag-pill ${tone}`, text: label }));
        }
      }
    }
    if (latest.caps !== null && latest.caps > 0) {
      for (const [bit, label, desc] of CAPS_BITS) {
        if ((latest.caps & bit) !== 0) {
          extraBadges.push(el("span", { class: "flag-pill accent", title: desc, text: `CAP: ${label}` }));
        }
      }
    }
    if (latest.digital_bits !== null) {
      extraBadges.push(el("span", {
        class: "flag-pill accent",
        text: `DIO: 0b${latest.digital_bits.toString(2).padStart(6, "0")}`,
      }));
    }

    return el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: `Latest Decoded Telemetry — Schema ${latest.schema_id} (${latest.schema_name})` }),
        el("span", { class: "mono small muted", text: `${formatUtcShort(latest.ts)} · ${formatPower(latest.tx_pwr_dbm)}` }),
      ]),
      el("div", { class: "sensor-grid" }, tiles),
      extraBadges.length > 0
        ? el("div", { class: "flag-row", style: "margin-top:0.75rem;" }, extraBadges)
        : null,
      rawTelem
        ? null
        : el("p", {
          class: "small muted",
          style: "margin:0.65rem 0 0;",
          text: "Tip: Send Schema 2 (Weather), Schema 1 (Balloon), Schema 3 (APRS T#), or Schema 0/4 tags to populate live sensor readouts and telemetry curves automatically.",
        }),
    ]);
  }

  makeSensorTile(label, value, sub, accent) {
    return el("div", { class: "sensor-tile" }, [
      el("div", { class: "sensor-label", text: label }),
      el("div", { class: "sensor-val mono", style: `color:${accent};`, text: value }),
      el("div", { class: "sensor-sub mono small muted", text: sub }),
    ]);
  }

  renderChartsCard(spots) {
    const charts = [];

    const extract = (fn) => spots
      .map((s) => {
        const val = fn(s);
        if (typeof val !== "number" || !Number.isFinite(val)) return null;
        return {
          ts: s.ts,
          value: val,
          sub: `${s.band} ${s.tier} · ${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB via ${s.rx_call}`,
        };
      })
      .filter(Boolean);

    const tempPts = extract((s) => s.telemetry?.temp_c);
    if (tempPts.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "Temperature",
        unit: "°C",
        color: "#f59e0b",
        points: tempPts,
      }));
    }

    const pressPts = extract((s) => s.telemetry?.pressure_hpa);
    if (pressPts.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "Barometric Pressure",
        unit: "hPa",
        color: "#38bdf8",
        points: pressPts,
      }));
    }

    const voltPts = extract((s) => s.telemetry?.voltage_v);
    if (voltPts.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "Supply / Battery Voltage",
        unit: "V",
        color: "#34d399",
        points: voltPts,
      }));
    }

    const humPts = extract((s) => s.telemetry?.humidity_pct);
    if (humPts.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "Relative Humidity",
        unit: "%",
        color: "#60a5fa",
        points: humPts,
        yMinPad: 0,
        yMaxPad: 100,
      }));
    }

    const altPts = extract((s) => s.telemetry?.altitude_m);
    if (altPts.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "Altitude",
        unit: "m",
        color: "#a78bfa",
        points: altPts,
      }));
    }

    // Schema 3 APRS T# multi-channel chart
    const chColors = ["#38bdf8", "#34d399", "#f59e0b", "#e879f9"];
    const chSeries = [0, 1, 2, 3].map((idx) => ({
      name: `Ch ${idx}`,
      color: chColors[idx],
      area: false,
      points: extract((s) => Array.isArray(s.telemetry?.channels) ? s.telemetry.channels[idx] : null),
    })).filter((s) => s.points.length > 0);
    if (chSeries.length > 0) {
      charts.push(buildTimeSeriesChart({
        title: "APRS T# Analog Channels",
        unit: "",
        color: "#38bdf8",
        points: [],
        seriesList: chSeries,
      }));
    }

    // Always render RX SNR over time (dots colored by band)
    const snrPts = spots.map((s) => ({
      ts: s.ts,
      value: s.snr_db,
      color: bandColor(s.band),
      sub: `${s.band} ${s.tier} · ${formatPower(s.tx_pwr_dbm)} · via ${s.rx_call}${s.distance_km ? ` (${s.distance_km} km)` : ""}`,
    }));
    charts.push(buildTimeSeriesChart({
      title: "Received SNR Over Time (Colored by Band)",
      unit: "dB",
      color: "#38bdf8",
      points: snrPts,
      refLines: [
        { y: -24, color: "#e879f9", label: "−24 dB OHFD60 floor" },
      ],
    }));

    return el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: "Live Telemetry & Signal Charts" }),
        el("span", { class: "small muted mono", text: `${spots.length} spot${spots.length === 1 ? "" : "s"} in selected window` }),
      ]),
      el("div", { class: charts.length === 1 ? "charts-grid single" : "charts-grid" }, charts),
    ]);
  }

  renderMessagesCard(msgSpots) {
    const items = msgSpots.slice(0, 20).map((s) => {
      const msg = s.telemetry.text || s.telemetry.tag;
      const badge = s.telemetry.text
        ? `S4 ${SHORT_TEXT_CATS[s.telemetry.category] || "Text"}`
        : "S0 Tag";
      return el("div", { class: "msg-item" }, [
        el("span", { class: "mono small muted", text: formatUtcShort(s.ts) }),
        el("span", { class: "band-pill", text: badge }),
        el("span", { class: "mono", style: "font-weight:700;color:#e6edf6;", text: `"${msg}"` }),
        el("span", {
          class: "mono small",
          style: `color:${snrColor(s.snr_db)};margin-left:auto;`,
          text: `${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB · ${s.band} ${s.tier} via ${s.rx_call}`,
        }),
      ]);
    });

    return el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: "Decoded Payloads & Tags" }),
        el("span", { class: "small muted", text: `${msgSpots.length} message frame${msgSpots.length === 1 ? "" : "s"}` }),
      ]),
      el("div", { class: "msg-list" }, items),
    ]);
  }

  renderConnectCard(call, origin) {
    const encCall = encodeURIComponent(call);
    const latestUrl = `${origin}/api/v1/station/${encCall}/latest`;
    const csvUrl = `${origin}/api/v1/spots.csv?tx_call=${encCall}&since_sec=604800&limit=500`;
    const badgeUrl = `${origin}/badge/${encCall}.svg`;
    const feedUrl = `${origin}/feed/${encCall}.xml`;
    const stationUrl = `${origin}/s/${encCall}`;

    const haYaml = buildHomeAssistantYaml(call, origin);
    const grafanaText = buildGrafanaGuide(call, origin);
    const apiSnippets = `# Latest flat JSON (Home Assistant / scripts / jq)
curl -s "${latestUrl}" | jq .

# Last 7 days flattened CSV (Grafana / Pandas / Excel)
curl -s "${csvUrl}" -o ohfd-${call.toLowerCase()}.csv

# Filter raw spots JSON for this transmitter only
curl -s "${origin}/api/v1/spots?tx_call=${encCall}&limit=200" | jq .`;

    const badgeMd = `[![OHFD Telemetry ${call}](${badgeUrl})](${stationUrl})`;
    const badgeHtml = `<a href="${stationUrl}" target="_blank" rel="noopener"><img src="${badgeUrl}" alt="OHFD Live Telemetry for ${call}" /></a>`;

    const tabDefs = [
      ["ha", "Home Assistant"],
      ["grafana", "Grafana"],
      ["api", "JSON / CSV API"],
      ["badge", "QRZ Badge & RSS"],
    ];

    const bodyBox = el("div", { class: "connect-body" });

    const renderTabBody = () => {
      bodyBox.replaceChildren();
      if (this.activeConnectTab === "ha") {
        bodyBox.appendChild(
          el("p", {
            class: "small muted",
            style: "margin:0 0 0.5rem;",
            text: "Home Assistant is an open-source home automation dashboard. Drop this block into configuration.yaml and restart Home Assistant to plot your off-grid HF sensor (temperature, pressure, humidity, battery voltage, and RX SNR) natively alongside local smart-home devices — no MQTT broker or API key needed:",
          })
        );
        bodyBox.appendChild(
          el("div", { class: "code-head" }, [
            el("span", { class: "mono small muted", text: "configuration.yaml (REST integration)" }),
            makeCopyButton(haYaml, "Copy YAML"),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: haYaml }));
      } else if (this.activeConnectTab === "grafana") {
        bodyBox.appendChild(
          el("p", {
            class: "small muted",
            style: "margin:0 0 0.5rem;",
            text: "Connect Grafana directly to OHFD.ORG using the free Infinity data source plugin — no InfluxDB, Prometheus, or scraper required:",
          })
        );
        bodyBox.appendChild(
          el("div", { class: "code-head" }, [
            el("span", { class: "mono small muted", text: "Grafana Infinity Data Source Setup" }),
            makeCopyButton(grafanaText, "Copy Setup"),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: grafanaText }));
      } else if (this.activeConnectTab === "api") {
        bodyBox.appendChild(
          el("div", { class: "filter-row", style: "margin-bottom:0.65rem;" }, [
            el("a", { href: latestUrl, target: "_blank", rel: "noopener", class: "btn tiny primary", text: "Open Latest JSON ↗" }),
            el("a", { href: csvUrl, target: "_blank", rel: "noopener", class: "btn tiny", text: "Download 7d CSV ↗" }),
            makeCopyButton(apiSnippets, "Copy curl Examples"),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: apiSnippets }));
      } else {
        bodyBox.appendChild(
          el("div", { style: "margin-bottom:0.75rem;" }, [
            el("div", { class: "small muted", style: "margin-bottom:0.35rem;", text: "Live preview (auto-updates every 60s — embed on QRZ.com, blogs, or GitHub READMEs):" }),
            el("img", { src: `/badge/${encCall}.svg`, alt: `OHFD live badge for ${call}`, style: "display:block;height:24px;" }),
          ])
        );
        bodyBox.appendChild(
          el("div", { class: "code-head" }, [
            el("span", { class: "mono small muted", text: "HTML (QRZ.com Bio / Blog)" }),
            makeCopyButton(badgeHtml, "Copy HTML"),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: badgeHtml }));
        bodyBox.appendChild(
          el("div", { class: "code-head", style: "margin-top:0.75rem;" }, [
            el("span", { class: "mono small muted", text: "Markdown (GitHub README)" }),
            makeCopyButton(badgeMd, "Copy Markdown"),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: badgeMd }));
        bodyBox.appendChild(
          el("div", { class: "code-head", style: "margin-top:0.75rem;" }, [
            el("span", { class: "mono small muted", text: "Atom / RSS Feed (ntfy, IFTTT, Home Assistant Feedreader, Discord bots)" }),
            el("div", { class: "filter-row" }, [
              el("a", { href: feedUrl, target: "_blank", rel: "noopener", class: "btn tiny", text: "Open XML ↗" }),
              makeCopyButton(feedUrl, "Copy Feed URL"),
            ]),
          ])
        );
        bodyBox.appendChild(el("pre", { class: "code-block", text: feedUrl }));
      }
    };

    const tabButtons = tabDefs.map(([id, label]) => {
      const btn = el("button", {
        type: "button",
        class: `chip${this.activeConnectTab === id ? " active" : ""}`,
        text: label,
        onclick: () => {
          this.activeConnectTab = id;
          for (const b of tabButtons) b.classList.toggle("active", b === btn);
          renderTabBody();
        },
      });
      return btn;
    });

    renderTabBody();

    return el("div", { class: "card", id: "station-connect-card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: "Connect Your Data — Home Assistant, Grafana, API & Badges" }),
        el("div", { class: "filter-row" }, tabButtons),
      ]),
      bodyBox,
    ]);
  }

  renderHistoryTableCard(spots) {
    const tbl = el("table", { class: "compact-table" }, [
      el("thead", {}, el("tr", {}, [
        el("th", { text: "UTC" }),
        el("th", { text: "SSID" }),
        el("th", { text: "Tier / Band" }),
        el("th", { text: "Power" }),
        el("th", { text: "SNR" }),
        el("th", { text: "Skimmer" }),
        el("th", { text: "Distance" }),
        el("th", { text: "Schema" }),
        el("th", { text: "Decoded Payload" }),
      ])),
      el("tbody", {}, spots.slice(0, 100).map((s) => {
        const bandDot = el("i", {
          class: "legend-swatch",
          style: `background:${bandColor(s.band)};margin-right:0.35rem;vertical-align:middle;`,
        });
        const ssidTarget = `${s.tx_call}-${s.tx_ssid ?? 0}`;
        const ssidPill = el("a", {
          href: `/s/${encodeURIComponent(ssidTarget)}`,
          class: "band-pill call-link",
          title: `View ${ssidTarget} only`,
          text: `-${s.tx_ssid ?? 0}`,
          onclick: (ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            this.onNavigateStation(ssidTarget);
          },
        });
        return el("tr", {}, [
          el("td", { class: "mono small muted", text: formatUtcShort(s.ts) }),
          el("td", {}, ssidPill),
          el("td", { class: "mono small" }, [bandDot, `${s.tier} · ${s.band}`]),
          el("td", { class: "mono small", text: formatPower(s.tx_pwr_dbm) }),
          el("td", { class: "mono", style: `color:${snrColor(s.snr_db)};font-weight:600;`, text: `${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB` }),
          el("td", { class: "mono small", text: `${s.rx_call} (${s.rx_grid})` }),
          el("td", { class: "mono small", text: s.distance_km !== null ? `${s.distance_km} km` : "—" }),
          el("td", { class: "mono small muted", text: `S${s.schema_id}` }),
          el("td", {}, renderTelemetryChips(s.telemetry)),
        ]);
      })),
    ]);

    return el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h2", { text: `Recent Decoded Frames (${Math.min(spots.length, 100)} of ${spots.length})` }),
        el("a", {
          href: `/api/v1/spots.csv?tx_call=${encodeURIComponent(this.callsign)}&since_sec=${this.sinceSec || 2592000}&limit=1000`,
          target: "_blank",
          rel: "noopener",
          class: "btn tiny",
          text: "Export CSV ↓",
        }),
      ]),
      el("div", { class: "table-scroll" }, tbl),
    ]);
  }
}
