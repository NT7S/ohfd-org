/**
 * Modular Leaflet + CARTO Dark Matter (OSM) map controller for OHFD.ORG.
 *
 * Designed so the base map factory (`createOhfdLeafletMap`) can also be reused
 * for the Skimmer Directory in the future if desired.
 */

import { buildTerminatorLatLngs } from "./terminator.js";
import {
  aggregateSpotMapData,
  bandColor,
  buildGeodesicSegments,
  snrColor,
} from "./geodesic.js";

const ESRI_DARK_BASE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
const ESRI_DARK_REF_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}";
const ESRI_ATTRIBUTION =
  'Tiles &copy; <a href="https://www.esri.com/" target="_blank" rel="noopener">Esri</a> &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors';

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

function formatTelemetryText(telem) {
  if (!telem) return "";
  const parts = [];
  if (telem.activity || telem.mode) {
    const fMhz = typeof telem.freq_hz === "number" ? `${(telem.freq_hz / 1e6).toFixed(4)} MHz` : "";
    parts.push(["SPOT", fMhz, telem.mode || "", telem.activity || ""].filter(Boolean).join(" "));
  }
  if (telem.check_in_status_label && telem.check_in_status_label !== "NONE") {
    parts.push(`CHK ${telem.check_in_status_label}`);
  }
  if (telem.target_call) {
    parts.push(`PAGE ${telem.target_call}${telem.reason_label ? ` ${telem.reason_label}` : ""}`);
  }
  if (telem.voltage_v !== undefined) parts.push(`${telem.voltage_v} V`);
  if (telem.temp_c !== undefined) parts.push(`${telem.temp_c} °C`);
  if (telem.pressure_hpa !== undefined) parts.push(`${telem.pressure_hpa} hPa`);
  if (telem.humidity_pct !== undefined) parts.push(`${telem.humidity_pct}%`);
  if (telem.altitude_m !== undefined) parts.push(`${telem.altitude_m} m`);
  if (telem.tag) parts.push(`tag=${telem.tag}`);
  if (telem.text) parts.push(telem.text);
  return parts.join(" · ");
}

/**
 * Create a dark-navy-themed Leaflet base map with CARTO Dark Matter OSM tiles
 * and a dedicated non-interactive day/night greyline pane.
 */
export function createOhfdLeafletMap(container, opts = {}) {
  const L = globalThis.L;
  if (!L) throw new Error("Leaflet library not loaded");

  const map = L.map(container, {
    center: opts.center || [25, 0],
    zoom: opts.zoom ?? 2,
    minZoom: 2,
    maxZoom: 16,
    worldCopyJump: true,
    zoomControl: true,
    preferCanvas: false,
    maxBounds: [[-85, -540], [85, 540]],
    maxBoundsViscosity: 0.7,
  });

  L.tileLayer(ESRI_DARK_BASE_URL, {
    maxZoom: 16,
    attribution: ESRI_ATTRIBUTION,
  }).addTo(map);

  L.tileLayer(ESRI_DARK_REF_URL, {
    maxZoom: 16,
    opacity: 0.82,
    attribution: "",
  }).addTo(map);

  // Custom pane order: tiles (200) < terminator (350) < arcs (420) < badges (550) < stations (620)
  const termPane = map.createPane("terminatorPane");
  termPane.style.zIndex = "350";
  termPane.style.pointerEvents = "none";

  const arcsPane = map.createPane("arcsPane");
  arcsPane.style.zIndex = "420";

  const badgesPane = map.createPane("badgesPane");
  badgesPane.style.zIndex = "550";

  const stationsPane = map.createPane("stationsPane");
  stationsPane.style.zIndex = "620";

  const termLayer = L.layerGroup().addTo(map);

  function updateTerminator(date = new Date()) {
    termLayer.clearLayers();
    const t = buildTerminatorLatLngs(date, 2);
    L.polygon(t.nightPolygon, {
      pane: "terminatorPane",
      stroke: false,
      fillColor: "#02060c",
      fillOpacity: 0.34,
      interactive: false,
    }).addTo(termLayer);
    L.polyline(t.line, {
      pane: "terminatorPane",
      color: "#f59e0b",
      opacity: 0.28,
      weight: 1.4,
      interactive: false,
    }).addTo(termLayer);
  }

  updateTerminator();
  return { map, updateTerminator };
}

/**
 * Interactive OHFD Live Spots Propagation Map built on Leaflet + CARTO Dark Matter.
 */
export class SpotsMapController {
  constructor(container, callbacks = {}) {
    this.container = container;
    this.onSelectLink = callbacks.onSelectLink || (() => {});
    this.onSelectCallsign = callbacks.onSelectCallsign || (() => {});
    this.onClearSelection = callbacks.onClearSelection || (() => {});
    this.onViewModeChange = callbacks.onViewModeChange || (() => {});

    this.map = null;
    this.updateTerminator = null;
    this.arcsLayer = null;
    this.badgesLayer = null;
    this.stationsLayer = null;
    this.lastLinks = [];
    this.lastStations = [];
    this.lastBounds = null;
    this.isProgrammaticMove = false;
    this.userAdjustedView = false;
    this.fitMode = true;
  }

  ensureInitialized() {
    if (this.map) return true;
    if (!this.container || !globalThis.L) return false;

    const L = globalThis.L;
    const base = createOhfdLeafletMap(this.container, { center: [25, 0], zoom: 2 });
    this.map = base.map;
    this.updateTerminator = base.updateTerminator;

    this.arcsLayer = L.layerGroup().addTo(this.map);
    this.badgesLayer = L.layerGroup().addTo(this.map);
    this.stationsLayer = L.layerGroup().addTo(this.map);

    this.map.on("click", () => {
      this.onClearSelection();
    });

    this.map.on("zoomend moveend", () => {
      if (!this.isProgrammaticMove) {
        this.userAdjustedView = true;
      }
    });

    return true;
  }

  invalidateAndRefit() {
    if (!this.ensureInitialized()) return;
    requestAnimationFrame(() => {
      if (!this.map) return;
      this.map.invalidateSize({ animate: false });
      if (this.fitMode && !this.userAdjustedView && this.lastBounds) {
        this.applyFitBounds(this.lastBounds, false);
      }
    });
  }

  applyFitBounds(bounds, animate = true) {
    if (!this.map) return;
    this.isProgrammaticMove = true;
    if (bounds) {
      this.map.fitBounds(bounds, {
        padding: [60, 60],
        maxZoom: 7,
        animate,
      });
    } else {
      this.map.setView([25, 0], 2, { animate });
    }
    setTimeout(() => {
      this.isProgrammaticMove = false;
    }, 350);
  }

  fitToSpots() {
    if (!this.ensureInitialized()) return;
    this.fitMode = true;
    this.userAdjustedView = false;
    this.applyFitBounds(this.lastBounds, true);
    this.onViewModeChange(Boolean(this.lastBounds));
  }

  resetToWorld() {
    if (!this.ensureInitialized()) return;
    this.fitMode = false;
    this.userAdjustedView = false;
    this.applyFitBounds(null, true);
    this.onViewModeChange(false);
  }

  resetAutoFit() {
    this.userAdjustedView = false;
  }

  render(spots, opts = {}) {
    const colorMode = opts.colorMode || "band";
    const selectedLinkKey = opts.selectedLinkKey || null;
    const selectedCallsign = opts.selectedCallsign || null;
    const shouldRefit = Boolean(opts.refit);

    const { links, stations } = aggregateSpotMapData(spots);
    this.lastLinks = links;
    this.lastStations = stations;

    const activeBands = new Set(links.map((l) => l.band));

    if (!this.ensureInitialized()) {
      return { links, stations, activeBands, isFitted: false };
    }

    const L = globalThis.L;
    this.updateTerminator(new Date());
    this.arcsLayer.clearLayers();
    this.badgesLayer.clearLayers();
    this.stationsLayer.clearLayers();

    const nowSec = Math.floor(Date.now() / 1000);
    const hasSelection = Boolean(selectedLinkKey || selectedCallsign);
    const showAllBadges = links.length <= 12;

    // Group links that share identical TX/RX endpoints so multi-band midpoint pills stack neatly
    const pairCounts = new Map();
    for (const l of links) {
      const pk = `${l.tx_full}|${l.rx_call}`;
      pairCounts.set(pk, (pairCounts.get(pk) || 0) + 1);
    }
    const pairSeen = new Map();

    // Sort oldest-first so freshest / selected arcs paint cleanly on top
    const sortedLinks = [...links].sort((a, b) => {
      const aSel = a.key === selectedLinkKey ? 1 : 0;
      const bSel = b.key === selectedLinkKey ? 1 : 0;
      if (aSel !== bSel) return aSel - bSel;
      return a.latest_ts - b.latest_ts;
    });

    const boundCoords = [];
    let crossesAntimeridian = false;

    for (const link of sortedLinks) {
      const col = colorMode === "snr" ? snrColor(link.latest_snr) : bandColor(link.band);
      const ageSec = Math.max(0, nowSec - link.latest_ts);
      const ageFade = ageSec <= 1800 ? 0.94 : ageSec <= 21600 ? 0.78 : 0.54;

      const isSelected =
        link.key === selectedLinkKey ||
        (selectedCallsign &&
          (link.tx_full === selectedCallsign || link.rx_call === selectedCallsign));
      const opacity = hasSelection ? (isSelected ? 1.0 : 0.2) : ageFade;
      const weight = isSelected ? 4.2 : 2.6;

      const geo = buildGeodesicSegments(link.tx_lat, link.tx_lon, link.rx_lat, link.rx_lon, 48);
      if (geo.segments.length > 1) crossesAntimeridian = true;

      const snrStr = `${link.latest_snr > 0 ? "+" : ""}${link.latest_snr} dB`;
      const bestStr =
        link.count > 1 && link.best_snr !== link.latest_snr
          ? ` (best ${link.best_snr > 0 ? "+" : ""}${link.best_snr} dB)`
          : "";
      const telemStr = formatTelemetryText(link.telemetry);
      const tipHtml =
        `<div class="ohf-tip-title">${escapeHtml(link.tx_full)} (${escapeHtml(link.tx_grid || "—")}) &rarr; ${escapeHtml(link.rx_call)} (${escapeHtml(link.rx_grid)})</div>` +
        `<div class="ohf-tip-meta" style="color:${col};">${escapeHtml(link.band)} &middot; ${escapeHtml(link.tiers.join("/"))} &middot; SNR ${escapeHtml(snrStr)}${escapeHtml(bestStr)}</div>` +
        `<div class="ohf-tip-sub">${escapeHtml(formatPower(link.tx_pwr_dbm))} &middot; ${link.distance_km !== null ? `${link.distance_km} km` : "—"} &middot; ${escapeHtml(formatAge(ageSec))}${link.count > 1 ? ` (${link.count} spots)` : ""}</div>` +
        (telemStr ? `<div class="ohf-tip-telem">${escapeHtml(telemStr)}</div>` : "");

      for (const seg of geo.segments) {
        const latlngs = seg.map((p) => [p.lat, p.lon]);
        if (!crossesAntimeridian) {
          for (let i = 0; i < latlngs.length; i += 4) boundCoords.push(latlngs[i]);
        }

        if (isSelected) {
          L.polyline(latlngs, {
            pane: "arcsPane",
            color: col,
            weight: 9,
            opacity: 0.24,
            lineCap: "round",
            interactive: false,
          }).addTo(this.arcsLayer);
        }

        L.polyline(latlngs, {
          pane: "arcsPane",
          color: col,
          weight,
          opacity,
          lineCap: "round",
          interactive: false,
        }).addTo(this.arcsLayer);

        // Wide invisible hit target for easy hover/click
        const hitLine = L.polyline(latlngs, {
          pane: "arcsPane",
          color: "#000000",
          weight: 16,
          opacity: 0,
          interactive: true,
        });
        hitLine.bindTooltip(tipHtml, {
          sticky: true,
          direction: "top",
          offset: [0, -10],
          className: "ohf-leaflet-tooltip",
        });
        hitLine.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          this.onSelectLink(link.key);
        });
        hitLine.addTo(this.arcsLayer);
      }

      // Midpoint SNR pill (stack neatly if multiple bands share the exact same TX/RX endpoints)
      if ((showAllBadges && !hasSelection) || isSelected) {
        const pk = `${link.tx_full}|${link.rx_call}`;
        const totalForPair = pairCounts.get(pk) || 1;
        const idxForPair = pairSeen.get(pk) || 0;
        pairSeen.set(pk, idxForPair + 1);
        const offsetY = totalForPair > 1 ? (idxForPair - (totalForPair - 1) / 2) * 24 : 0;
        const pillText = totalForPair > 1 ? `${link.band} ${snrStr}` : snrStr;

        const badgeIcon = L.divIcon({
          className: "ohf-snr-icon",
          html: `<div class="ohf-snr-pill" style="border-color:${col};transform:translate(-50%, calc(-50% + ${offsetY}px));">${escapeHtml(pillText)}</div>`,
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        });
        const badgeMarker = L.marker([geo.midpoint.lat, geo.midpoint.lon], {
          pane: "badgesPane",
          icon: badgeIcon,
          interactive: true,
        });
        badgeMarker.bindTooltip(tipHtml, {
          direction: "top",
          offset: [0, -10],
          className: "ohf-leaflet-tooltip",
        });
        badgeMarker.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          this.onSelectLink(link.key);
        });
        badgeMarker.addTo(this.badgesLayer);
      }
    }

    // Station pins + large, high-contrast callsign pills (~14px bold monospace)
    for (const st of stations) {
      boundCoords.push([st.lat, st.lon]);

      const isSelStation =
        selectedCallsign === st.callsign ||
        (selectedLinkKey &&
          links.some(
            (l) =>
              l.key === selectedLinkKey &&
              (l.tx_full === st.callsign || l.rx_call === st.callsign)
          ));
      const dim = hasSelection && !isSelStation;

      const roleClass = st.isRx && st.isTx ? "both" : st.isRx ? "rx" : "tx";
      const showLabel = stations.length <= 35 || isSelStation;
      const dotHtml = st.isRx
        ? `<span class="ohf-pin-halo"></span><span class="ohf-pin-dot ${roleClass}"></span>`
        : `<span class="ohf-pin-diamond"></span>`;
      const labelHtml = showLabel
        ? `<span class="ohf-call-label ${roleClass}${isSelStation ? " selected" : ""}">${escapeHtml(st.callsign)}</span>`
        : "";

      const pinIcon = L.divIcon({
        className: `ohf-station-icon${dim ? " dimmed" : ""}`,
        html: `<div class="ohf-station-wrap">${dotHtml}${labelHtml}</div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });

      const roleLabel =
        st.isTx && st.isRx ? "TX + RX Skimmer" : st.isRx ? "RX Skimmer" : "TX MEPT / Beacon";
      const pinTipHtml =
        `<div class="ohf-tip-title">${escapeHtml(st.callsign)}${st.grid ? ` (${escapeHtml(st.grid)})` : ""}</div>` +
        `<div class="ohf-tip-sub">${escapeHtml(roleLabel)} &middot; ${escapeHtml(st.bands.join(", "))} &middot; ${st.spots} spot${st.spots === 1 ? "" : "s"}</div>` +
        `<div class="ohf-tip-meta" style="color:#93c5fd;">Best SNR ${st.bestSnr > 0 ? "+" : ""}${st.bestSnr} dB${st.maxDistKm > 0 ? ` &middot; Max ${st.maxDistKm} km` : ""}</div>` +
        `<div class="ohf-tip-hint">Click pin to highlight station paths</div>`;

      const marker = L.marker([st.lat, st.lon], {
        pane: "stationsPane",
        icon: pinIcon,
        zIndexOffset: isSelStation ? 300 : st.isRx ? 150 : 100,
      });
      marker.bindTooltip(pinTipHtml, {
        direction: "top",
        offset: [0, -12],
        className: "ohf-leaflet-tooltip",
      });
      marker.on("click", (ev) => {
        L.DomEvent.stopPropagation(ev);
        this.onSelectCallsign(st.callsign);
      });
      marker.addTo(this.stationsLayer);
    }

    // Compute clean fit bounds (stay on world view if spanning globe or antimeridian)
    let fitBounds = null;
    if (boundCoords.length > 0 && !crossesAntimeridian) {
      const lons = boundCoords.map((c) => c[1]);
      const lats = boundCoords.map((c) => c[0]);
      const lonSpan = Math.max(...lons) - Math.min(...lons);
      const latSpan = Math.max(...lats) - Math.min(...lats);
      if (lonSpan < 210 && latSpan < 120) {
        fitBounds = L.latLngBounds(boundCoords);
      }
    }
    this.lastBounds = fitBounds;

    if (shouldRefit) {
      this.userAdjustedView = false;
    }
    if (this.fitMode && !this.userAdjustedView) {
      this.applyFitBounds(fitBounds, false);
    }

    return {
      links,
      stations,
      activeBands,
      isFitted: this.fitMode && Boolean(fitBounds),
    };
  }
}
