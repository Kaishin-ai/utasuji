/* うたすじ 信号処理: 画面・Worker・テストの3か所から同じものを使う */
(function (G) {
  const FPS = 100;                       // 音程データは1秒100コマ
  const hz2m = f => 69 + 12 * Math.log2(f / 440), m2hz = m => 440 * 2 ** ((m - 69) / 12);
  const fold = d => d - 12 * Math.round(d / 12);   // オクターブ違いは同じ音とみなす
  const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
  const ramp = (x, zero, full) => clamp((x - zero) / (full - zero), 0, 1) * 100;
  const mean = a => { let s = 0; for (const x of a) s += x; return a.length ? s / a.length : NaN; };
  const quant = (a, q) => { if (!a.length) return NaN; const b = Float64Array.from(a).sort(); return b[Math.min(b.length - 1, Math.floor(q * b.length))]; };
  const median = a => quant(a, .5);
  const std = a => { const m = mean(a); return Math.sqrt(mean(Array.from(a, x => (x - m) * (x - m)))); };

  /* ---------- FFT ---------- */
  function makeFFT(n) {
    const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2), rev = new Uint32Array(n), bits = Math.log2(n);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i >> b & 1) r |= 1 << (bits - 1 - b); rev[i] = r; }
    return (re, im) => {
      for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1, step = n / len;
        for (let i = 0; i < n; i += len) for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = i + k, b = a + half, xr = re[b] * cos[w] - im[b] * sin[w], xi = re[b] * sin[w] + im[b] * cos[w];
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        }
      }
    };
  }

  /* ---------- 原曲から歌の音程を取り出す ----------
     中央に定位した音を強め、倍音の並びから「歌らしい高さ」を点数化し、
     時間方向にいちばん滑らかにつながる線を選ぶ(ビタビ法)。 */
  const RANGE = { male: [82, 720, 57], female: [150, 1200, 67], auto: [92, 1050, 62] };
  function extract(L, R, sr, opt, progress) {
    const [lo, hi, center] = RANGE[opt.voice] || RANGE.auto, stem = !!opt.stem;
    const N = 2048, W = 1280, hop = Math.round(sr / 50), frames = Math.max(1, Math.floor(L.length / hop));
    const fft = makeFFT(N), re = new Float32Array(N), im = new Float32Array(N), win = new Float32Array(W);
    for (let i = 0; i < W; i++) win[i] = .5 - .5 * Math.cos(2 * Math.PI * (i + .5) / W);
    const top = Math.min(N / 2 - 2, Math.floor(5200 / sr * N)), mag = new Float32Array(top + 2), pk = new Float32Array(top + 2), cum = new Float64Array(top + 3);
    const STEP = .2, B = Math.floor((hz2m(hi) - hz2m(lo)) / STEP) + 1, H = 10, m0 = hz2m(lo);
    const pos = new Float32Array(B * H), sub = new Float32Array(B * H), wt = Array.from({ length: H }, (_, h) => (stem ? .84 : .9) ** h), prior = new Float32Array(B);
    for (let b = 0; b < B; b++) {
      const f = m2hz(m0 + b * STEP) / sr * N, z = (m0 + b * STEP - center) / 13;
      prior[b] = stem ? 1 : Math.exp(-.5 * z * z);
      for (let h = 0; h < H; h++) { pos[b * H + h] = f * (h + 1); sub[b * H + h] = f * (h + .5); }
    }
    const at = x => { if (x >= top) return 0; const i = x | 0, a = x - i; return pk[i] * (1 - a) + pk[i + 1] * a; };
    const sal = new Float32Array(frames * B), peak = new Float32Array(frames), level = new Float32Array(frames);
    let em = 0, es = 0;
    const K = top + 2, spec = new Float32Array(frames * K);
    for (let t = 0; t < frames; t++) {
      re.fill(0); im.fill(0);
      const s0 = t * hop - (W >> 1);
      for (let i = 0; i < W; i++) { const j = s0 + i; if (j >= 0 && j < L.length) { re[i] = L[j] * win[i]; im[i] = R[j] * win[i]; } }
      fft(re, im);
      let e = 0;
      for (let k = 1; k <= top + 1; k++) {
        const a = re[k], b = im[k], c = re[N - k], d = im[N - k];
        const lr = (a + c) / 2, li = (b - d) / 2, rr = (b + d) / 2, ri = (c - a) / 2;
        const M = Math.hypot(lr + rr, li + ri) / 2, S = Math.hypot(lr - rr, li - ri) / 2;
        em += M * M; es += S * S;
        const v = stem ? M + S : Math.max(0, M - 1.2 * S);
        e += v * v; spec[t * K + k] = Math.sqrt(v);
      }
      level[t] = Math.sqrt(e);
      if (progress && t % 200 === 0) progress(t / frames * .4);
    }
    /* 伴奏を抑える: 前にも後にも同じ高さで鳴り続ける成分は楽器とみなして引く(声は揺れるので残る) */
    const Q = 8, beta = stem ? 0 : .85, past = new Float64Array(K), next = new Float64Array(K);
    for (let t = 1; t <= Q && t < frames; t++) for (let k = 0; k < K; k++) next[k] += spec[t * K + k];
    for (let t = 0; t < frames; t++) {
      const o0 = t * K; for (let k = 1; k < K; k++) mag[k] = Math.max(0, spec[o0 + k] - beta * Math.min(past[k], next[k]) / Q);
      for (let k = 0; k < K; k++) { past[k] += spec[o0 + k]; if (t >= Q) past[k] -= spec[o0 - Q * K + k]; if (t + 1 < frames) next[k] -= spec[o0 + K + k]; if (t + Q + 1 < frames) next[k] += spec[o0 + (Q + 1) * K + k]; }
      cum[0] = 0; mag[0] = 0; for (let k = 0; k <= top + 1; k++) cum[k + 1] = cum[k] + mag[k];
      for (let k = 0; k <= top + 1; k++) { const a = Math.max(0, k - 14), b = Math.min(top + 1, k + 14); pk[k] = Math.max(0, mag[k] - 1.15 * (cum[b + 1] - cum[a]) / (b - a + 1)); }
      let best = 0;
      for (let b = 0; b < B; b++) {
        let s = 0; const o = b * H;
        for (let h = 0; h < H; h++) s += wt[h] * (at(pos[o + h]) - .6 * at(sub[o + h]));
        s = Math.max(0, s) * prior[b]; sal[t * B + b] = s; if (s > best) best = s;
      }
      peak[t] = best;
      if (progress && t % 200 === 0) progress(.4 + t / frames * .45);
    }
    /* 歌の大きさは場所で変わる(Aメロは小さく、サビは大きい)。前後8秒の強さを基準にし、曲全体の基準の3割より下には下げない */
    const ref = quant(peak, .8) || 1, near = local(peak, 400, .8), loud = quant(level, .9) * .03;
    const rel = new Float32Array(frames); for (let t = 0; t < frames; t++) { near[t] = stem ? ref : Math.max(ref * 0.3, near[t] ** .8 * ref ** .2); rel[t] = peak[t] / near[t]; }
    const thr = stem ? .22 : clamp(split(rel) * (opt.sens || .65), .25, .7);
    // ビタビ: 状態 0..B-1 = 有声, B = 無声
    const back = new Int16Array(frames * (B + 1)), line = th => {
    let prev = new Float32Array(B + 1), cur = new Float32Array(B + 1);
    const D = 9, slide = .035, jump = .75, onoff = .7;
    for (let t = 0; t < frames; t++) {
      let gb = 0; for (let b = 1; b < B; b++) if (prev[b] > prev[gb]) gb = b;
      const quiet = level[t] < loud, o = t * (B + 1), nr = near[t];
      for (let b = 0; b < B; b++) {
        let bs = prev[gb] - jump, bi = gb;
        if (prev[B] - onoff > bs) { bs = prev[B] - onoff; bi = B; }
        for (let d = -D; d <= D; d++) { const j = b + d; if (j < 0 || j >= B) continue; const s = prev[j] - slide * Math.abs(d); if (s > bs) { bs = s; bi = j; } }
        cur[b] = bs + (quiet ? -1 : Math.min(1.6, sal[t * B + b] / nr) - th); back[o + b] = bi;
      }
      if (prev[gb] - onoff > prev[B]) { cur[B] = prev[gb] - onoff; back[o + B] = gb; } else { cur[B] = prev[B]; back[o + B] = B; }
      let mx = -1e9; for (let b = 0; b <= B; b++) if (cur[b] > mx) mx = cur[b];
      for (let b = 0; b <= B; b++) cur[b] -= mx;
      [prev, cur] = [cur, prev];
    }
    let st = 0; for (let b = 1; b <= B; b++) if (prev[b] > prev[st]) st = b;
    const slow = new Float32Array(frames).fill(NaN);
    for (let t = frames - 1; t >= 0; t--) {
      if (st < B) { const i = t * B + st, a = st ? sal[i - 1] : 0, c = st < B - 1 ? sal[i + 1] : 0, q = a - 2 * sal[i] + c; slow[t] = m0 + STEP * (st + (q < 0 ? clamp(.5 * (a - c) / q, -.5, .5) : 0)); }
      st = back[t * (B + 1) + st];
    }
    const n = Math.ceil(L.length / sr * FPS), f0 = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) { const a = i >> 1; if (a >= frames) break; f0[i] = i & 1 && a + 1 < frames && Math.abs(slow[a + 1] - slow[a]) < 1 ? (slow[a] + slow[a + 1]) / 2 : slow[a]; }
    return stem ? f0 : tidy(f0); };
    /* 前奏のベースなど、歌の高さから13半音以上はなれて孤立した区間は歌とみなさない */
    const tidy = y => { const m = median(y.filter(p => p === p)); let a = -1, z = 0; for (let i = 0; i <= y.length + 40; i++) { if (y[i] === y[i]) { if (a < 0) a = i; z = i; } else if (a >= 0 && i - z > 40) { if (Math.abs(median(y.subarray(a, z + 1).filter(p => p === p)) - m) > 13) y.fill(NaN, a, z + 1); a = -1; } } return y; };
    const f0 = line(thr), alts = opt.alts ? [line(Math.max(.12, thr - .14)), f0, line(thr + .14)] : null;
    if (progress) progress(.97);
    return { f0, alts, mono: es < em * 1e-3, ...segment(f0) };
  }

  /* 0.4秒でならした強さを2群に分ける境目(大津の方法) */
  function split(x) {
    const w = 10, sm = new Float32Array(x.length); let s = 0; for (let i = 0; i < x.length + w; i++) { if (i < x.length) s += x[i]; if (i >= 2 * w + 1) s -= x[i - 2 * w - 1]; if (i >= w) sm[i - w] = s / (2 * w + 1); }
    const hi = quant(sm, .98) || 1, h = new Float64Array(64); for (const v of sm) h[Math.min(63, Math.floor(v / hi * 63))]++;
    let tot = 0, all = 0; h.forEach((c, i) => { tot += c; all += c * i; }); let a = 0, sa = 0, best = -1, at = 0;
    for (let i = 0; i < 63; i++) { a += h[i]; sa += h[i] * i; if (!a || a === tot) continue; const d = sa / a - (all - sa) / (tot - a), v = a * (tot - a) * d * d; if (v > best) { best = v; at = i + 1; } }
    return at / 63 * hi;
  }

  /* 前後w コマの範囲での分位点(0.5秒おきに求めて間をつなぐ) */
  function local(x, w, q) {
    const n = x.length, y = new Float32Array(n), S = 25, k = []; for (let t = 0; t < n + S; t += S) k.push(quant(x.subarray(Math.max(0, Math.min(t, n - 1) - w), Math.min(n, t + w)), q));
    for (let t = 0; t < n; t++) { const i = Math.floor(t / S), a = t / S - i; y[t] = k[i] * (1 - a) + (k[i + 1] ?? k[i]) * a; } return y;
  }

  /* 音程の線 → 音符 → フレーズ */
  function segment(f0) {
    let c = 0, s = 0; for (const p of f0) if (p === p) { c += Math.cos(2 * Math.PI * p); s += Math.sin(2 * Math.PI * p); }
    const tune = Math.atan2(s, c) / 2 / Math.PI, raw = [];
    const sm = medfilt(f0, 5);
    let i = 0;
    while (i < sm.length) {
      if (sm[i] !== sm[i]) { i++; continue; }
      let j = i + 1, off = 0; const v = [sm[i]]; let m = sm[i];
      while (j < sm.length && sm[j] === sm[j]) {
        if (Math.abs(sm[j] - m) > .65) { if (++off >= 7) { j -= off - 1; break; } } else { off = 0; }
        v.push(sm[j]); if (v.length % 4 === 0) m = median(v.slice(-40)); j++;
      }
      raw.push({ a: i, b: j, p: median(v.slice(0, j - i)) }); i = j;
    }
    const notes = [];
    for (const r of raw) {
      const p = Math.round(r.p - tune) + tune, l = notes[notes.length - 1];
      if (l && Math.abs(l.p - p) < .1 && r.a - l.b <= 5) { l.b = r.b; continue; }
      if (r.b - r.a >= 8) notes.push({ a: r.a, b: r.b, p });
    }
    return { notes, phrases: phrasesOf(notes), tune };
  }
  function phrasesOf(notes) {
    const out = []; let s = 0;
    for (let i = 1; i <= notes.length; i++) {
      const gap = i < notes.length ? notes[i].a - notes[i - 1].b : 1e9, len = notes[i - 1].b - notes[s].a;
      if (gap > 60 || len > 700 && gap > 15 || len > 1000) { out.push({ i: s, j: i, a: notes[s].a, b: notes[i - 1].b }); s = i; }
    }
    return out;
  }
  function medfilt(x, w) {
    const r = w >> 1, y = Float32Array.from(x), a = [];
    for (let i = 0; i < x.length; i++) { if (x[i] !== x[i]) continue; a.length = 0; for (let j = Math.max(0, i - r); j <= i + r && j < x.length; j++) if (x[j] === x[j]) a.push(x[j]); a.sort((p, q) => p - q); y[i] = a[a.length >> 1]; }
    return y;
  }

  /* ---------- 声の音程(自己相関・NSDF法) ---------- */
  class Tracker {
    constructor(sr, emit) {
      this.dec = Math.max(1, Math.round(sr / 16000)); this.sr = sr / this.dec; this.src = sr; this.emit = emit;
      this.W = Math.round(this.sr * .042); this.max = Math.ceil(this.sr / 68); this.min = Math.floor(this.sr / 1250);
      this.len = this.W + this.max; this.buf = new Float32Array(this.len * 4); this.reset();
      const w = 2 * Math.PI * 4200 / sr, al = Math.sin(w) / 1.414, a0 = 1 + al, c = Math.cos(w);
      this.co = [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - al) / a0]; this.nsdf = new Float32Array(this.max + 2);
    }
    reset(t) { this.n = 0; this.t = t; this.next = null; this.ph = 0; this.z = [0, 0]; }
    /* t = data[0] の時刻(秒) */
    push(data, t) {
      if (this.t === undefined || Math.abs(this.t + this.n / this.sr - t) > .03) { this.reset(t); }
      const [b0, b1, b2, a1, a2] = this.co; let [z0, z1] = this.z;
      for (let i = 0; i < data.length; i++) {
        const x = data[i], y = b0 * x + z0; z0 = b1 * x - a1 * y + z1; z1 = b2 * x - a2 * y;
        if (++this.ph >= this.dec) { this.ph = 0; if (this.n < this.buf.length) this.buf[this.n++] = y; }
      }
      this.z = [z0, z1];
      const half = this.len / 2 / this.sr;
      if (this.next === null) this.next = Math.ceil((this.t + half) * FPS);
      let s;
      while ((s = Math.round((this.next / FPS - half - this.t) * this.sr)) + this.len <= this.n) { if (s >= 0) this.frame(s, this.next); this.next++; }
      const cut = clamp(s, 0, this.n);
      if (cut > this.len) { this.buf.copyWithin(0, cut, this.n); this.n -= cut; this.t += cut / this.sr; }
    }
    frame(s, i) {
      const { buf: x, W, max, min, nsdf: q } = this; let e = 0; for (let k = 0; k < W; k++) e += x[s + k] * x[s + k];
      const db = 10 * Math.log10(e / W + 1e-12); if (db < -58) return this.emit(i, NaN, db, 0);
      let ea = e, eb = e, hi = 0;
      for (let l = 1; l <= max; l++) {
        const old = x[s + l - 1], nw = x[s + W + l - 1]; eb += nw * nw - old * old;
        if (l < min - 1) { q[l] = 0; continue; }
        let r = 0; for (let k = 0; k < W; k++) r += x[s + k] * x[s + k + l];
        q[l] = 2 * r / (ea + eb + 1e-9);
      }
      const c = []; let l = min; while (l < max && q[l] > 0 && q[l] > q[l + 1]) l++;
      for (l = Math.max(l, min); l < max; l++) if (q[l] > .4 && q[l] >= q[l - 1] && q[l] > q[l + 1]) { c.push(l); if (q[l] > hi) hi = q[l]; }
      const k = c.find(v => q[v] > hi * .9);
      if (!k || hi < .72) return this.emit(i, NaN, db, hi);
      const a = q[k - 1], b = q[k], d = q[k + 1], den = a - 2 * b + d, lag = k + (den < 0 ? .5 * (a - d) / den : 0);
      this.emit(i, hz2m(this.sr / lag), db, hi);
    }
  }

  /* ---------- 歌った線の後始末と区切り ---------- */
  function clean(p, db) {
    const y = Float32Array.from(p), v = []; for (let i = 0; i < y.length; i++) if (y[i] === y[i]) v.push(db[i]);
    if (!v.length) return { y, segs: [] };
    const gate = Math.max(-55, quant(v, .9) - 32);
    for (let i = 0; i < y.length; i++) if (db[i] < gate) y[i] = NaN;
    // 1〜4コマだけのオクターブ飛びを直す
    for (let i = 1; i < y.length; i++) { const d = y[i] - y[i - 1]; if (Math.abs(d) > 8) for (let k = 1; k <= 5 && i + k < y.length; k++) if (Math.abs(y[i + k] - y[i - 1]) < 2) { for (let j = 0; j < k; j++) y[i + j] = y[i - 1] + (y[i + k] - y[i - 1]) * (j + 1) / (k + 1); break; } }
    for (let i = 1; i < y.length; i++) if (y[i] !== y[i] && y[i - 1] === y[i - 1]) for (let k = 1; k <= 3 && i + k < y.length; k++) if (y[i + k] === y[i + k]) { if (Math.abs(y[i + k] - y[i - 1]) < 1.5) for (let j = 0; j < k; j++) y[i + j] = y[i - 1] + (y[i + k] - y[i - 1]) * (j + 1) / (k + 1); break; }
    const segs = []; let a = -1;
    for (let i = 0; i <= y.length; i++) { const on = i < y.length && y[i] === y[i]; const brk = on && a >= 0 && i > a && Math.abs(y[i] - y[i - 1]) > 5; if (on && a < 0) a = i; else if ((!on || brk) && a >= 0) { if (i - a >= 8) segs.push({ a, b: i }); else for (let j = a; j < i; j++) y[j] = NaN; a = on ? i : -1; } }
    return { y, segs };
  }

  /* 録音の遅れを、原曲の線といちばん重なる位置から求める(コマ数)。判断できなければ null */
  function findLag(user, f0, from, to, lo = -30, hi = 60) {
    let best = -1, bl = 0, n = 0; const sc = [];
    for (let l = lo; l <= hi; l++) {
      let s = 0; n = 0;
      for (let i = from; i < to; i++) { const u = user[i + l], r = f0[i], ru = r === r, uu = u === u; if (ru && uu) { const d = Math.abs(fold(u - r)); s += d < 1 ? 1 - d : 0; n++; } }
      sc.push(s); if (s > best) { best = s; bl = l; }
    }
    const base = median(sc); return best > 150 && best > base * 1.06 ? bl : null;
  }

  /* 歌と音程バーのズレを広い範囲(前後3秒)で測る。似た位置がほかにもあれば、決めつけずに null を返す(コマ数) */
  function measureLag(user, f0, from, to, max = 300) {
    const at = (l, st) => { let s = 0; for (let i = Math.max(from, 0); i < to; i += st) { const u = user[i + l], r = f0[i]; if (u === u && r === r && u !== undefined) { const e = Math.abs(fold(u - r)); if (e < 1) s += 1 - e; } } return s * st; };
    const sc = []; for (let l = -max; l <= max; l += 2) sc.push(at(l, 2)); let b = 0; sc.forEach((v, i) => { if (v > sc[b]) b = i; });
    const rest = Math.max(...sc.filter((_, i) => Math.abs(i - b) > 20)); let bl = b * 2 - max, bv = -1; for (let l = b * 2 - max - 2; l <= b * 2 - max + 2; l++) { const v = at(l, 1); if (v > bv) { bv = v; bl = l; } }
    let both = 0; for (let i = Math.max(from, 0); i < to; i++) { const u = user[i + bl], r = f0[i]; if (u === u && r === r && u !== undefined) both++; }
    return bv > 150 && bv > both * .35 && bv > rest * 1.12 && bv > median(sc) * 1.15 ? bl : null;
  }
  function findOffset(user, f0, from, to, max = 2000) {
    const at = l => { let s = 0; for (let i = from; i < to; i += 3) { const u = user[i], r = f0[i - l]; if (u === u && r === r && u !== undefined && r !== undefined) { const d = Math.abs(fold(u - r)); if (d < 1) s += 1 - d; } } return s; };
    const sc = []; let best = -1, bl = 0; for (let l = -max; l <= max; l += 4) { const v = at(l); sc.push(v); if (v > best) { best = v; bl = l; } }
    const c = bl; for (let l = c - 4; l <= c + 4; l++) { const v = at(l); if (v > best) { best = v; bl = l; } }
    return best > 120 && best > quant(sc, .9) * 1.35 ? bl : null;
  }

  /* ---------- テクニック ---------- */
  function vibratos(y, segs) {
    const out = [];
    for (const g of segs) {
      const n = g.b - g.a; if (n < 28) continue;
      const x = y.subarray(g.a, g.b), c = new Float64Array(n + 1); for (let i = 0; i < n; i++) c[i + 1] = c[i] + x[i];
      const r = new Float32Array(n); for (let i = 0; i < n; i++) { const w = Math.min(10, i, n - 1 - i); r[i] = x[i] - (c[i + w + 1] - c[i - w]) / (2 * w + 1); }
      const ex = [];
      for (let i = 2; i < n - 2; i++) {
        const up = x[i] >= x[i - 1] && x[i] > x[i + 1] && x[i] >= x[i - 2] && r[i] > .06, dn = x[i] <= x[i - 1] && x[i] < x[i + 1] && x[i] <= x[i - 2] && r[i] < -.06;
        if (!up && !dn) continue; const s = up ? 1 : -1, l = ex[ex.length - 1];
        if (l && l.s === s) { if (s * x[i] > s * l.v) { l.i = i; l.v = x[i]; } } else ex.push({ i, v: x[i], s });
      }
      let k = 0;
      while (k < ex.length - 1) {
        let e = k; const ok = j => { const dt = ex[j + 1].i - ex[j].i, dv = Math.abs(ex[j + 1].v - ex[j].v); return dt >= 5 && dt <= 15 && dv >= .28 && dv <= 4; };
        while (e < ex.length - 1 && ok(e)) e++;
        if (e - k >= 4) {
          const ts = [], ds = []; for (let j = k; j < e; j++) { ts.push(ex[j + 1].i - ex[j].i); ds.push(Math.abs(ex[j + 1].v - ex[j].v)); }
          const rt = std(ts) / mean(ts), rd = std(ds) / mean(ds);
          if (rt < .42 && rd < .6) out.push({ k: 'vibrato', a: g.a + ex[k].i, b: g.a + ex[e].i, rate: FPS / 2 / mean(ts), depth: mean(ds) * 50, q: clamp(100 - rt * 130 - rd * 60, 0, 100) });
        }
        k = Math.max(e, k + 1);
      }
    }
    return out;
  }
  /* ビブラート練習用: y の from〜to の揺れを測る(1秒に2〜9回)。
     rate=1秒の回数, depth=±セント, reg=そろい具合(0〜100), on=揺れていた割合, mid=揺れの中心。揺れていなければ rate は 0 */
  function swing(y, from, to) {
    const no = { rate: 0, depth: 0, reg: 0, on: 0, mid: NaN, a: from, b: from }, v = [];
    for (let i = Math.max(1, from); i < to; i++) if (y[i] === y[i]) v.push(y[i]); if (v.length < 25) return no; const m = median(v), x = new Float32Array(to - from).fill(NaN);
    let l = -1; for (let i = from; i < to; i++) { if (y[i] !== y[i] || y[i] === undefined) continue; const k = i - from; x[k] = m + fold(y[i] - m); if (l >= 0 && k - l > 1 && k - l < 9) for (let q = l + 1; q < k; q++) x[q] = x[l] + (x[k] - x[l]) * (q - l) / (k - l); l = k; }
    const s = x.map((c, i) => { const p = x[i - 1], q = x[i + 1]; return c !== c ? NaN : (c * 2 + (p === p && p !== undefined ? p : c) + (q === q && q !== undefined ? q : c)) / 4; });
    /* 山と谷を交互に拾う。0.12半音より小さい動きは声の細かな震えとみなす */
    const runs = []; let ex = [], hi = null, lo = null, dir = 0; const H = .12, end = () => { if (ex.length > 1) runs.push(ex); ex = []; hi = lo = null; dir = 0; };
    s.forEach((c, i) => { if (c !== c || (hi && Math.abs(c - s[i - 1]) > 2)) { end(); if (c !== c) return; } if (!hi) { hi = lo = { i, v: c }; return; } if (c > hi.v) hi = { i, v: c }; if (c < lo.v) lo = { i, v: c };
      if (dir >= 0 && c < hi.v - H) { if (dir) ex.push(hi); dir = -1; lo = { i, v: c }; } else if (dir <= 0 && c > lo.v + H) { if (dir) ex.push(lo); dir = 1; hi = { i, v: c }; } }); end();
    const ts = [], ds = [], ms = []; let a = -1, b = 0, len = 0;
    for (const e of runs) for (let k = 1; k < e.length; k++) { const t = e[k].i - e[k - 1].i, d = Math.abs(e[k].v - e[k - 1].v); if (t < 5 || t > 26 || d > 5) continue; ts.push(t); ds.push(d); ms.push((e[k].v + e[k - 1].v) / 2); len += t; if (a < 0) a = e[k - 1].i; b = e[k].i; }
    if (ts.length < 3) return no; const T = mean(ts), P = mean(ds), rt = std(ts) / T, rd = std(ds) / P, rate = FPS / 2 / T;
    /* 声の高さは約0.06秒の平均で読むので、速い揺れほど浅く出る。その分を戻す */
    const w = Math.PI * rate * .058, back = w / Math.sin(w);
    return { rate, depth: P * 50 * back, reg: clamp(108 - rt * 130 - rd * 70, 0, 100), on: clamp(len / (to - from), 0, 1), mid: median(ms), a: from + a, b: from + b };
  }
  const hit = (list, a, b) => list.some(v => v.a < b && v.b > a);

  function techniques(y, segs, ref) {
    const vib = vibratos(y, segs), out = [...vib], noteAt = new Int32Array(y.length).fill(-1);
    ref.notes.forEach((n, i) => { for (let k = n.a; k < n.b && k < y.length; k++) noteAt[k] = i; });
    for (const g of segs) {
      const len = g.b - g.a, silentBefore = !segs.some(s => s !== g && s.b <= g.a && g.a - s.b < 6), silentAfter = !segs.some(s => s !== g && s.a >= g.b && s.a - g.b < 6);
      // しゃくり(歌い出し)
      const lv = (a, b) => median(y.subarray(clamp(a, g.a, g.b), clamp(b, g.a, g.b)));
      const scoop = (s, floor) => {
        const T = lv(s + 14, s + 40); if (!(T === T)) return;
        let m = s; for (let i = s; i < Math.min(g.b, s + 16); i++) if (y[i] < y[m]) m = i;
        const d = T - y[m]; if (d < .6 || d > 6 || y[m] > floor - .45) return;
        let e = m; while (e < g.b && y[e] < T - .3) e++;
        if (e - m < 4 || e - m > 38) return;
        let bad = 0; for (let i = m + 1; i <= e && i < g.b; i++) if (y[i] < y[i - 1] - .12) bad++;
        if (bad > (e - m) * .25 || Math.abs(y[Math.min(g.b - 1, m + 2)] - y[m]) > d * .8) return;
        if (!out.some(o => o.k === 'scoop' && Math.abs(o.a - m) < 15)) out.push({ k: 'scoop', a: m, b: e, depth: d * 100 });
      };
      if (silentBefore && len >= 25) {
        // お手本そのものが低い音から上がる箇所は、しゃくりではない
        const n0 = noteAt[g.a + 1], n1 = noteAt[Math.min(g.b - 1, g.a + 25)];
        if (!(n0 >= 0 && n1 > n0 && ref.notes[n1].p - ref.notes[n0].p > .5 && ref.notes[n0].b - g.a > 8)) scoop(g.a, 1e9);
      }
      for (const n of ref.notes) if (n.a > g.a + 15 && n.a < g.b - 25 && n.b - n.a >= 20 && !hit(vib, n.a - 5, n.a + 20)) {
        const before = lv(n.a - 20, n.a - 8), after = lv(n.a + 14, n.a + 40); if (before === before && after >= before - .3) scoop(Math.max(g.a, n.a - 6), Math.min(before, after));
      }
      // フォール(語尾)
      if (silentAfter && len >= 30) {
        const T = lv(g.b - 60, g.b - 22), end = Math.min(y[g.b - 1], y[g.b - 2]), d = T - end; let s = g.b - 1; while (s > g.a && y[s] < T - .3) s--;
        const w = g.b - 1 - s, rn = noteAt[g.b - 1], follows = rn >= 0 && ref.notes[rn].b - ref.notes[rn].a > 12 && Math.abs(fold(end - ref.notes[rn].p)) < .5 && Math.abs(fold(T - ref.notes[rn].p)) > .7;
        let bad = 0; for (let i = s + 1; i < g.b; i++) if (y[i] > y[i - 1] + .1) bad++;
        if (d >= .9 && d <= 14 && w >= 5 && w <= 45 && bad <= w * .2 && !follows && !hit(vib, s + 3, g.b)) out.push({ k: 'fall', a: s, b: g.b, depth: d * 100 });
      }
      // こぶし(1回だけ素早く揺れて戻る)
      for (let i = g.a + 14; i < g.b - 14; i++) {
        const base = (lv(i - 14, i - 7) + lv(i + 8, i + 15)) / 2, d = y[i] - base;
        if (Math.abs(d) < .6 || Math.abs(d) > 4 || Math.abs(lv(i - 14, i - 7) - lv(i + 8, i + 15)) > .4) continue;
        if (Math.abs(y[i]) !== Math.abs(y[i]) || hit(vib, i - 12, i + 12)) continue;
        const sg = Math.sign(d); let a = i, b = i; while (a > g.a && sg * (y[a] - base) > .25) a--; while (b < g.b - 1 && sg * (y[b] - base) > .25) b++;
        if (b - a < 4 || b - a > 22) continue;
        let calm = true; for (let j = Math.max(g.a, a - 22); j < Math.min(g.b, b + 23); j++) if ((j < a - 2 || j > b + 2) && noteAt[j] === noteAt[i] && Math.abs(y[j] - base) > .38 && j > g.a + 12 && j < g.b - 8) calm = false;
        if (!calm) continue;
        const n1 = noteAt[Math.max(0, a - 3)], n2 = noteAt[Math.min(y.length - 1, b + 3)], n3 = noteAt[i];
        if (n1 !== n2 || n3 !== n1) continue;
        out.push({ k: 'kobushi', a, b, depth: Math.abs(d) * 100 }); i = b + 10;
      }
      // ロングトーン
      let a = g.a;
      while (a < g.b) {
        let b = a, m = y[a]; const win = [];
        while (b < g.b) { win.push(y[b]); if (win.length > 30) win.shift(); if (win.length > 12) m = mean(win); if (Math.abs(y[b] - m) > (hit(vib, b, b + 1) ? 1.6 : .7)) break; b++; }
        if (b - a >= 90) {
          const v = vib.filter(o => o.a < b && o.b > a), flat = []; for (let i = a + 12; i < b - 6; i++) if (!hit(v, i, i + 1)) flat.push(i);
          const wob = flat.length > 25 ? wobble(y, flat) : null;
          out.push({ k: 'long', a, b, wob, q: wob === null ? (v.length ? mean(v.map(o => o.q)) : 60) : ramp(wob, 40, 8) });
        }
        a = Math.max(b, a + 1);
      }
    }
    return out.sort((p, q) => p.a - q.a);
  }
  /* 意図しない揺れ(セント): 150ミリ秒窓の直線からのずれ */
  function wobble(y, idx) {
    const r = []; for (let k = 0; k + 15 <= idx.length; k += 8) {
      if (idx[k + 14] - idx[k] !== 14) continue; let sx = 0, sy = 0, sxy = 0; for (let j = 0; j < 15; j++) { sy += y[idx[k + j]]; }
      sy /= 15; for (let j = 0; j < 15; j++) { sx += (j - 7) * (j - 7); sxy += (j - 7) * (y[idx[k + j]] - sy); }
      const g = sxy / sx; if (Math.abs(g) > .06) continue; let e = 0; for (let j = 0; j < 15; j++) { const d = y[idx[k + j]] - sy - g * (j - 7); e += d * d; }
      r.push(Math.sqrt(e / 15 + g * g * 18) * 100);
    }
    return r.length ? mean(r) : null;
  }

  /* 音符ひとつの判定。歌い出しのすべり(最大60ミリ秒)は大目に見る */
  function judge(n, y, tol, until = 1e9) {
    const skip = Math.min(6, Math.floor((n.b - n.a) * .2)); let hit = 0, gold = 0, voiced = 0, len = 0; const dev = [];
    for (let i = n.a + skip; i < n.b && i < until; i++) { len++; const u = y[i]; if (u === u) { voiced++; const d = fold(u - n.p); if (Math.abs(d) <= tol) hit++; if (Math.abs(d) <= .2) gold++; dev.push(d); } }
    return { r: len ? hit / len : 0, g: len ? gold / len : 0, v: len ? voiced / len : 0, dev: dev.length ? median(dev) * 100 : null, len };
  }

  /* ---------- 採点 ----------
     raw = {p, db} 曲の時刻で並べた生データ, range=[開始,終了]コマ
     DAM「精密採点Ai」の構成(5項目の素点 + Ai感性ボーナス)に寄せた近似。
     本家の配点は非公開なので、公開されている目安に合うように決めている:
     全国平均が約82点 / 音程正確率70〜85%で75〜85点前後 / 90%以上で95点が狙える /
     ボーナスは平均2点弱、素点が高いほど小さい */
  const WEIGHT = { pitch: 40, steady: 13, expr: 20, rhythm: 14, vl: 13 };
  const ACC = [[0, 0], [30, 25], [50, 45], [70, 64], [80, 76], [85, 82], [90, 90], [95, 96], [100, 100]];
  const curve = (t, x) => { for (let i = 1; i < t.length; i++) if (x <= t[i][0]) { const [a, p] = t[i - 1], [b, q] = t[i]; return p + (q - p) * (x - a) / (b - a); } return t[t.length - 1][1]; };
  function total(parts, ai) {
    let s = 0, w = 0; for (const k in WEIGHT) if (parts[k] !== null) { s += parts[k] * WEIGHT[k]; w += WEIGHT[k]; }
    const base = clamp(100 - .6 * (100 - s / w) - .3 * Math.max(0, 50 - parts.pitch), 0, 100), bonus = Math.min(clamp((ai - 30) / 70, 0, 1) * 6, (100 - base) * .45);
    return { base, bonus, total: base + bonus };
  }
  function score(raw, ref, range, opt = {}) {
    const tol = opt.tol || .5, n = raw.p.length, [from, to] = range;
    const c0 = clean(raw.p, raw.db), auto = findLag(c0.y, ref.f0, from, to), lag = auto === null || opt.fixed ? opt.lag || 0 : auto;
    const shift = (a, fill) => { const o = new Float32Array(n).fill(fill); for (let i = from; i < to; i++) if (i + lag >= 0 && i + lag < n) o[i] = a[i + lag]; return o; };
    const { y, segs } = clean(shift(raw.p, NaN), shift(raw.db, -120)), db = shift(raw.db, -120);
    let voiced = 0; for (const p of y) if (p === p) voiced++;
    const js = ref.notes.map(o => o.a >= from && o.b <= to + 5 ? judge(o, y, tol) : null);
    const phr = []; let hits = 0, tot = 0, golds = 0, skipped = 0; const devs = [], jumps = [], highs = [], usedP = [];
    for (let i = 0; i < js.length;) {
      if (!js[i] || js[i].v >= .15) { i++; continue; }
      let j = i; while (j < js.length && js[j] && js[j].v < .15) j++;
      if (ref.notes[j - 1].b - ref.notes[i].a >= 200) { skipped += (ref.notes[j - 1].b - ref.notes[i].a) / FPS; js.fill(null, i, j); }
      i = j;
    }
    for (const f of ref.phrases) {
      let h = 0, o = 0, l = 0; for (let i = f.i; i < f.j; i++) if (js[i]) { h += Math.min(1, js[i].r / .85) * js[i].len; o += js[i].g * js[i].len; l += js[i].len; }
      if (!l) continue;
      const d = []; for (let i = f.i; i < f.j; i++) if (js[i]) { usedP.push(i); if (js[i].dev !== null && Math.abs(js[i].dev) < 150) { d.push(js[i].dev); devs.push(js[i].dev); } }
      hits += h; tot += l; golds += o; phr.push({ a: f.a, b: f.b, r: h / l * 100, g: o / l * 100, len: l, dev: d.length ? median(d) : null });
    }
    if (tot < 200 || voiced < 200) return { ok: false, voiced: voiced / FPS };
    const top = quant(usedP.map(i => ref.notes[i].p), .8);
    for (const i of usedP) { const o = ref.notes[i], pv = ref.notes[i - 1]; if (o.p >= top) highs.push(js[i].r); if (pv && o.a - pv.b < 20 && Math.abs(o.p - pv.p) >= 4.5) jumps.push(js[i].r); }
    const tech = techniques(y, segs, ref), vib = tech.filter(t => t.k === 'vibrato'), long = tech.filter(t => t.k === 'long');
    const flat = []; for (const g of segs) for (let i = g.a + 8; i < g.b - 5; i++) if (!hit(vib, i, i + 1)) flat.push(i);
    const wob = wobble(y, flat);
    // リズム: 歌い出しのずれの「ばらつき」
    const on = []; for (const i of usedP) { const o = ref.notes[i], pv = ref.notes[i - 1]; if (pv && o.a - pv.b < 12) continue; let b = null; for (const g of segs) { const d = g.a - o.a; if (Math.abs(d) < 40 && (b === null || Math.abs(d) < Math.abs(b))) b = d; } if (b !== null) on.push(b * 10); }
    const om = median(on), beat = on.length >= 3 ? mean(on.map(x => Math.abs(x - om))) : null;
    const vd = []; for (let i = 0; i < n; i++) if (y[i] === y[i]) vd.push(db[i]); const dyn = quant(vd, .95) - quant(vd, .15);
    const count = k => tech.filter(t => t.k === k).length, min = voiced / FPS / 60;
    // 表現力: 抑揚が中心。しゃくり・こぶし・フォールは、歌った時間あたりの回数で満点を決める
    const expr = { dyn: ramp(dyn, 3, 16), scoop: clamp(count('scoop') / min / 14, 0, 1) * 100, kobushi: clamp(count('kobushi') / min / 4, 0, 1) * 100, fall: clamp(count('fall') / min / .8, 0, 1) * 100 };
    const vsec = vib.reduce((s, v) => s + (v.b - v.a) / FPS, 0), vq = vib.length ? mean(vib.map(v => .5 * v.q + .25 * ramp(v.rate, 3.3, 5) + .25 * ramp(v.depth, 12, 35))) : 0, lq = long.length ? mean(long.map(l => l.q)) : null;
    const vibPt = vq * clamp(vsec / min / 5, .3, 1);
    const parts = {
      pitch: curve(ACC, hits / tot * 100), steady: wob === null ? null : ramp(wob, 45, 8),
      expr: .65 * expr.dyn + .17 * expr.scoop + .13 * expr.kobushi + .05 * expr.fall,
      rhythm: beat === null ? null : ramp(beat, 260, 30), vl: lq === null && !vib.length ? null : lq === null ? vibPt : .7 * lq + .3 * vibPt };
    // Ai感性(近似): フレーズごとに、音程・とくに正確な音・技・強弱から0〜100
    for (const f of phr) {
      const e = []; for (let i = f.a; i < f.b && i < n; i++) if (y[i] === y[i]) e.push(db[i]);
      const orn = tech.filter(t => t.k !== 'long' && t.a >= f.a - 20 && t.a < f.b).length;
      f.ai = 100 * (.5 * (f.r / 100) ** 1.5 + .2 * f.g / 100 + .15 * clamp(orn / (f.len / FPS) / .35, 0, 1) + .15 * (e.length > 20 ? ramp(std(e), 1, 5) / 100 : 0));
    }
    const ai = phr.reduce((s, f) => s + f.ai * f.len, 0) / tot;
    const vp = Array.from(y).filter(p => p === p);
    return { ok: true, ...total(parts, ai), ai, expr, gold: golds / tot * 100, vibSkill: vib.length ? Math.round(clamp(vibPt / 10, 1, 10)) : 0, vibSec: vsec, longSkill: lq === null ? 0 : Math.round(clamp(lq / 10, 1, 10)), parts, hit: hits / tot * 100, dev: median(devs), wob, beat, dyn, lag: lag * 10, lagFound: auto !== null, lagSeen: auto === null ? null : auto * 10, skipped, sung: tot / FPS,
      high: highs.length > 1 ? mean(highs) * 100 : null, highNote: top, jump: jumps.length > 1 ? mean(jumps) * 100 : null, lo: quant(vp, .02), hi: quant(vp, .98), tech, phrases: phr, notes: js.map(j => j ? j.r : null), y };
  }

  /* ---------- キー変更(速さは変えずに高さだけ変える: WSOLA + 補間) ---------- */
  function pitchShift(chs, sr, semi, progress) {
    const r = 2 ** (semi / 12), n = chs[0].length, H = Math.round(sr * .03), W = 2 * H, S = Math.round(sr * .012), outN = Math.ceil(n * r) + W;
    const st = chs.map(() => new Float32Array(outN)), win = new Float32Array(W); for (let i = 0; i < W; i++) win[i] = .5 - .5 * Math.cos(2 * Math.PI * (i + .5) / W);
    const mix = Float32Array.from(chs[0]); if (chs[1]) for (let i = 0; i < n; i++) mix[i] += chs[1][i]; const mono = i => i >= 0 && i < n ? mix[i] : 0;
    let prev = -H; const tgt = new Float32Array(Math.ceil(H / 12));
    for (let f = 0, o = 0; o < outN - W; f++, o += H) {
      const ideal = Math.round(o / r); let pos = ideal;
      if (f) {
        for (let k = 0; k < tgt.length; k++) tgt[k] = mono(prev + H + k * 12); let best = -Infinity;
        const at = p => { let c = 0, e = 1e-6; for (let k = 0; k < tgt.length; k++) { const v = mono(p + k * 12); c += v * tgt[k]; e += v * v; } return c / Math.sqrt(e); };
        for (let d = -S; d <= S; d += 8) { const c = at(ideal + d); if (c > best) { best = c; pos = ideal + d; } }
        const p0 = pos; for (let d = -6; d <= 6; d += 2) { const c = at(p0 + d); if (c > best) { best = c; pos = p0 + d; } }
      }
      for (let c = 0; c < chs.length; c++) { const x = chs[c], y = st[c]; for (let i = 0; i < W; i++) { const j = pos + i; if (j >= 0 && j < n) y[o + i] += x[j] * win[i]; } }
      prev = pos; if (progress && f % 200 === 0) progress(o / outN * .9);
    }
    return st.map(y => { const z = new Float32Array(n); for (let i = 0; i < n; i++) { const p = i * r, k = p | 0, a = p - k; z[i] = (y[k] || 0) * (1 - a) + (y[k + 1] || 0) * a; } return z; });
  }

  /* ---------- 内蔵の練習曲(オリジナル) ---------- */
  const TUNE = [[64, 1], [67, 1], [69, 1], [67, 1], [62, 1.5], [64, .5], [67, 1.75], [0, .25], [69, 1], [72, 1], [71, .5], [69, .5], [64, 1], [65, 1], [69, 1], [67, 1.75], [0, .25],
    [64, .5], [67, .5], [72, 1.5], [71, .5], [69, 1], [67, 1], [71, 1], [74, 1.75], [0, .25], [72, 1], [69, 1], [65, 1], [67, 1], [64, 3]];
  const CHORD = [[48, 64, 67], [43, 62, 67], [45, 60, 64], [41, 60, 65], [48, 64, 67], [43, 62, 71], [41, 60, 69], [48, 60, 64]];
  function demo(sr) {
    const beat = .62, intro = 4 * beat, len = intro + 32 * beat + 1.2, N = Math.ceil(len * sr), L = new Float32Array(N), R = new Float32Array(N), notes = []; let t = intro;
    for (const [p, d] of TUNE) { if (p) notes.push({ a: Math.round(t * FPS), b: Math.round((t + d * beat - .04) * FPS), p }); t += d * beat; }
    const tone = (p, t0, d, amp, pan, h, dec) => { const f = m2hz(p), a = Math.round(t0 * sr), n = Math.round(d * sr); for (let i = 0; i < n && a + i < N; i++) { const s = i / sr, e = Math.min(1, s / .012, (d - s) / .05) * Math.exp(-s * dec); let v = 0; for (let k = 0; k < h.length; k++) v += h[k] * Math.sin(2 * Math.PI * f * (k + 1) * s); v *= e * amp; L[a + i] += v * (1 - pan); R[a + i] += v * (1 + pan); } };
    for (let m = -1; m < 8; m++) { const c = CHORD[m < 0 ? 0 : m], t0 = intro + m * 4 * beat;
      for (let b = 0; b < 4; b++) { tone(c[0], t0 + b * beat, beat * .9, .1, 0, [1, .4, .15], 2); for (let e = 0; e < 2; e++) c.slice(1).forEach((p, k) => tone(p, t0 + (b + e / 2) * beat, beat * .5, .05, k ? .7 : -.7, [1, .5, .2, .1], 5)); } }
    let ph = 0; const F = [[700, 1], [1150, .6], [2700, .25]], amps = new Float32Array(16);
    for (const o of notes) { const t0 = o.a / FPS, d = (o.b - o.a) / FPS, n = Math.round(d * sr); for (let i = 0; i < n; i++) { const s = i / sr, vib = d > .9 && s > .4 ? .25 * Math.min(1, (s - .4) * 3) * Math.sin(2 * Math.PI * 5.6 * s) : 0, f = m2hz(o.p + vib); ph += f / sr; if (i % 64 === 0) for (let k = 0; k < 16; k++) { let g = 0; for (const [c, a] of F) g += a * Math.exp(-(((f * (k + 1) - c) / 260) ** 2)); amps[k] = f * (k + 1) < sr * .45 ? (g + .12) / (k + 1) ** .5 : 0; } let v = 0; for (let k = 0; k < 16; k++) v += amps[k] * Math.sin(2 * Math.PI * ph * (k + 1)); v *= .075 * Math.min(1, s / .03, (d - s) / .05); const j = Math.round(t0 * sr) + i; if (j < N) { L[j] += v; R[j] += v; } } }
    const f0 = new Float32Array(Math.ceil(len * FPS)).fill(NaN); for (const o of notes) for (let i = o.a; i < o.b; i++) f0[i] = o.p;
    return { L, R, ref: { f0, notes, phrases: phrasesOf(notes), tune: 0, mono: false } };
  }

  G.DSP = { FPS, hz2m, m2hz, fold, clamp, mean, median, quant, extract, segment, phrasesOf, Tracker, clean, findLag, measureLag, findOffset, techniques, swing, judge, score, total, WEIGHT, pitchShift, demo };
})(typeof self !== 'undefined' ? self : globalThis);
