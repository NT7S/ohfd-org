/**
 * ohfd-rx-worker.js — Dedicated Module Web Worker running ohfd_decode.wasm
 * off the main UI thread so phone browsers stay silky-smooth during real-time
 * microphone capture, spectrum rendering, and periodic OHFD decoding sweeps.
 */

import {
  classifyAckForStation,
  loadOhfdDecoderWasm,
  makeDecodeDeduper,
} from "./ohfd-rx.js";

let decoder = null;
let myCall = "";
let dedupe = makeDecodeDeduper(30_000);
let decodeTimer = null;
let running = false;
let sweepIntervalMs = 4000;
let lastBufferedSec = 0;
let lastMeterAt = 0;
let sweepInProgress = false;
let dirtySinceSweep = false;
let txPaused = false;

function scheduleNextSweep() {
  stopTimer();
  if (!running) return;
  decodeTimer = setTimeout(() => {
    decodeTimer = null;
    runDecodeSweep(false);
    scheduleNextSweep();
  }, sweepIntervalMs);
}

function runDecodeSweep(manual = false) {
  if (!decoder || sweepInProgress) return;
  if (!manual && (txPaused || !dirtySinceSweep)) return;
  if (lastBufferedSec < 27.6) {
    if (manual) {
      self.postMessage({
        type: "sweep",
        sweepMs: 0,
        bufferedSec: lastBufferedSec,
        frames: [],
        ackAlerts: [],
        skippedReason: "buffering",
      });
    }
    return;
  }
  sweepInProgress = true;
  dirtySinceSweep = false;
  try {
    const t0 = performance.now();
    const raw = decoder.decode();
    const sweepMs = Math.round(performance.now() - t0);
    const fresh = dedupe(raw);
    const ackAlerts = [];
    for (const f of fresh) {
      const ack = classifyAckForStation(f, myCall);
      if (ack) ackAlerts.push(ack);
    }
    self.postMessage({
      type: "sweep",
      sweepMs,
      bufferedSec: lastBufferedSec,
      frames: fresh,
      ackAlerts,
    });
  } catch (err) {
    self.postMessage({ type: "error", message: `Decode sweep failed: ${err?.message || err}` });
  } finally {
    sweepInProgress = false;
  }
}

function startTimer(intervalMs = 4000) {
  sweepIntervalMs = Math.max(1000, Number(intervalMs) || 4000);
  running = true;
  scheduleNextSweep();
}

function stopTimer() {
  if (decodeTimer !== null) {
    clearTimeout(decodeTimer);
    decodeTimer = null;
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === "load") {
      if (!decoder) {
        decoder = await loadOhfdDecoderWasm(msg.wasmUrl || "./ohfd_decode.wasm");
      }
      myCall = String(msg.myCall || "");
      decoder.init({
        centerHz: msg.centerHz ?? 2600,
        tiersMask: msg.tiersMask ?? 1,
        osdOrder: msg.osdOrder ?? 2,
      });
      dedupe = makeDecodeDeduper(30_000);
      lastBufferedSec = 0;
      dirtySinceSweep = false;
      txPaused = false;
      startTimer(msg.sweepIntervalMs || 4000);
      self.postMessage({ type: "ready", centerHz: decoder.getCenterHz() });
      return;
    }

    if (msg.type === "reconfig" && decoder) {
      decoder.init({
        centerHz: msg.centerHz ?? 2600,
        tiersMask: msg.tiersMask ?? 1,
        osdOrder: msg.osdOrder ?? 2,
      });
      dedupe = makeDecodeDeduper(30_000);
      lastBufferedSec = 0;
      dirtySinceSweep = false;
      self.postMessage({ type: "reconfigured", centerHz: decoder.getCenterHz() });
      return;
    }

    if (msg.type === "setMyCall") {
      myCall = String(msg.myCall || "");
      return;
    }

    if (msg.type === "txActive") {
      txPaused = Boolean(msg.active);
      return;
    }

    if (msg.type === "audio" && decoder && msg.samples) {
      const stats = decoder.pushAudio(msg.samples, msg.sampleRate || 48000);
      lastBufferedSec = stats.bufferedSec;
      dirtySinceSweep = true;
      const now = performance.now();
      if (now - lastMeterAt >= 120) {
        lastMeterAt = now;
        const spectrum = decoder.computeSpectrum();
        self.postMessage(
          {
            type: "meter",
            bufferedSec: stats.bufferedSec,
            rmsDb: stats.rmsDb,
            peakDb: stats.peakDb,
            clipping: stats.clipping,
            spectrum,
          },
          [spectrum.buffer]
        );
      }
      return;
    }

    if (msg.type === "decodeNow") {
      runDecodeSweep(true);
      return;
    }

    if (msg.type === "stop") {
      running = false;
      stopTimer();
      lastBufferedSec = 0;
      dirtySinceSweep = false;
      txPaused = false;
      return;
    }
  } catch (err) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
