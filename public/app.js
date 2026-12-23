/**
 * OHFD.ORG frontend controller — QRSS-Plus Skimmer Directory,
 * pure-SVG World Map, Live Telemetry Feed & Sub-Milliwatt Club Leaderboard.
 */

const state = {
  route: "directory",
  selectedBand: "",
  selectedRegion: "ALL",
  skimmerData: null,
  spotsData: null,
  bands: [],
};

// Lightweight equirectangular continent silhouettes (lon/lat pairs) for zero-dependency world map
const CONTINENTS = [
  // North America
  [[-168,66],[-162,70],[-140,70],[-125,70],[-105,69],[-85,68],[-75,62],[-64,60],[-56,52],[-60,46],[-67,45],[-70,41],[-76,35],[-81,30],[-80,25],[-83,29],[-90,29],[-97,26],[-97,20],[-87,21],[-83,10],[-78,8],[-84,9],[-92,15],[-105,20],[-110,24],[-117,32],[-124,40],[-125,49],[-135,58],[-150,60],[-164,55],[-166,60]],
  // Greenland
  [[-44,60],[-52,65],[-58,75],[-40,82],[-18,81],[-20,70],[-35,65]],
  // South America
  [[-80,10],[-72,11],[-62,10],[-50,0],[-35,-6],[-38,-14],[-42,-23],[-52,-33],[-65,-42],[-68,-54],[-74,-52],[-73,-38],[-70,-18],[-81,-5]],
  // Europe
  [[-10,36],[-9,43],[-2,43],[-4,48],[2,51],[8,54],[6,60],[14,68],[28,71],[42,67],[50,55],[40,46],[29,41],[24,37],[16,38],[12,44],[5,43],[-5,36]],
  // UK & Ireland
  [[-6,50],[2,51],[0,56],[-5,58],[-8,54]],
  // Africa
  [[-17,15],[-13,28],[-5,36],[10,37],[25,32],[33,31],[43,12],[51,11],[41,-2],[40,-15],[33,-26],[20,-35],[15,-26],[12,-6],[9,4],[-8,5],[-17,14]],
  // Madagascar
  [[44,-25],[47,-25],[50,-14],[47,-13],[44,-20]],
  // Asia
  [[29,41],[42,46],[52,55],[60,68],[85,73],[115,74],[145,71],[175,66],[165,58],[155,51],[140,45],[130,35],[122,30],[115,22],[108,16],[103,2],[99,14],[90,22],[80,8],[72,20],[62,25],[50,30],[36,36]],
  // Japan
  [[130,31],[135,34],[141,38],[145,44],[140,42],[136,36],[131,33]],
  // Indonesia / Borneo / New Guinea
  [[95,5],[105,-6],[115,-8],[120,-6],[116,4],[108,2]],
  [[131,-2],[141,-3],[150,-10],[142,-9],[134,-5]],
  // Australia
  [[114,-22],[122,-17],[131,-12],[136,-12],[143,-11],[149,-20],[153,-28],[150,-37],[140,-38],[131,-32],[122,-34],[115,-34],[113,-26]],
  // New Zealand
  [[167,-46],[172,-43],[178,-37],[174,-35],[172,-41],[166,-45]],
];

function lonToX(lon) { return ((lon + 180) / 360) * 1000; }
function latToY(lat) { return ((90 - lat) / 180) * 500; }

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

function setRoute(route, pushState = false) {
  state.route = route;
  if (pushState) {
    const path = route === "directory" ? "/" : `/${route}`;
    if (window.location.pathname !== path) {
      history.pushState({ route }, "", path);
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
    subEl.textContent = "Zero clock, zero GPS, zero NTP. See which bands have active OHFD30 / OHFD60 / OHFD120 ears on right now before firing up your 10 mW beacon.";
  } else if (route === "spots") {
    titleEl.textContent = "Live OHFD Telemetry & Sub-Milliwatt Club";
    subEl.textContent = "Real-time decoded OHFD30 / OHFD60 / OHFD120 beacons, solar weather telemetry, and the Sub-Milliwatt Club (≤ 0 dBm) km/mW leaderboard.";
    if (!state.spotsData) loadSpots();
  } else {
    titleEl.textContent = "OHFD Quickstart & Calling Frequencies";
    subEl.textContent = "Get a skimmer on the air in 10 minutes or build a clockless solar HF beacon with Etherkit JTEncode v1.6.0.";
  }
}

/* ==================== WORLD MAP ==================== */

function renderWorldMap(skimmers) {
  const svg = document.getElementById("world-map");
  const tooltip = document.getElementById("map-tooltip");
  svg.replaceChildren();

  // Ocean background
  svg.appendChild(svgEl("rect", { x: 0, y: 0, width: 1000, height: 500, fill: "#09111b" }));

  // Maidenhead field grid (every 20 deg lon, 10 deg lat)
  const gridG = svgEl("g", { stroke: "#152233", "stroke-width": 0.7 });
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
    stroke: "#1d3147", "stroke-width": 1, "stroke-dasharray": "4 4",
  }));

  // Continents
  const landG = svgEl("g", { fill: "#172536", stroke: "#283c54", "stroke-width": 1 });
  for (const poly of CONTINENTS) {
    const pts = poly.map(([lon, lat]) => `${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`).join(" ");
    landG.appendChild(svgEl("polygon", { points: pts }));
  }
  svg.appendChild(landG);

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

function renderSpots() {
  const data = state.spotsData;
  if (!data) return;

  document.getElementById("stat-spots-24h").textContent = String(data.stats_24h.spots);
  document.getElementById("stat-tx-24h").textContent = String(data.stats_24h.unique_tx);
  document.getElementById("stat-rx-24h").textContent = String(data.stats_24h.unique_rx);

  // Sub-Milliwatt Club Leaderboard
  const submwEl = document.getElementById("submw-container");
  submwEl.replaceChildren();
  if (!data.submw_leaderboard || data.submw_leaderboard.length === 0) {
    submwEl.appendChild(
      el("div", { class: "empty-state" }, [
        "No sub-milliwatt (≤ 0 dBm) spots logged yet. Put a 100 µW (−10 dBm) or 10 µW (−20 dBm) OHFD beacon on the air and claim the #1 km/mW spot!",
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
        "No live OHFD spots reported to ohfd.org yet. Start ",
        el("code", { text: "ohfd-decode --directory-url https://ohfd.org" }),
        " or check ",
        el("a", { href: "https://pskreporter.info/pskmap.html?preset&callsign=ZZZZZ&mode=OHFD30&timerange=86400", target: "_blank", rel: "noopener", text: "PSKReporter" }),
        ".",
      ])
    );
    return;
  }

  const tbl = el("table", {}, [
    el("thead", {}, el("tr", {}, [
      el("th", { text: "UTC" }),
      el("th", { text: "Beacon" }),
      el("th", { text: "Power" }),
      el("th", { text: "Tier / Band" }),
      el("th", { text: "SNR" }),
      el("th", { text: "Distance" }),
      el("th", { text: "Telemetry" }),
      el("th", { text: "Skimmer" }),
    ])),
    el("tbody", {}, data.spots.map((s) =>
      el("tr", {}, [
        el("td", { class: "mono small muted", text: formatUtcShort(s.ts) }),
        el("td", { class: "mono", style: "font-weight:700;" }, `${s.tx_call}${s.tx_ssid ? `-${s.tx_ssid}` : ""} ${s.tx_grid ? `(${s.tx_grid})` : "(NO_FIX)"}`),
        el("td", { class: "mono small", text: formatPower(s.tx_pwr_dbm) }),
        el("td", { class: "mono small", text: `${s.tier} · ${s.band}` }),
        el("td", { class: "mono", text: `${s.snr_db > 0 ? "+" : ""}${s.snr_db} dB` }),
        el("td", { class: "mono small", text: s.distance_km !== null ? `${s.distance_km} km` : "—" }),
        el("td", {}, renderTelemetryChips(s.telemetry)),
        el("td", { class: "mono small", text: `${s.rx_call} (${s.rx_grid})` }),
      ])
    )),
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
  const submw = document.getElementById("spot-submw-only").checked ? "1" : "";
  const qs = new URLSearchParams();
  if (band) qs.set("band", band);
  if (tier) qs.set("tier", tier);
  if (submw) qs.set("submw", "1");
  try {
    const res = await fetch(`/api/v1/spots${qs.toString() ? `?${qs}` : ""}`);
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
      setRoute(a.dataset.route, true);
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
  document.getElementById("spot-submw-only").addEventListener("change", loadSpots);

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
