import fs from 'fs'; import vm from 'vm';
vm.runInThisContext(fs.readFileSync(new URL('../dsp.js', import.meta.url), 'utf8'));
const D = globalThis.DSP, SR = 16000; let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
let fail = 0; const check = (name, ok, info) => { if (!ok) fail++; console.log((ok ? 'ok   ' : 'FAIL ') + name + '  ' + (info ?? '')); };

/* contour(100fps, MIDI) → 声のような音 */
export function voice(f0, sr, amp = .12, gain = null) {
  const n = Math.round(f0.length / 100 * sr), x = new Float32Array(n); let ph = 0, e = 0; const F = [[600, 1], [1100, .6], [2800, .3]], am = new Float32Array(20);
  for (let i = 0; i < n; i++) { const q = i / sr * 100, k = Math.min(f0.length - 1, q | 0), a = f0[k], b = f0[Math.min(f0.length - 1, k + 1)], on = a === a; e += ((on ? 1 : 0) - e) * (40 / sr) * 5; if (!on) { x[i] = 0.0006 * (rnd() - .5); continue; }
    const f = D.m2hz(b === b ? a + (b - a) * (q - k) : a); ph += f / sr; if (i % 64 === 0) for (let h = 0; h < 20; h++) { let g = 0; for (const [c, w] of F) g += w * Math.exp(-(((f * (h + 1) - c) / 250) ** 2)); am[h] = f * (h + 1) < sr * .45 ? (g + .1) / Math.sqrt(h + 1) : 0; }
    let v = 0; for (let h = 0; h < 20; h++) v += am[h] * Math.sin(2 * Math.PI * ph * (h + 1)); x[i] = v * amp * e * (gain ? 10 ** (gain[k] / 20) : 1) + .001 * (rnd() - .5); }
  return x; }

/* 1. 伴奏つきの曲から歌メロを抽出 */
function song(kind) {
  const base = kind === 'male' ? 57 : 66, scale = [0, 2, 4, 5, 7, 9, 11, 12], f0 = new Float32Array(4000).fill(NaN); let t = 400, i = 3;
  while (t < 3800) { for (let k = 0; k < 7 && t < 3800; k++) { i = D.clamp(i + Math.round((rnd() - .5) * 5), 0, 7); const d = 20 + Math.round(rnd() * 50), p = base - 5 + scale[i]; for (let j = 0; j < d - 2; j++) f0[t + j] = p + (j < 6 ? -(6 - j) * .12 : 0) + (d > 45 && j > 20 ? .35 * Math.sin(2 * Math.PI * 5.5 * j / 100) : 0); t += d; } t += 60 + Math.round(rnd() * 60); }
  const v = voice(f0, SR, .1), L = Float32Array.from(v), R = Float32Array.from(v);
  const add = (p, t0, d, a, pan, h) => { const f = D.m2hz(p), s = Math.round(t0 * SR); for (let i = 0; i < d * SR && s + i < L.length; i++) { const e = Math.min(1, i / 80) * Math.exp(-i / SR * 2); let y = 0; h.forEach((w, k) => y += w * Math.sin(2 * Math.PI * f * (k + 1) * i / SR)); y *= e * a; L[s + i] += y * (1 - pan); R[s + i] += y * (1 + pan); } };
  const ch = [[0, 4, 7], [7, 11, 14], [9, 12, 16], [5, 9, 12]];
  for (let b = 0; b < 80; b++) { const c = ch[(b >> 2) % 4], T = b * .5; add(36 + c[0], T, .5, .16, 0, [1, .6, .3, .2]); c.forEach((p, k) => { add(52 + p, T, .5, .05, [-.8, .1, .8][k], [1, .6, .4, .3, .2]); add(64 + p, T + .25, .3, .035, [.6, -.6, .3][k], [1, .3, .2]); });
    for (let i = 0; i < 1500; i++) { const s = Math.round(T * SR) + i; if (s < L.length) { const y = (b & 1 ? .25 * (rnd() - .5) : .4 * Math.sin(2 * Math.PI * 60 * i / SR)) * Math.exp(-i / 350); L[s] += y; R[s] += y; } } }
  return { L, R, f0 }; }
const part = process.argv[2] || 'all';
if (part !== 'score') for (const kind of ['male', 'female']) for (const voiceOpt of [kind, 'auto']) {
  const s = song(kind), t0 = performance.now(), r = D.extract(s.L, s.R, SR, { voice: voiceOpt, sens: +process.argv[3] || 0 }), ms = performance.now() - t0;
  let v = 0, ok = 0, oct = 0, fa = 0, uv = 0; for (let i = 0; i < 4000; i++) { const a = s.f0[i], b = r.f0[i]; if (a === a) { v++; if (Math.abs(D.fold(a - b)) < .5) ok++; if (Math.abs(a - b) < .5) oct++; } else { uv++; if (b === b) fa++; } }
  check(`抽出 ${kind}/${voiceOpt}`, ok / v > .8, `一致 ${(ok / v * 100).toFixed(1)}% (オクターブも一致 ${(oct / v * 100).toFixed(1)}%) 歌なし区間の誤検出 ${(fa / uv * 100).toFixed(1)}% 音符${r.notes.length} 40秒→${ms.toFixed(0)}ms`);
}
/* 1b. スマホのスピーカーで流し、マイクで聴き取った音から(モノラル・低音なし・部屋の響き・雑音) */
function room(L, R) {
  const n = L.length, x = new Float32Array(n), y = new Float32Array(n); let a = 0, b = 0, p = 0, q = 0; const c = Math.exp(-2 * Math.PI * 350 / SR);
  for (let i = 0; i < n; i++) { const m = (L[i] + R[i]) / 2; a = c * (a + m - p); p = m; b = c * (b + a - q); q = a; x[i] = b; }
  const taps = Array.from({ length: 60 }, (_, k) => [Math.round(SR * (.004 + rnd() * .25)), 0]); taps.forEach(t => t[1] = (rnd() - .5) * .5 * Math.exp(-t[0] / SR / .07));
  let e = 0; for (const v of x) e += v * v; e = Math.sqrt(e / n);
  for (let i = 0; i < n; i++) { let v = x[i]; for (const [d, g] of taps) if (i >= d) v += g * x[i - d]; y[i] = (v + e * .1 * (rnd() - .5) * 3.4) * .1; } return y; }
if (part !== 'score') for (const kind of ['male', 'female']) for (const rate of [1, 1.5, 2]) {
  const s = song(kind); let m = room(s.L, s.R);
  if (rate > 1) { const z = D.pitchShift([s.L, s.R], SR, -12 * Math.log2(rate)).map(c => Float32Array.from({ length: Math.floor(c.length / rate) }, (_, i) => { const p = i * rate, k = p | 0; return c[k] + ((c[k + 1] || 0) - c[k]) * (p - k); })); m = room(...z); }
  const r = D.extract(m, m, SR, { voice: kind }); let v = 0, ok = 0; for (let i = 0; i < 4000; i++) if (s.f0[i] === s.f0[i]) { v++; let h = false; for (const o of [-3, 0, 3]) if (Math.abs(D.fold(s.f0[i] - r.f0[Math.round((i + o) / rate)])) < .5) h = true; if (h) ok++; }
  check(`聴き取り ${kind} ${rate}倍速`, ok / v > (rate > 1.5 ? 0 : .75), `一致 ${(ok / v * 100).toFixed(1)}%`);
}
{ const d = D.demo(SR), r = D.extract(d.L, d.R, SR, { voice: 'auto' }); let v = 0, ok = 0; d.ref.f0.forEach((a, i) => { if (a === a) { v++; if (Math.abs(D.fold(a - r.f0[i])) < .5) ok++; } }); check('抽出 内蔵曲', ok / v > .85, (ok / v * 100).toFixed(1) + '%'); }

if (part === 'extract') process.exit(fail ? 1 : 0);
/* 2. 声の音程検出の精度 */
function track(x, sr, n) { const p = new Float32Array(n).fill(NaN), db = new Float32Array(n).fill(-120), T = new D.Tracker(sr, (i, m, d) => { if (i >= 0 && i < n) { p[i] = m; db[i] = d; } }); for (let i = 0; i + 1024 <= x.length; i += 1024) T.push(x.subarray(i, i + 1024), i / sr); return { p, db }; }
for (const sr of [48000, 44100]) { const f = new Float32Array(1500); for (let i = 0; i < 1500; i++) f[i] = 43 + i / 1500 * 36; const r = track(voice(f, sr), sr, 1500); const e = []; let miss = 0; for (let i = 20; i < 1470; i++) r.p[i] === r.p[i] ? e.push(Math.abs(r.p[i] - f[i]) * 100) : miss++; check(`検出 ${sr}Hz G2〜G5`, D.median(e) < 6 && D.quant(e, .99) < 30 && miss < 20, `誤差中央値 ${D.median(e).toFixed(1)}セント 99% ${D.quant(e, .99).toFixed(1)} 欠落${miss}`); }

/* 3. 採点とテクニック */
const { ref } = D.demo(SR), n = ref.f0.length;
function sing({ off = 0, scoop = [], fall = [], vib = [], kob = [], lag = 0, rnds = 0, jit = 0, dyn = 0, oct = 0, late = 0 }) {
  const f = new Float32Array(n + 60).fill(NaN), g = new Float32Array(n + 60); let j = 0;
  ref.notes.forEach((o, k) => { const L = o.b - o.a, sh = Math.round((rnd() - .5) * 2 * late); for (let i = 0; i < L; i++) { let p = o.p + off + oct + (rnds ? (k * 7 % 11 - 5) * rnds : 0); j += (rnd() - .5) * jit; j *= .9; p += j; if (scoop.includes(k) && i < 15) p -= 2 * (1 - i / 15); if (fall.includes(k) && i > L - 16) p -= 4 * (i - L + 16) / 16; if (vib.includes(k) && i > 25) p += .5 * Math.sin(2 * Math.PI * 5.8 * (i - 25) / 100); if (kob.includes(k) && i > 25 && i < 39) p += 1.4 * Math.sin(Math.PI * (i - 25) / 14); const q = o.a + i + lag + sh; if (q >= 0 && q < f.length) { f[q] = p; g[q] = dyn * Math.sin(k); } } });
  const r = track(voice(f, 48000, .12, g), 48000, n); return D.score(r, ref, [0, n], { lag: 0 }); }
const cnt = r => { const c = {}; r.tech.forEach(t => c[t.k] = (c[t.k] || 0) + 1); return JSON.stringify(c); }, show = r => `${r.total.toFixed(1)}点(素点${r.base.toFixed(1)}+${r.bonus.toFixed(1)} Ai${r.ai.toFixed(0)}) 一致${r.hit.toFixed(0)}% 遅れ${r.lag}ms ` + Object.entries(r.parts).map(([k, v]) => k + (v === null ? '-' : Math.round(v))).join(' ') + ' ' + cnt(r);
const num = (r, k) => r.tech.filter(t => t.k === k).length;
let r = sing({ lag: 12, dyn: 5 }); check('正確・飾りなし', r.hit > 93 && Math.abs(r.lag - 120) <= 20 && !num(r, 'scoop') && !num(r, 'fall') && !num(r, 'kobushi') && !num(r, 'vibrato'), show(r)); const plain = r;
r = sing({ lag: 12, dyn: 5, oct: -12 }); check('1オクターブ下でも同じ', r.hit > 90, show(r));
r = sing({ off: .8 }); check('ずっと高くずれる', r.hit < 10 && r.dev > 60, show(r) + ' ずれ' + r.dev.toFixed(0));
r = sing({ rnds: .3, late: 14, jit: .5 }); check('不正確・不安定', r.total < plain.total - 18, show(r));
const firsts = ref.phrases.map(p => p.i), lasts = ref.phrases.map(p => p.j - 1); console.log('phrases', firsts, lasts);
r = sing({ lag: 8, dyn: 5, scoop: [0, 7, 15] }); check('しゃくり3回', num(r, 'scoop') === 3 && !num(r, 'kobushi') && !num(r, 'fall'), show(r));
r = sing({ lag: 8, dyn: 5, fall: [6, 14, 22] }); check('フォール3回', num(r, 'fall') === 3 && !num(r, 'scoop'), show(r));
r = sing({ lag: 8, dyn: 5, vib: [6, 14, 22, 27] }); check('ビブラート4回', num(r, 'vibrato') === 4 && !num(r, 'kobushi'), show(r) + r.tech.filter(t => t.k === 'vibrato').map(t => ` ${t.rate.toFixed(1)}Hz±${t.depth.toFixed(0)}`));
r = sing({ lag: 8, dyn: 5, kob: [1, 7, 17] }); check('こぶし3回', num(r, 'kobushi') === 3 && !num(r, 'vibrato'), show(r));
r = D.score({ p: new Float32Array(n).fill(NaN), db: new Float32Array(n).fill(-90) }, ref, [0, n]); check('無音は採点しない', !r.ok);

r = sing({ lag: 8, dyn: 5, vib: [3, 13] }); check('短すぎる揺れをこぶしにしない', !num(r, 'kobushi') && !num(r, 'scoop'), show(r));
/* 3b. DAMの公開されている目安との比較 */
{ const T = (a, ai) => D.total(Object.fromEntries(['pitch', 'steady', 'expr', 'rhythm', 'vl'].map((k, i) => [k, a[i]])), ai);
  let q = T([82, 74.1, 75.1, 96.1, 86.3], 68); check('90点超えの人の平均項目 → 90点台前半', q.total >= 90 && q.total < 95, q.total.toFixed(1));
  q = T([68, 55, 58, 85, 62], 51); check('平均的な歌 → 80〜84点', q.total >= 80 && q.total <= 84 && q.bonus > 1.2 && q.bonus < 2.6, `${q.total.toFixed(1)} ボーナス${q.bonus.toFixed(1)}`);
  q = T([91, 90, 88, 97, 90], 82); check('正確率91%と高い表現力 → 95点以上', q.total >= 95 && q.total < 99.5, q.total.toFixed(1));
  q = T([100, 100, 100, 100, 100], 100); check('全項目満点 → 100点', q.total === 100 && q.bonus === 0);
  q = T([15, 40, 40, 60, 40], 15); check('大きく外した歌 → 60点未満', q.total < 60, q.total.toFixed(1)); }
{ const u = new Float32Array(n + 1200).fill(NaN); ref.f0.forEach((p, i) => { if (p === p) u[i + 730] = p - 12 + (rnd() - .5) * .4; }); const l = D.findOffset(u, ref.f0, 0, u.length); check('動画の頭のずれ(7.3秒)', l !== null && Math.abs(l - 730) <= 3, l); }
/* 3c. ビブラート練習の測定 */
for (const [r, d] of [[3, 80], [5, 50], [6, 30]]) { const f = new Float32Array(450).fill(NaN); for (let i = 30; i < 430; i++) f[i] = 57 + d / 100 * Math.sin(2 * Math.PI * r * i / 100); const w = D.swing(track(voice(f, 48000), 48000, 450).p, 60, 420); check(`練習の測定 1秒に${r}回・±${d}`, Math.abs(w.rate - r) < .15 && Math.abs(w.depth / d - 1) < .15 && w.reg > 85, `${w.rate.toFixed(2)}回 ±${w.depth.toFixed(0)} そろい${w.reg.toFixed(0)}`); }
{ const f = new Float32Array(450).fill(57), w = D.swing(track(voice(f, 48000), 48000, 450).p, 60, 420); check('まっすぐな声は揺れとしない', w.rate === 0); }
/* 4. キー変更 */
for (const k of [-4, 3]) { const f = new Float32Array(300).fill(60), x = voice(f, 48000), t0 = performance.now(), y = D.pitchShift([x, x], 48000, k)[0], q = track(y, 48000, 300).p.slice(40, 260); check(`キー${k}`, y.length === x.length && Math.abs(D.median(q) - 60 - k) < .08, `${(D.median(q) - 60).toFixed(2)}半音 3秒→${(performance.now() - t0).toFixed(0)}ms`); }
console.log(fail ? `\n${fail}件失敗` : '\nすべて成功'); process.exit(fail ? 1 : 0);
