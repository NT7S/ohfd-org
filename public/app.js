/**
 * OHFD.ORG frontend controller — QRSS-Plus Skimmer Directory,
 * pure-SVG World Map (Natural Earth 110m), Live Telemetry Feed & Sub-Milliwatt Club Leaderboard.
 */

import { WORLD_LAND_D } from "./world-land.js";
import { buildTerminatorPaths } from "./terminator.js";
import {
  BAND_COLORS,
  aggregateSpotMapData,
  bandColor,
  buildGeodesicSegments,
  computeFitViewBox,
  latToY,
  lonToX,
  segmentToPathD,
  snrColor,
} from "./geodesic.js";

const state = {
  route: "directory",
  selectedBand: "",
  selectedRegion: "ALL",
  skimmerData: null,
  spotsData: null,
  bands: [],
  spotColorMode: "band",
  spotFitZoom: true,
  selectedLinkKey: null,
  selectedCallsign: null,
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

function routeFromPath(pathname) {
  if (pathname === "/spots" || pathname === "/spots/") return "spots";
  if (pathname === "/start" || pathname === "/start/") return "start";
  return "directory";
}

function setRoute(route, pushState = false, hashId = "") {
  state.route = route;
  if (pushState) {
    const path = route === "directory" ? "/" : `/${route}`;
    const full = hashId ? `${path}#${hashId}` : path;
    if (window.location.pathname + window.location.hash !== full) {
      history.pushState({ route }, "", full);
    }
  }

  for (const id of ["directory", "spots", "start"]) {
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
  } else if (route === "spots") {
    titleEl.textContent = "Live OHFD Telemetry & Sub-Milliwatt Club";
    subEl.textContent = "Real-time decoded OHFD30 / OHFD60 / OHFD120 beacons, solar weather telemetry, and the Sub-Milliwatt Club (≤ 0 dBm) km/mW leaderboard.";
    if (!state.spotsData) loadSpots();
  } else {
    titleEl.textContent = "OHFD Quickstart & Calling Frequencies";
    subEl.textContent = "Get a skimmer on the air in 10 minutes, submit a static directory PR, or build a clockless solar HF MEPT with Etherkit JTEncode v1.6.0.";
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

function formatTelemetryText(telem) {
  if (!telem) return "";
  const parts = [];
  if (telem.voltage_v !== undefined) parts.push(`${telem.voltage_v} V`);
  if (telem.temp_c !== undefined) parts.push(`${telem.temp_c} °C`);
  if (telem.pressure_hpa !== undefined) parts.push(`${telem.pressure_hpa} hPa`);
  if (telem.humidity_pct !== undefined) parts.push(`${telem.humidity_pct}%`);
  if (telem.altitude_m !== undefined) parts.push(`${telem.altitude_m} m`);
  if (telem.tag) parts.push(`tag=${telem.tag}`);
  if (telem.text) parts.push(telem.text);
  return parts.join(" · ");
}

function positionTooltip(svg, tooltip, ev) {
  const rect = svg.getBoundingClientRect();
  const maxL = Math.max(8, rect.width - 255);
  const maxT = Math.max(8, rect.height - 96);
  const left = Math.min(maxL, Math.max(8, ev.clientX - rect.left + 12));
  const top = Math.min(maxT, Math.max(8, ev.clientY - rect.top - 10));
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.style.display = "block";
}

function renderSpotsMap(spots) {
  const svg = document.getElementById("spots-map");
  const tooltip = document.getElementById("spots-map-tooltip");
  const legendEl = document.getElementById("spots-map-legend");
  const capEl = document.getElementById("spots-map-caption");
  const fitBtn = document.getElementById("btn-spots-fit");
  if (!svg) return;

  const { links, stations } = aggregateSpotMapData(spots);
  const vb = state.spotFitZoom
    ? computeFitViewBox(stations, links)
    : { x: 0, y: 0, w: 1000, h: 500, isZoomed: false };
  const scale = vb.w / 1000;

  svg.setAttribute(
    "viewBox",
    `${vb.x.toFixed(1)} ${vb.y.toFixed(1)} ${vb.w.toFixed(1)} ${vb.h.toFixed(1)}`
  );
  if (fitBtn) {
    fitBtn.textContent = state.spotFitZoom && vb.isZoomed ? "View: Fit Spots" : "View: World";
    fitBtn.classList.toggle("active", state.spotFitZoom && vb.isZoomed);
  }

  renderBaseWorldMap(svg, "spots-map", scale);

  const nowSec = Math.floor(Date.now() / 1000);
  const hasSelection = Boolean(state.selectedLinkKey || state.selectedCallsign);
  const showAllBadges = links.length <= 12;

  const arcsG = svgEl("g");
  const badgesG = svgEl("g");
  const activeBands = new Set();

  // Sort oldest-first so freshest / selected arcs paint cleanly on top
  const sortedLinks = [...links].sort((a, b) => {
    const aSel = a.key === state.selectedLinkKey ? 1 : 0;
    const bSel = b.key === state.selectedLinkKey ? 1 : 0;
    if (aSel !== bSel) return aSel - bSel;
    return a.latest_ts - b.latest_ts;
  });

  for (const link of sortedLinks) {
    activeBands.add(link.band);
    const col =
      state.spotColorMode === "snr" ? snrColor(link.latest_snr) : bandColor(link.band);
    const ageSec = Math.max(0, nowSec - link.latest_ts);
    const ageFade = ageSec <= 1800 ? 0.94 : ageSec <= 21600 ? 0.76 : 0.52;

    const isSelected =
      link.key === state.selectedLinkKey ||
      (state.selectedCallsign &&
        (link.tx_full === state.selectedCallsign || link.rx_call === state.selectedCallsign));
    const opacity = hasSelection ? (isSelected ? 1.0 : 0.18) : ageFade;
    const strokeW = (isSelected ? 3.0 : 1.9) * scale;

    const geo = buildGeodesicSegments(link.tx_lat, link.tx_lon, link.rx_lat, link.rx_lon, 40);
    const linkG = svgEl("g", { style: "cursor:pointer;" });

    for (const seg of geo.segments) {
      const d = segmentToPathD(seg);
      if (isSelected) {
        linkG.appendChild(svgEl("path", {
          d,
          fill: "none",
          stroke: col,
          "stroke-width": (6.5 * scale).toFixed(2),
          "stroke-linecap": "round",
          opacity: 0.25,
        }));
      }
      linkG.appendChild(svgEl("path", {
        d,
        fill: "none",
        stroke: col,
        "stroke-width": strokeW.toFixed(2),
        "stroke-linecap": "round",
        opacity: opacity.toFixed(2),
      }));
      // Wide invisible hit target for easy hover/click
      linkG.appendChild(svgEl("path", {
        d,
        fill: "none",
        stroke: "transparent",
        "stroke-width": (12 * scale).toFixed(2),
      }));
    }

    const showLinkTip = (ev) => {
      const snrStr = `${link.latest_snr > 0 ? "+" : ""}${link.latest_snr} dB`;
      const bestStr =
        link.count > 1 && link.best_snr !== link.latest_snr
          ? ` (best ${link.best_snr > 0 ? "+" : ""}${link.best_snr} dB)`
          : "";
      const telemStr = formatTelemetryText(link.telemetry);
      tooltip.replaceChildren(
        el("div", { class: "mono", style: "font-weight:700;color:#e6edf6;" },
          `${link.tx_full} (${link.tx_grid || "—"}) → ${link.rx_call} (${link.rx_grid})`),
        el("div", { class: "small mono", style: `color:${col};margin-top:0.15rem;` },
          `${link.band} · ${link.tiers.join("/")} · SNR ${snrStr}${bestStr}`),
        el("div", { class: "small muted", style: "margin-top:0.15rem;" },
          `${formatPower(link.tx_pwr_dbm)} · ${link.distance_km !== null ? `${link.distance_km} km` : "—"} · ${formatAge(ageSec)}${link.count > 1 ? ` (${link.count} spots)` : ""}`),
        telemStr
          ? el("div", { class: "small mono", style: "color:#bae6fd;margin-top:0.2rem;" }, telemStr)
          : null
      );
      positionTooltip(svg, tooltip, ev);
    };

    linkG.addEventListener("mouseenter", showLinkTip);
    linkG.addEventListener("mousemove", showLinkTip);
    linkG.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
    linkG.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.selectedCallsign = null;
      state.selectedLinkKey = state.selectedLinkKey === link.key ? null : link.key;
      renderSpots();
    });

    arcsG.appendChild(linkG);

    // Compact PSKReporter-style SNR pill at geodesic midpoint when uncluttered or selected
    if ((showAllBadges && !hasSelection) || isSelected) {
      const mp = geo.midpoint;
      const snrTxt = `${link.latest_snr > 0 ? "+" : ""}${link.latest_snr} dB`;
      const pillW = (snrTxt.length * 6.0 + 10) * scale;
      const pillH = 14 * scale;
      const bg = svgEl("g", { style: "pointer-events:none;" });
      bg.appendChild(svgEl("rect", {
        x: (mp.x - pillW / 2).toFixed(1),
        y: (mp.y - pillH / 2).toFixed(1),
        width: pillW.toFixed(1),
        height: pillH.toFixed(1),
        rx: (3.5 * scale).toFixed(1),
        fill: "#0b1017",
        "fill-opacity": 0.88,
        stroke: col,
        "stroke-width": (0.9 * scale).toFixed(2),
      }));
      const txt = svgEl("text", {
        x: mp.x.toFixed(1),
        y: (mp.y + 3.2 * scale).toFixed(1),
        fill: "#e6edf6",
        "text-anchor": "middle",
        "font-size": (9.2 * scale).toFixed(1),
        "font-family": "ui-monospace, SFMono-Regular, monospace",
        "font-weight": "700",
      });
      txt.textContent = snrTxt;
      bg.appendChild(txt);
      badgesG.appendChild(bg);
    }
  }
  svg.appendChild(arcsG);

  // Station markers (amber diamond for TX MEPTs/Beacons, emerald circle for RX Skimmers)
  const pinsG = svgEl("g");
  for (const st of stations) {
    const cx = lonToX(st.lon);
    const cy = latToY(st.lat);
    const isSelStation =
      state.selectedCallsign === st.callsign ||
      (state.selectedLinkKey &&
        links.some(
          (l) =>
            l.key === state.selectedLinkKey &&
            (l.tx_full === st.callsign || l.rx_call === st.callsign)
        ));
    const dim = hasSelection && !isSelStation;

    const pinG = svgEl("g", {
      style: "cursor:pointer;",
      opacity: dim ? "0.3" : "1",
    });

    if (st.isRx) {
      pinG.appendChild(svgEl("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: (9.5 * scale).toFixed(2),
        fill: "#34d399",
        opacity: 0.22,
      }));
      pinG.appendChild(svgEl("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: (5.2 * scale).toFixed(2),
        fill: "#34d399",
        stroke: st.isTx ? "#f59e0b" : "#0b1017",
        "stroke-width": ((st.isTx ? 2.1 : 1.5) * scale).toFixed(2),
      }));
    } else {
      // TX-only beacon / MEPT: crisp amber diamond
      const r = 5.4 * scale;
      const pts = `${cx.toFixed(1)},${(cy - r).toFixed(1)} ${(cx + r).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + r).toFixed(1)} ${(cx - r).toFixed(1)},${cy.toFixed(1)}`;
      pinG.appendChild(svgEl("polygon", {
        points: pts,
        fill: "#f59e0b",
        stroke: "#0b1017",
        "stroke-width": (1.4 * scale).toFixed(2),
      }));
    }

    const roleLabel = st.isTx && st.isRx ? "TX + RX Skimmer" : st.isRx ? "RX Skimmer" : "TX MEPT / Beacon";
    const showPinTip = (ev) => {
      tooltip.replaceChildren(
        el("div", { class: "mono", style: "font-weight:700;color:#e6edf6;" },
          `${st.callsign}${st.grid ? ` (${st.grid})` : ""}`),
        el("div", { class: "small muted" },
          `${roleLabel} · ${st.bands.join(", ")} · ${st.spots} spot${st.spots === 1 ? "" : "s"}`),
        el("div", { class: "small mono", style: "margin-top:0.15rem;color:#93c5fd;" },
          `Best SNR ${st.bestSnr > 0 ? "+" : ""}${st.bestSnr} dB${st.maxDistKm > 0 ? ` · Max ${st.maxDistKm} km` : ""}`),
        el("div", { class: "small muted", style: "margin-top:0.2rem;" }, "Click pin to highlight station paths")
      );
      positionTooltip(svg, tooltip, ev);
    };
    pinG.addEventListener("mouseenter", showPinTip);
    pinG.addEventListener("mousemove", showPinTip);
    pinG.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
    pinG.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.selectedLinkKey = null;
      state.selectedCallsign = state.selectedCallsign === st.callsign ? null : st.callsign;
      renderSpots();
    });

    // Callsign label (always visible when <= 30 stations or selected)
    if (stations.length <= 30 || isSelStation) {
      const lbl = svgEl("text", {
        x: (cx + 7.5 * scale).toFixed(1),
        y: (cy + 3.2 * scale).toFixed(1),
        fill: st.isRx ? "#a7f3d0" : "#fde68a",
        "font-size": (10.5 * scale).toFixed(1),
        "font-family": "ui-monospace, SFMono-Regular, monospace",
        "font-weight": "700",
        style: "pointer-events:none;text-shadow:0 1px 3px #000;",
      });
      lbl.textContent = st.callsign;
      pinG.appendChild(lbl);
    }

    pinsG.appendChild(pinG);
  }
  svg.appendChild(pinsG);
  svg.appendChild(badgesG);

  // Caption
  const utcNow = new Date().toISOString().slice(11, 16) + " UTC";
  const winSel = document.getElementById("spot-window-filter");
  const winLbl = winSel ? winSel.options[winSel.selectedIndex]?.textContent || "" : "";
  capEl.textContent = `${links.length} path${links.length === 1 ? "" : "s"} · ${spots.length} spot${spots.length === 1 ? "" : "s"} · ${winLbl} · ${utcNow}`;

  // Legend strip
  legendEl.replaceChildren(
    el("span", { class: "legend-item" }, [
      el("i", { class: "legend-diamond" }),
      "TX MEPT / Beacon",
    ]),
    el("span", { class: "legend-item" }, [
      el("i", { class: "dot online" }),
      "RX Skimmer",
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

function renderSpots() {
  const data = state.spotsData;
  if (!data) return;

  document.getElementById("stat-spots-24h").textContent = String(data.stats_24h.spots);
  document.getElementById("stat-tx-24h").textContent = String(data.stats_24h.unique_tx);
  document.getElementById("stat-rx-24h").textContent = String(data.stats_24h.unique_rx);

  renderSpotsMap(data.spots || []);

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
      el("tbody", {}, data.submw_leaderboard.map((r, idx) =>
        el("tr", {}, [
          el("td", { class: "mono", text: String(idx + 1) }),
          el("td", { class: "mono", style: "font-weight:700;" }, `${r.tx_call}${r.tx_ssid ? `-${r.tx_ssid}` : ""} (${r.tx_grid || "—"})`),
          el("td", { class: "mono", text: formatPower(r.tx_pwr_dbm) }),
          el("td", { class: "mono", text: `${r.distance_km} km` }),
          el("td", { class: "mono", style: "color:var(--ok);font-weight:700;", text: Number(r.km_per_mw).toLocaleString() }),
          el("td", { class: "mono", text: `${r.tier} · ${r.band}` }),
          el("td", { class: "mono", text: `${r.snr_db > 0 ? "+" : ""}${r.snr_db} dB` }),
          el("td", { class: "mono", text: `${r.rx_call} (${r.rx_grid})` }),
          el("td", { class: "mono small muted", text: formatUtcShort(r.ts) }),
        ])
      )),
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
        el("td", { class: "mono", style: "font-weight:700;" }, `${txFull} ${s.tx_grid ? `(${s.tx_grid})` : "(NO_FIX)"}`),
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

async function loadSpots() {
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
    renderSpots();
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
    setRoute(routeFromPath(window.location.pathname), false);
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

  document.getElementById("btn-refresh-skimmers").addEventListener("click", loadSkimmers);
  document.getElementById("btn-refresh-spots").addEventListener("click", loadSpots);
  document.getElementById("spot-band-filter").addEventListener("change", loadSpots);
  document.getElementById("spot-tier-filter").addEventListener("change", loadSpots);
  document.getElementById("spot-window-filter").addEventListener("change", loadSpots);
  document.getElementById("spot-submw-only").addEventListener("change", loadSpots);

  const callInput = document.getElementById("spot-call-filter");
  let callTimer = null;
  callInput.addEventListener("input", () => {
    clearTimeout(callTimer);
    callTimer = setTimeout(() => {
      state.selectedLinkKey = null;
      state.selectedCallsign = null;
      loadSpots();
    }, 280);
  });
  callInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      clearTimeout(callTimer);
      loadSpots();
    }
  });

  document.getElementById("spot-color-mode").addEventListener("change", (ev) => {
    state.spotColorMode = ev.target.value;
    renderSpots();
  });
  document.getElementById("btn-spots-fit").addEventListener("click", () => {
    state.spotFitZoom = !state.spotFitZoom;
    renderSpots();
  });
  document.getElementById("spots-map").addEventListener("click", (ev) => {
    if (ev.target.id === "spots-map" || ev.target.tagName === "rect") {
      if (state.selectedLinkKey || state.selectedCallsign) {
        state.selectedLinkKey = null;
        state.selectedCallsign = null;
        renderSpots();
      }
    }
  });

  setRoute(routeFromPath(window.location.pathname), false);
  loadSkimmers();
  setInterval(() => {
    if (document.visibilityState === "visible") {
      loadSkimmers();
      if (state.route === "spots") loadSpots();
    }
  }, 60000);
}

init();
