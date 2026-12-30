/**
 * ohfd-mic-worklet.js — Minimal AudioWorkletProcessor forwarding mono mic PCM
 * chunks (~2048 samples) to the main thread for transfer to ohfd-rx-worker.js.
 */
class OhfdMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    let i = 0;
    while (i < input.length) {
      const space = this.buf.length - this.offset;
      const take = Math.min(space, input.length - i);
      this.buf.set(input.subarray(i, i + take), this.offset);
      this.offset += take;
      i += take;
      if (this.offset >= this.buf.length) {
        const chunk = this.buf;
        this.port.postMessage(chunk, [chunk.buffer]);
        this.buf = new Float32Array(2048);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("ohfd-mic-processor", OhfdMicProcessor);
