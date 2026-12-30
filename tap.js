/* マイクやタブの音声を画面側へ渡すだけの部品(d=左またはモノラル, e=右) */
registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Float32Array(1024); this.c = new Float32Array(1024); this.n = 0; }
  process(inp) {
    const x = inp[0][0], y = inp[0][1]; if (!x) return true;
    if (!this.n) { this.f = currentFrame; this.two = false; }
    this.b.set(x, this.n); if (y) this.two = true; this.c.set(y || x, this.n); this.n += x.length;
    if (this.n >= 1024) { this.port.postMessage({ t: this.f / sampleRate, d: this.b.slice(), e: this.two ? this.c.slice() : null }); this.n = 0; }
    return true;
  }
});
