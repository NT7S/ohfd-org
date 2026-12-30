/**
 * ohfd-rx.js — Pure ES module wrapping ohfd_decode.wasm (Rust ohf-phy OHFD30/60/120 decoder)
 * with streaming arbitrary-sample-rate resampling to 48 kHz, sliding-window deduplication,
 * and Schema 7.0 Spot-ACK matching.
 *
 * Works in both Browser Web Workers and Node.js tests.
 * Copyright (c) 2026 Jason Milldrum (NT7S) / open-hf-2800 contributors — MIT License
 */

export const OHFD_RX_SAMPLE_RATE = 48000;
export const OHFD_RX_BASEBAND_RATE = 800;

const textDecoder = new TextDecoder("utf-8");

/**
 * Stateful streaming linear resampler from arbitrary input sampleRate (e.g. 44100 Hz on iOS)
 * to 48000 Hz, preserving phase and boundary sample across chunks.
 */
export class StreamingResampler48k {
  constructor(inRate) {
    this.reset(inRate);
  }

  reset(inRate) {
    const r = Number(inRate);
    this.inRate = Number.isFinite(r) && r >= 8000 && r <= 384000 ? r : OHFD_RX_SAMPLE_RATE;
    this.ratio = this.inRate / OHFD_RX_SAMPLE_RATE; // input samples per output sample
    this.pos = 0.0;
    this.prevSample = 0.0;
    this.hasPrev = false;
  }

  process(input) {
    if (!input || input.length === 0) return new Float32Array(0);
    if (Math.abs(this.inRate - OHFD_RX_SAMPLE_RATE) < 1.0) {
      const out = new Float32Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const v = input[i];
        out[i] = Number.isFinite(v) ? v : 0.0;
      }
      return out;
    }
    const nIn = input.length;
    const maxOut = Math.ceil(nIn / this.ratio) + 4;
    const out = new Float32Array(maxOut);
    let outLen = 0;

    let p = this.pos;
    while (p < nIn) {
      const i0 = Math.floor(p);
      const frac = p - i0;
      const raw0 = i0 < 0 ? (this.hasPrev ? this.prevSample : input[0]) : input[i0];
      const s0 = Number.isFinite(raw0) ? raw0 : 0.0;
      if (i0 + 1 >= nIn) {
        // Need next chunk to interpolate accurately across the boundary
        break;
      }
      const raw1 = input[i0 + 1];
      const s1 = Number.isFinite(raw1) ? raw1 : 0.0;
      out[outLen++] = s0 + (s1 - s0) * frac;
      p += this.ratio;
    }

    const lastRaw = input[nIn - 1];
    this.prevSample = Number.isFinite(lastRaw) ? lastRaw : 0.0;
    this.hasPrev = true;
    this.pos = p - nIn;
    return out.subarray(0, outLen);
  }
}

/**
 * Compute input RMS dBFS, peak dBFS, and clipping flag on a Float32Array chunk.
 */
export function measureAudioLevel(samples) {
  if (!samples || samples.length === 0) {
    return { rmsDb: -100, peakDb: -100, clipping: false };
  }
  let sumSq = 0;
  let peak = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) continue;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    sumSq += v * v;
    count++;
  }
  if (count === 0) {
    return { rmsDb: -100, peakDb: -100, clipping: false };
  }
  const rms = Math.sqrt(sumSq / count);
  const rmsDb = Math.max(-100, Math.min(0, 20 * Math.log10(rms + 1e-6)));
  const peakDb = Math.max(-100, Math.min(0, 20 * Math.log10(peak + 1e-6)));
  return {
    rmsDb: Math.round(rmsDb * 10) / 10,
    peakDb: Math.round(peakDb * 10) / 10,
    clipping: peak >= 0.92,
  };
}

const PORTABLE_MODIFIERS = new Set([
  "P", "M", "MM", "AM", "QRP", "POTA", "SOTA", "B", "R", "LH", "AE", "AG", "KT",
]);

/**
 * Extract base callsign (up to 6-char core without -SSID or /P, /M, /QRP suffixes)
 * for matching against Schema 7.0 target_call.
 */
export function normalizeTargetMatchCall(rawCall) {
  const s = String(rawCall || "").trim().toUpperCase();
  if (!s) return "";
  const parts = s
    .split("/")
    .map((p) => p.replace(/-(?:[0-9]|1[0-5])$/, "").trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];

  const nonMod = parts.filter((p) => !PORTABLE_MODIFIERS.has(p) && !/^\d+$/.test(p));
  const pool = nonMod.length > 0 ? nonMod : parts;
  // Prefer tokens with canonical amateur callsign structure (prefix + digit + suffix letters)
  const callLike = pool.filter((p) => /^[A-Z0-9]{1,2}\d+[A-Z]+$/.test(p));
  const candidates = callLike.length > 0 ? callLike : pool;
  // If multiple callsign-like parts exist (e.g. VE7/NT7S or HB9/K1A), prefer the one with a suffix after the digit
  // and if tied on structure, take the rightmost non-modifier callsign (standard CEPT prefix/call format).
  if (candidates.length > 1) {
    const withAlphaSuffix = candidates.filter((p) => /\d[A-Z]{1,4}$/.test(p));
    if (withAlphaSuffix.length === 1) return withAlphaSuffix[0];
    return candidates[candidates.length - 1];
  }
  return candidates[0];
}

/**
 * Classify a decoded OHFD frame as a Schema 7.0 Page/ACK targeting `myCall`.
 * Returns null if not a matching Schema 7.0 ACK for this operator.
 */
export function classifyAckForStation(frame, myCall) {
  if (!frame || frame.schema !== 7 || frame.payload?.kind !== "page_ack") return null;
  const target = String(frame.payload.target_call || "").trim().toUpperCase();
  const mine = normalizeTargetMatchCall(myCall);
  if (!target || !mine) return null;
  if (target !== mine && target !== String(myCall || "").trim().toUpperCase()) {
    return null;
  }
  const reason = Number(frame.payload.reason);
  const reasonLabel = String(frame.payload.reason_label || `REASON_${reason}`);
  let kind = "info";
  if (reason === 4 || reason === 6 || reason === 7) kind = "ok";
  else if (reason === 5) kind = "rejected";
  return {
    matched: true,
    kind,
    reason,
    reasonLabel,
    targetCall: target,
    fromCall: frame.full_callsign || frame.callsign,
    snrDb: frame.snr_db,
    audioHz: frame.audio_hz,
    tier: frame.tier,
  };
}

/**
 * Sliding-window duplicate suppressor for repeated decodes of the same burst.
 */
export function makeDecodeDeduper(ttlMs = 180_000) {
  const seen = new Map();
  return function filterNew(frames, nowMs = Date.now()) {
    for (const [k, ts] of seen.entries()) {
      if (nowMs - ts > ttlMs) seen.delete(k);
    }
    const fresh = [];
    for (const f of frames || []) {
      const key = `${f.tier}|${f.full_callsign}|${f.seq}|${f.schema}|${f.summary}`;
      if (!seen.has(key)) {
        seen.set(key, nowMs);
        fresh.push(f);
      }
    }
    return fresh;
  };
}

/**
 * Load ohfd_decode.wasm from a URL, Response, or ArrayBuffer/Uint8Array.
 */
export async function loadOhfdDecoderWasm(source = "./ohfd_decode.wasm") {
  let instance;
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    ({ instance } = await WebAssembly.instantiate(source, {}));
  } else if (typeof WebAssembly.instantiateStreaming === "function") {
    const resp = typeof source === "string" ? await fetch(source) : source;
    if (!resp.ok) throw new Error(`Failed to fetch ${source}: HTTP ${resp.status}`);
    try {
      ({ instance } = await WebAssembly.instantiateStreaming(resp.clone(), {}));
    } catch {
      const buf = await resp.arrayBuffer();
      ({ instance } = await WebAssembly.instantiate(buf, {}));
    }
  } else {
    const resp = typeof source === "string" ? await fetch(source) : source;
    const buf = await resp.arrayBuffer();
    ({ instance } = await WebAssembly.instantiate(buf, {}));
  }

  const ex = instance.exports;
  const mem = ex.memory;
  const inputCap = ex.ohfd_rx_input_cap() >>> 0;
  let resampler = new StreamingResampler48k(OHFD_RX_SAMPLE_RATE);
  let currentCenterHz = 2600;

  function init(opts = {}) {
    const rawCenter = Number(opts.centerHz ?? 2600);
    currentCenterHz = Number.isFinite(rawCenter) ? Math.max(300, Math.min(3500, rawCenter)) : 2600;
    const tiersMask = (Number(opts.tiersMask ?? 1) >>> 0) || 1;
    const osdOrder = Math.max(0, Math.min(3, Number(opts.osdOrder ?? 2) | 0));
    ex.ohfd_rx_init(currentCenterHz, tiersMask, osdOrder);
    resampler.reset(OHFD_RX_SAMPLE_RATE);
  }

  function pushAudio(samples, sampleRate = OHFD_RX_SAMPLE_RATE) {
    const level = measureAudioLevel(samples);
    const rateNum = Number(sampleRate);
    if (Number.isFinite(rateNum) && rateNum >= 8000 && Math.abs(rateNum - resampler.inRate) >= 1.0) {
      resampler.reset(rateNum);
    }
    const pcm48k = resampler.process(samples);
    let bbLen = 0;
    if (pcm48k.length === 0) {
      bbLen = ex.ohfd_rx_push(0) >>> 0;
    } else {
      let off = 0;
      while (off < pcm48k.length) {
        const chunkLen = Math.min(inputCap, pcm48k.length - off);
        const ptr = ex.ohfd_rx_input_ptr() >>> 0;
        const view = new Float32Array(mem.buffer, ptr, chunkLen);
        view.set(pcm48k.subarray(off, off + chunkLen));
        bbLen = ex.ohfd_rx_push(chunkLen) >>> 0;
        off += chunkLen;
      }
    }
    return {
      bufferedSec: Math.round((bbLen / OHFD_RX_BASEBAND_RATE) * 10) / 10,
      ...level,
    };
  }

  function computeSpectrum() {
    const nBins = ex.ohfd_rx_compute_spectrum() >>> 0;
    const ptr = ex.ohfd_rx_spectrum_ptr() >>> 0;
    return new Float32Array(mem.buffer, ptr, nBins).slice();
  }

  function decode() {
    const nBytes = ex.ohfd_rx_decode() >>> 0;
    if (nBytes === 0) return [];
    const ptr = ex.ohfd_rx_json_ptr() >>> 0;
    const bytes = new Uint8Array(mem.buffer, ptr, nBytes).slice();
    const text = textDecoder.decode(bytes);
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  }

  init({ centerHz: 2600, tiersMask: 1, osdOrder: 2 });
  return {
    init,
    pushAudio,
    computeSpectrum,
    decode,
    getCenterHz: () => currentCenterHz,
  };
}
