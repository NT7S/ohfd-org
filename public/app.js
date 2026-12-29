/**
 * OHFD.ORG frontend controller — QRSS-Plus Skimmer Directory,
 * pure-SVG World Map (Natural Earth 110m), Live Telemetry Feed & Sub-Milliwatt Club Leaderboard.
 */

import { WORLD_LAND_D } from "./world-land.js";
import { buildTerminatorPaths } from "./terminator.js";
import {
  BAND_COLORS,
  bandColor,
  latToY,
  lonToX,
  snrColor,
} from "./geodesic.js";
import { SpotsMapController } from "./spots-map.js";
import { StationViewController } from "./station-view.js";

const state = {
  route: "directory",
  stationCall: "",
  selectedBand: "",
  selectedRegion: "ALL",
  skimmerData: null,
  spotsData: null,
  bands: [],
  spotColorMode: "band",
  selectedLinkKey: null,
  selectedCallsign: null,
};

let spotsMap = null;
let stationView = null;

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
  if (ageSec === null || ageSec === undefined) return "listed";
  if (ageSec < 60) return `${ageSec}s ago`;
  if (ageSec < 3600) return `${Math.floor(ageSec / 60)}m ago`;
  if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}h ago`;
  return `${Math.floor(ageSec / 86400)}d ago`;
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

function formatUtcShort(ts) {
  const d = new Date(ts * 1000);
  return d.toISOString().slice(5, 16).replace("T", " ") + "Z";
}

function pskReporterUrl(callsign) {
  return `https://pskreporter.info/pskmap.html?preset&callsign=${encodeURIComponent(callsign)}&timerange=86400`;
}

function aprsFiUrl(callsign) {
  return `https://aprs.fi/#!call=${encodeURIComponent(callsign)}`;
}

/* ==================== ROUTING ==================== */

function parsePathRoute(pathname) {
  if (pathname === "/spots" || pathname === "/spots/") {
    return { route: "spots", stationCall: "" };
  }
  if (pathname === "/start" || pathname === "/start/") {
    return { route: "start", stationCall: "" };
  }
  if (pathname === "/s" || pathname === "/s/" || pathname === "/station" || pathname === "/station/") {
    return { route: "station", stationCall: "" };
  }
  const stMatch = pathname.match(/^\/(?:s|station)\/([^/]+)\/?$/);
  if (stMatch) {
    let decoded = "";
    try {
      decoded = decodeURIComponent(stMatch[1]).trim().toUpperCase();
    } catch {
      decoded = "";
    }
    return { route: "station", stationCall: decoded };
  }
  return { route: "directory", stationCall: "" };
}

function setRoute(route, pushState = false, hashId = "", stationCall = "") {
  state.route = route;
  state.stationCall = route === "station" ? (stationCall || "").trim().toUpperCase() : "";

  if (pushState) {
    let path = "/";
    if (route === "spots" || route === "start") {
      path = `/${route}`;
    } else if (route === "station") {
      path = state.stationCall ? `/s/${encodeURIComponent(state.stationCall)}` : "/s";
    }
    const full = hashId ? `${path}#${hashId}` : path;
    if (window.location.pathname + window.location.hash !== full) {
      history.pushState({ route, stationCall: state.stationCall }, "", full);
    }
  }

  for (const id of ["directory", "spots", "station", "start"]) {
    document.getElementById(`view-${id}`).classList.toggle("active", id === route);
  }
  for (const a of document.querySelectorAll(".nav-links a[data-route]")) {
    a.classList.toggle("active", a.dataset.route === route);
  }

  const titleEl = document.getElementById("hero-title");
  const subEl = document.getElementById("hero-sub");
  if (route === "directory") {
    titleEl.textContent = "OHFD Skimmer & Monitor Directory";
    subEl.textContent = "Zero clock, zero GPS, zero NTP. See which bands have active OHFD30 / OHFD60 / OHFD120 ears on right now before firing up your MEPT or beacon.";
    document.title = "OHFD.ORG — Live Skimmer Directory, Telemetry & WASM TX Hub";
  } else if (route === "spots") {
    titleEl.textContent = "Live OHFD Telemetry & Sub-Milliwatt Club";
    subEl.textContent = "Real-time decoded OHFD30 / OHFD60 / OHFD120 beacons, solar weather telemetry, and the Sub-Milliwatt Club (≤ 0 dBm) km/mW leaderboard.";
    document.title = "Live Spots & Sub-mW Club — OHFD.ORG";
    if (spotsMap) spotsMap.invalidateAndRefit();
    if (!state.spotsData) loadSpots(true);
  } else if (route === "station") {
    titleEl.textContent = state.stationCall
      ? `${state.stationCall} — Live OHFD Telemetry`
      : "OHFD Station Telemetry Hub";
    subEl.textContent = state.stationCall
      ? "Live decoded HF telemetry curves, sensor readouts, Home Assistant & Grafana feeds, CSV export, and embeddable SVG status badge."
      : "Live sensor dashboards, Home Assistant / Grafana feeds, CSV exports, Atom RSS feeds, and QRZ badges for every active OHFD transmitter.";
    document.title = state.stationCall
      ? `${state.stationCall} Telemetry — OHFD.ORG`
      : "Telemetry Hub — OHFD.ORG";
    if (stationView) stationView.open(state.stationCall);
  } else {
    titleEl.textContent = "OHFD Quickstart & Calling Frequencies";
    subEl.textContent = "Get a skimmer on the air in 10 minutes, submit a static directory PR, or build a clockless solar HF MEPT with Etherkit JTEncode v1.6.0.";
    document.title = "Quickstart & Dials — OHFD.ORG";
  }

  if (pushState) {
    const target = hashId ? document.getElementById(hashId) : null;
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    else window.scrollTo(0, 0);
  }
}

/* ==================== WORLD MAP BASE ==================== */

function renderBaseWorldMap(svg, idPrefix, scale = 1) {
  svg.replaceChildren();

  // Ocean background
  svg.appendChild(svgEl("rect", { x: 0, y: 0, width: 1000, height: 500, fill: "#09111b" }));

  // Defs for clipped, softly feathered day/night terminator
  const clipId = `${idPrefix}-clip`;
  const blurId = `${idPrefix}-blur`;
  const defs = svgEl("defs");
  const clip = svgEl("clipPath", { id: clipId });
  clip.appendChild(svgEl("rect", { x: 0, y: 0, width: 1000, height: 500 }));
  defs.appendChild(clip);

  const blurFilter = svgEl("filter", {
    id: blurId,
    x: "-10%",
    y: "-10%",
    width: "120%",
    height: "120%",
  });
  blurFilter.appendChild(svgEl("feGaussianBlur", { stdDeviation: 7.5 }));
  defs.appendChild(blurFilter);
  svg.appendChild(defs);

  // Maidenhead field grid (every 20 deg lon, 10 deg lat)
  const gridG = svgEl("g", { stroke: "#152233", "stroke-width": (0.7 * scale).toFixed(2) });
  for (let lon = -160; lon <= 160; lon += 20) {
    const x = lonToX(lon);
    gridG.appendChild(svgEl("line", { x1: x, y1: 0, x2: x, y2: 500 }));
  }
  for (let lat = -80; lat <= 80; lat += 20) {
    const y = latToY(lat);
    gridG.appendChild(svgEl("line", { x1: 0, y1: y, x2: 1000, y2: y }));
  }
  svg.appendChild(gridG);

  // Equator
  svg.appendChild(svgEl("line", {
    x1: 0, y1: 250, x2: 1000, y2: 250,
    stroke: "#1d3147",
    "stroke-width": (1 * scale).toFixed(2),
    "stroke-dasharray": `${(4 * scale).toFixed(1)} ${(4 * scale).toFixed(1)}`,
  }));

  // Continents & islands (Natural Earth 110m accurate vector coastlines)
  svg.appendChild(svgEl("path", {
    d: WORLD_LAND_D,
    fill: "#19293b",
    stroke: "#344f6c",
    "stroke-width": (0.75 * scale).toFixed(2),
    "stroke-linejoin": "round",
    "fill-rule": "evenodd",
  }));

  // Subtle day/night terminator & twilight feather
  const term = buildTerminatorPaths(new Date());
  const termG = svgEl("g", {
    "clip-path": `url(#${clipId})`,
    style: "pointer-events:none;",
  });
  termG.appendChild(svgEl("path", {
    d: term.nightPath,
    fill: "#02050a",
    opacity: 0.45,
    filter: `url(#${blurId})`,
  }));
  termG.appendChild(svgEl("path", {
    d: term.linePath,
    fill: "none",
    stroke: "#f59e0b",
    "stroke-opacity": 0.22,
    "stroke-width": (0.9 * scale).toFixed(2),
  }));
  svg.appendChild(termG);
}

function renderWorldMap(skimmers) {
  const svg = document.getElementById("world-map");
  const tooltip = document.getElementById("map-tooltip");
  svg.setAttribute("viewBox", "0 0 1000 500");
  renderBaseWorldMap(svg, "dir-map", 1);

  // Skimmer markers
  const colorByStatus = {
    online: "#34d399",
    stale: "#f59e0b",
    listed: "#60a5fa",
    offline: "#64748b",
  };

  const markersG = svgEl("g");
  for (const sk of skimmers) {
    const cx = lonToX(sk.lon);
    const cy = latToY(sk.lat);
    const col = colorByStatus[sk.status] || "#94a3b8";

    if (sk.status === "online") {
      markersG.appendChild(svgEl("circle", {
        cx, cy, r: 10, fill: col, opacity: 0.22,
      }));
    }

    const pin = svgEl("circle", {
      cx, cy, r: 5.5, fill: col, stroke: "#0b1017", "stroke-width": 1.6,
      style: "cursor:pointer;",
    });

    const showTip = (ev) => {
      tooltip.replaceChildren(
        el("div", { class: "mono", style: "font-weight:700;color:#e6edf6;" }, `${sk.callsign} (${sk.grid})`),
        el("div", { class: "small muted" }, `${sk.status.toUpperCase()} • ${sk.bands.join(", ") || "—"}`),
        el("div", { class: "small", style: "margin-top:0.2rem;" }, [sk.software, sk.rig].filter(Boolean).join(" — "))
      );
      const rect = svg.getBoundingClientRect();
      const left = Math.min(rect.width - 220, Math.max(8, ev.clientX - rect.left + 12));
      const top = Math.min(rect.height - 80, Math.max(8, ev.clientY - rect.top - 10));
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
      tooltip.style.display = "block";
    };

    pin.addEventListener("mouseenter", showTip);
    pin.addEventListener("mousemove", showTip);
    pin.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
    pin.addEventListener("click", () => {
      window.open(sk.web_url || pskReporterUrl(sk.callsign), "_blank", "noopener");
    });

    markersG.appendChild(pin);

    // Subtle callsign label
    const lbl = svgEl("text", {
      x: cx + 8, y: cy + 3, fill: "#cbd5e1",
      "font-size": 10.5, "font-family": "ui-monospace, SFMono-Regular, monospace",
      style: "pointer-events:none;text-shadow:0 1px 3px #000;",
    });
    lbl.textContent = sk.callsign;
    markersG.appendChild(lbl);
  }
  svg.appendChild(markersG);
}

/* ==================== DIRECTORY RENDERING ==================== */

function renderDirectory() {
  const data = state.skimmerData;
  if (!data) return;

  // Top nav live summary
  const navSum = document.getElementById("nav-summary");
  const { online, stale, listed } = data.summary;
  navSum.replaceChildren(
    el("span", { class: `dot ${online > 0 ? "online" : "listed"}` }),
    el("span", { text: `${online} online · ${listed} listed${stale ? ` · ${stale} stale` : ""}` })
  );

  // Band matrix
  const matrix = document.getElementById("band-matrix");
  matrix.replaceChildren();
  for (const b of data.bands) {
    const active = state.selectedBand === b.band;
    const anyEars = b.online + b.stale + b.listed > 0;
    const counts = [];
    if (b.online > 0) counts.push(el("span", { class: "c-online", text: `●${b.online}` }));
    if (b.stale > 0)  counts.push(el("span", { class: "c-stale",  text: `●${b.stale}` }));
    if (b.listed > 0) counts.push(el("span", { class: "c-listed", text: `●${b.listed}` }));
    if (!anyEars)     counts.push(el("span", { class: "c-none",   text: "no ears" }));

    const tile = el("button", {
      class: `band-tile${active ? " active" : ""}`,
      onclick: () => {
        state.selectedBand = state.selectedBand === b.band ? "" : b.band;
        document.getElementById("btn-all-bands").classList.toggle("active", state.selectedBand === "");
        renderDirectory();
      },
    }, [
      el("div", { class: "b-name" }, [
        el("span", { text: b.band }),
        el("span", { class: "small muted", text: `${b.online + b.stale + b.listed}` }),
      ]),
      el("div", { class: "b-dial", text: b.label }),
      el("div", { class: "b-counts" }, counts),
    ]);
    matrix.appendChild(tile);
  }

  // Filter skimmers by band & region
  const visible = data.skimmers.filter((sk) => {
    if (state.selectedBand && !sk.bands.includes(state.selectedBand)) return false;
    if (state.selectedRegion !== "ALL" && sk.region !== state.selectedRegion) return false;
    return true;
  });

  document.getElementById("skimmer-count").textContent = String(visible.length);
  const capParts = [];
  capParts.push(state.selectedBand ? `Band: ${state.selectedBand}` : "All bands");
  if (state.selectedRegion !== "ALL") capParts.push(`Region: ${state.selectedRegion}`);
  const utcNow = new Date().toISOString().slice(11, 16) + " UTC";
  capParts.push(utcNow);
  document.getElementById("map-caption").textContent = capParts.join(" · ");

  renderWorldMap(visible);

  // Skimmer table
  const tbody = document.getElementById("skimmers-tbody");
  tbody.replaceChildren();
  if (visible.length === 0) {
    tbody.appendChild(
      el("tr", {}, el("td", { colspan: 7, class: "muted", text: "No skimmers match the current filter. Be the first to monitor this band!" }))
    );
    return;
  }

  for (const sk of visible) {
    const badgeLabel =
      sk.status === "listed"
        ? "LISTED"
        : `${sk.status.toUpperCase()} · ${formatAge(sk.age_sec)}`;

    const links = [
      el("a", { href: pskReporterUrl(sk.callsign), target: "_blank", rel: "noopener", class: "btn tiny", text: "PSKRep" }),
      " ",
      el("a", { href: aprsFiUrl(sk.callsign), target: "_blank", rel: "noopener", class: "btn tiny", text: "aprs.fi" }),
    ];
    if (sk.web_url) {
      links.push(" ", el("a", { href: sk.web_url, target: "_blank", rel: "noopener", class: "btn tiny primary", text: "Station" }));
    }

    const row = el("tr", {}, [
      el("td", {}, el("span", { class: `status-badge ${sk.status}` }, [
        el("i", { class: `dot ${sk.status}` }),
        badgeLabel,
      ])),
      el("td", { class: "mono", style: "font-weight:700;" }, sk.callsign),
      el("td", { class: "mono" }, `${sk.grid} (${sk.region})`),
      el("td", {}, sk.bands.map((b) => el("span", { class: "band-pill", text: b }))),
      el("td", {}, [
        el("div", { text: sk.software || "—" }),
        el("div", { class: "small muted", text: [sk.rig, sk.antenna].filter(Boolean).join(" · ") || sk.notes || "" }),
      ]),
      el("td", { class: "mono" }, String(sk.spots_24h ?? 0)),
      el("td", {}, links),
    ]);
    tbody.appendChild(row);
  }
}

/* ==================== SPOTS & SUB-MW RENDERING ==================== */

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
  if (telem.altitude_m !== undefined) chips.push(`🎈 ${telem.altitude_m} m`);
  if (telem.speed_kt !== undefined) chips.push(`💨 ${telem.speed_kt} kt`);
  if (telem.tag) chips.push(`🏷 ${telem.tag}`);
  if (telem.text) chips.push(`💬 ${telem.text}`);
  if (Array.isArray(telem.channels)) chips.push(`T# ${telem.channels.join(",")}`);
  return chips.map((c) => el("span", { class: "telem-chip", text: c }));
}

function updateFitButton(isFitted) {
  const fitBtn = document.getElementById("btn-spots-fit");
  const worldBtn = document.getElementById("btn-spots-world");
  if (fitBtn) fitBtn.classList.toggle("active", Boolean(isFitted));
  if (worldBtn) worldBtn.classList.toggle("active", !isFitted);
}

function renderSpotsMap(spots, refit = false, totalSpotCount = null) {
  const legendEl = document.getElementById("spots-map-legend");
  const capEl = document.getElementById("spots-map-caption");
  if (!spotsMap) return;

  const { links, activeBands, isFitted } = spotsMap.render(spots, {
    colorMode: state.spotColorMode,
    selectedLinkKey: state.selectedLinkKey,
    selectedCallsign: state.selectedCallsign,
    refit,
  });

  updateFitButton(isFitted);

  // Caption
  const utcNow = new Date().toISOString().slice(11, 16) + " UTC";
  const winSel = document.getElementById("spot-window-filter");
  const winLbl = winSel ? winSel.options[winSel.selectedIndex]?.textContent || "" : "";
  const shownSpots = totalSpotCount !== null ? totalSpotCount : spots.length;
  capEl.textContent = `${links.length} path${links.length === 1 ? "" : "s"} · ${shownSpots} spot${shownSpots === 1 ? "" : "s"} · ${winLbl} · ${utcNow}`;

  // Legend strip
  legendEl.replaceChildren(
    el("span", { class: "legend-item" }, [
      el("i", { class: "legend-diamond" }),
      "TX MEPT / Beacon",
    ]),
    el("span", { class: "legend-item" }, [
      el("i", { class: "dot online" }),
      "RX Skimmer",
    ]),
    el("span", { class: "legend-item" }, [
      el("i", { class: "swatch-night" }),
      "Greyline",
    ])
  );

  if (state.spotColorMode === "snr") {
    const snrItems = [
      ["≥ −10 dB", "#34d399"],
      ["−10..−18 dB", "#38bdf8"],
      ["−18..−23 dB", "#f59e0b"],
      ["< −23 dB (Deep)", "#e879f9"],
    ];
    for (const [label, col] of snrItems) {
      legendEl.appendChild(
        el("span", { class: "legend-item mono" }, [
          el("i", { class: "legend-swatch", style: `background:${col};` }),
          label,
        ])
      );
    }
  } else {
    const bandList = activeBands.size > 0
      ? Object.keys(BAND_COLORS).filter((b) => activeBands.has(b))
      : ["40m", "30m", "20m", "17m", "15m", "10m"];
    for (const b of bandList) {
      legendEl.appendChild(
        el("span", { class: "legend-item mono" }, [
          el("i", { class: "legend-swatch", style: `background:${bandColor(b)};` }),
          b,
        ])
      );
    }
  }
}

function renderSpots(refit = false) {
  const data = state.spotsData;
  if (!data) return;

  document.getElementById("stat-spots-24h").textContent = String(data.stats_24h.spots);
  document.getElementById("stat-tx-24h").textContent = String(data.stats_24h.unique_tx);
  document.getElementById("stat-rx-24h").textContent = String(data.stats_24h.unique_rx);

  const mapInput = Array.isArray(data.map_spots) ? data.map_spots : (data.spots || []);
  const totalCount = Number.isFinite(data.total_matching) ? data.total_matching : (data.spots || []).length;
  renderSpotsMap(mapInput, refit, totalCount);

  // Selection banner in spots feed header
  const selBar = document.getElementById("spots-selection-bar");
  if (selBar) {
    if (state.selectedLinkKey || state.selectedCallsign) {
      const label = state.selectedCallsign
        ? `Highlighting ${state.selectedCallsign}`
        : `Highlighting ${state.selectedLinkKey.replace(/\|/g, " · ")}`;
      selBar.replaceChildren(
        el("span", { class: "small mono", style: "color:var(--accent);" }, label),
        el("button", {
          class: "btn tiny",
          text: "Clear Highlight",
          onclick: () => {
            state.selectedLinkKey = null;
            state.selectedCallsign = null;
            renderSpots();
          },
        })
      );
    } else {
      selBar.replaceChildren(
        el("span", { class: "small muted", text: "Click any arc, pin, or spot row to highlight propagation paths" })
      );
    }
  }

  // Sub-Milliwatt Club Leaderboard
  const submwEl = document.getElementById("submw-container");
  submwEl.replaceChildren();
  if (!data.submw_leaderboard || data.submw_leaderboard.length === 0) {
    submwEl.appendChild(
      el("div", { class: "empty-state" }, [
        "No sub-milliwatt (≤ 0 dBm) spots logged yet. Put a 100 µW (−10 dBm) or 10 µW (−20 dBm) OHFD MEPT/beacon on the air and claim the #1 km/mW spot!",
      ])
    );
  } else {
    const tbl = el("table", {}, [
      el("thead", {}, el("tr", {}, [
        el("th", { text: "#" }),
        el("th", { text: "Beacon" }),
        el("th", { text: "Power" }),
        el("th", { text: "Distance" }),
        el("th", { text: "km / mW" }),
        el("th", { text: "Mode / Band" }),
        el("th", { text: "SNR" }),
        el("th", { text: "Skimmer" }),
        el("th", { text: "UTC" }),
      ])),
      el("tbody", {}, data.submw_leaderboard.map((r, idx) => {
        const txFull = `${r.tx_call}${r.tx_ssid ? `-${r.tx_ssid}` : ""}`;
        const callLink = el("a", {
          href: `/s/${encodeURIComponent(txFull)}`,
          class: "call-link",
          title: `Open live telemetry hub for ${txFull}`,
          text: txFull,
          onclick: (ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            setRoute("station", true, "", txFull);
          },
        });
        return el("tr", {}, [
          el("td", { class: "mono", text: String(idx + 1) }),
          el("td", { class: "mono", style: "font-weight:700;" }, [callLink, ` (${r.tx_grid || "—"})`]),
          el("td", { class: "mono", text: formatPower(r.tx_pwr_dbm) }),
          el("td", { class: "mono", text: `${r.distance_km} km` }),
          el("td", { class: "mono", style: "color:var(--ok);font-weight:700;", text: Number(r.km_per_mw).toLocaleString() }),
          el("td", { class: "mono", text: `${r.tier} · ${r.band}` }),
          el("td", { class: "mono", text: `${r.snr_db > 0 ? "+" : ""}${r.snr_db} dB` }),
          el("td", { class: "mono", text: `${r.rx_call} (${r.rx_grid})` }),
          el("td", { class: "mono small muted", text: formatUtcShort(r.ts) }),
        ]);
      })),
    ]);
    submwEl.appendChild(el("div", { class: "table-scroll" }, tbl));
  }

  // Live Spots table
  const spotsEl = document.getElementById("spots-container");
  spotsEl.replaceChildren();
  if (!data.spots || data.spots.length === 0) {
    spotsEl.appendChild(
      el("div", { class: "empty-state" }, [
        "No OHFD spots match the current filter. Try widening the time window or check ",
        el("a", { href: "https://pskreporter.info/pskmap.html?preset&callsign=ZZZZZ&mode=OHFD30&timerange=86400", target: "_blank", rel: "noopener", text: "PSKReporter" }),
        ".",
      ])
    );
    return;
  }

  const tbl = el("table", {}, [
    el("thead", {}, el("tr", {}, [
      el("th", { text: "UTC" }),
      el("th", { text: "TX Station" }),
      el("th", { text: "Power" }),
      el("th", { text: "Tier / Band" }),
      el("th", { text: "SNR" }),
      el("th", { text: "Distance" }),
      el("th", { text: "Telemetry" }),
      el("th", { text: "Skimmer" }),
    ])),
    el("tbody", {}, data.spots.map((s) => {
      const txFull = s.tx_ssid ? `${s.tx_call}-${s.tx_ssid}` : s.tx_call;
      const linkKey = `${txFull}|${s.rx_call}|${s.band}`;
      const isHi =
        state.selectedLinkKey === linkKey ||
        state.selectedCallsign === txFull ||
        state.selectedCallsign === s.rx_call;
      const bandDot = el("i", {
        class: "legend-swatch",
        style: `background:${bandColor(s.band)};margin-right:0.35rem;vertical-align:middle;`,
      });
      const txCallLink = el("a", {
        href: `/s/${encodeURIComponent(txFull)}`,
        class: "call-link",
        title: `Open live telemetry & charts for ${txFull}`,
        text: txFull,
        onclick: (ev) => {
          ev.stopPropagation();
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
          ev.preventDefault();
          setRoute("station", true, "", txFull);
        },
      });
      return el("tr", {
        class: `spot-row${isHi ? " selected" : ""}`,
        onclick: () => {
          state.selectedCallsign = null;
          state.selectedLinkKey = state.selectedLinkKey === linkKey ? null : linkKey;
          renderSpots();
          document.getElementById("spots-map-card")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        },
      }, [
        el("td", { class: "mono small muted", text: formatUtcShort(s.ts) }),
        el("td", { class: "mono", style: "font-weight:700;" }, [txCallLink, ` ${s.tx_grid ? `(${s.tx_grid})` : "(NO_FIX)"}`]),
        el("td", { class: "mono small", text: formatPower(s.tx_pwr_dbm) }),
        el("td", { class: "mono small" }, [bandDot, `${s.tier} · ${s.band}`]),
        el("td", { class: "mono", style: `color:${snrColor(s.snr_db)};font-weight:600;`, text: `${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB` }),
        el("td", { class: "mono small", text: s.distance_km !== null ? `${s.distance_km} km` : "—" }),
        el("td", {}, renderTelemetryChips(s.telemetry)),
        el("td", { class: "mono small", text: `${s.rx_call} (${s.rx_grid})` }),
      ]);
    })),
  ]);
  spotsEl.appendChild(el("div", { class: "table-scroll" }, tbl));
}

/* ==================== DIALS TABLE ==================== */

function renderDials(bands) {
  const tbody = document.getElementById("dials-tbody");
  const spotSelect = document.getElementById("spot-band-filter");
  tbody.replaceChildren();
  spotSelect.replaceChildren(el("option", { value: "", text: "All Bands" }));

  for (const b of bands) {
    spotSelect.appendChild(el("option", { value: b.band, text: `${b.band} (${b.label})` }));
    const centerMhz = (b.center_hz / 1e6).toFixed(4) + " MHz";
    const copyBtn = el("button", {
      class: "btn tiny",
      text: "Copy Hz",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(String(b.dial_hz));
          copyBtn.textContent = "Copied!";
          setTimeout(() => { copyBtn.textContent = "Copy Hz"; }, 1200);
        } catch {
          copyBtn.textContent = String(b.dial_hz);
        }
      },
    });
    tbody.appendChild(el("tr", {}, [
      el("td", { class: "mono", style: "font-weight:700;", text: b.band }),
      el("td", { class: "mono", text: b.label }),
      el("td", { class: "mono muted", text: centerMhz }),
      el("td", {}, copyBtn),
    ]));
  }
}

/* ==================== DATA LOADERS ==================== */

async function loadSkimmers() {
  try {
    const res = await fetch("/api/v1/skimmers");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "API error");
    state.skimmerData = data;
    state.bands = data.bands || [];
    renderDirectory();
    if (document.getElementById("dials-tbody").children.length === 0) {
      renderDials(state.bands);
    }
  } catch (err) {
    document.getElementById("skimmers-tbody").replaceChildren(
      el("tr", {}, el("td", { colspan: 7, class: "muted", text: `Failed to load skimmers: ${err.message}` }))
    );
  }
}

async function loadSpots(refit = false) {
  const band = document.getElementById("spot-band-filter").value;
  const tier = document.getElementById("spot-tier-filter").value;
  const call = (document.getElementById("spot-call-filter")?.value || "").trim().toUpperCase();
  const sinceSec = document.getElementById("spot-window-filter")?.value || "";
  const submw = document.getElementById("spot-submw-only").checked ? "1" : "";
  const qs = new URLSearchParams();
  qs.set("limit", "200");
  if (band) qs.set("band", band);
  if (tier) qs.set("tier", tier);
  if (call) qs.set("call", call);
  if (sinceSec) qs.set("since_sec", sinceSec);
  if (submw) qs.set("submw", "1");
  try {
    const res = await fetch(`/api/v1/spots?${qs}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "API error");
    state.spotsData = data;
    renderSpots(refit);
  } catch (err) {
    document.getElementById("spots-container").replaceChildren(
      el("div", { class: "empty-state", text: `Failed to load spots: ${err.message}` })
    );
  }
}

/* ==================== INIT ==================== */

function init() {
  // SPA navigation links
  for (const a of document.querySelectorAll("a[data-route]")) {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      setRoute(a.dataset.route, true, a.dataset.hash || "");
    });
  }
  window.addEventListener("popstate", () => {
    const parsed = parsePathRoute(window.location.pathname);
    setRoute(parsed.route, false, "", parsed.stationCall);
  });

  stationView = new StationViewController(document.getElementById("station-root"), {
    onNavigateStation: (call) => {
      setRoute("station", true, "", call);
    },
    onNavigateSpots: (call) => {
      const input = document.getElementById("spot-call-filter");
      if (input) input.value = call || "";
      setRoute("spots", true);
      loadSpots(true);
    },
  });

  // Band & region filters
  document.getElementById("btn-all-bands").addEventListener("click", () => {
    state.selectedBand = "";
    document.getElementById("btn-all-bands").classList.add("active");
    renderDirectory();
  });

  for (const btn of document.querySelectorAll(".chip[data-region]")) {
    btn.addEventListener("click", () => {
      state.selectedRegion = btn.dataset.region;
      for (const b of document.querySelectorAll(".chip[data-region]")) {
        b.classList.toggle("active", b === btn);
      }
      renderDirectory();
    });
  }

  spotsMap = new SpotsMapController(document.getElementById("spots-map"), {
    onSelectLink: (linkKey) => {
      state.selectedCallsign = null;
      state.selectedLinkKey = state.selectedLinkKey === linkKey ? null : linkKey;
      renderSpots(false);
    },
    onSelectCallsign: (callsign) => {
      state.selectedLinkKey = null;
      state.selectedCallsign = state.selectedCallsign === callsign ? null : callsign;
      renderSpots(false);
    },
    onClearSelection: () => {
      if (state.selectedLinkKey || state.selectedCallsign) {
        state.selectedLinkKey = null;
        state.selectedCallsign = null;
        renderSpots(false);
      }
    },
    onViewModeChange: (isFitted) => {
      updateFitButton(isFitted);
    },
  });

  document.getElementById("btn-refresh-skimmers").addEventListener("click", loadSkimmers);
  document.getElementById("btn-refresh-spots").addEventListener("click", () => loadSpots(false));
  document.getElementById("spot-band-filter").addEventListener("change", () => loadSpots(true));
  document.getElementById("spot-tier-filter").addEventListener("change", () => loadSpots(true));
  document.getElementById("spot-window-filter").addEventListener("change", () => loadSpots(true));
  document.getElementById("spot-submw-only").addEventListener("change", () => loadSpots(true));

  const callInput = document.getElementById("spot-call-filter");
  let callTimer = null;
  callInput.addEventListener("input", () => {
    clearTimeout(callTimer);
    callTimer = setTimeout(() => {
      state.selectedLinkKey = null;
      state.selectedCallsign = null;
      loadSpots(true);
    }, 280);
  });
  callInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      clearTimeout(callTimer);
      loadSpots(true);
    }
  });

  document.getElementById("spot-color-mode").addEventListener("change", (ev) => {
    state.spotColorMode = ev.target.value;
    renderSpots(false);
  });
  document.getElementById("btn-spots-fit").addEventListener("click", () => {
    if (spotsMap) spotsMap.fitToSpots();
  });
  document.getElementById("btn-spots-world").addEventListener("click", () => {
    if (spotsMap) spotsMap.resetToWorld();
  });

  const initial = parsePathRoute(window.location.pathname);
  setRoute(initial.route, false, "", initial.stationCall);
  loadSkimmers();
  hydrateLatestReleaseCommands();
  setInterval(() => {
    if (document.visibilityState === "visible") {
      loadSkimmers();
      if (state.route === "spots") loadSpots(false);
      if (state.route === "station" && stationView) stationView.refreshIfActive();
    }
  }, 60000);
}

async function hydrateLatestReleaseCommands() {
  const armEl = document.getElementById("dl-cmd-arm64");
  const x64El = document.getElementById("dl-cmd-x86_64");
  const tagEl = document.getElementById("dl-latest-tag");
  if (!armEl && !x64El) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch("https://ohf2800.org/api/latest-release", { signal: controller.signal });
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.ok || !data?.platforms) return;

    const formatInstallSnippet = (entries, suffix) => {
      if (!Array.isArray(entries)) return null;
      const hit = entries.find((e) => e?.asset?.name?.endsWith(suffix));
      const asset = hit?.asset;
      if (
        !asset ||
        typeof asset.url !== "string" ||
        !asset.url.startsWith("https://github.com/NT7S/open-hf-2800/releases/download/") ||
        !/^[A-Za-z0-9._-]+\.tar\.gz$/.test(asset.name || "")
      ) {
        return null;
      }
      const dir = asset.name.replace(/\.tar\.gz$/, "");
      return `curl -LO ${asset.url}\ntar xzf ${asset.name}\nsudo install -m 755 ${dir}/ohfd-decode /usr/local/bin/ohfd-decode`;
    };

    const armCmd = formatInstallSnippet(data.platforms.linux_arm64, "-linux-arm64.tar.gz");
    const x64Cmd = formatInstallSnippet(data.platforms.linux_x86_64, "-linux-x86_64.tar.gz");
    if (armEl && armCmd) armEl.textContent = armCmd;
    if (x64El && x64Cmd) x64El.textContent = x64Cmd;
    if (tagEl && typeof data.tag === "string" && /^v[0-9A-Za-z._-]+$/.test(data.tag)) {
      tagEl.textContent = data.tag;
    }
  } catch {
    // Keep static HTML fallback commands if offline or timed out
  } finally {
    clearTimeout(timer);
  }
}

init();
