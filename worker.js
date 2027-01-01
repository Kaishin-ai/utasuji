importScripts('dsp.js?v=11');
onmessage = e => {
  const { id, op, a } = e.data, progress = p => postMessage({ id, p });
  try {
    if (op === 'extract') { const r = DSP.extract(a.L, a.R, a.sr, a.opt, progress); postMessage({ id, r }, [...new Set([r.f0, ...(r.alts || [])])].map(x => x.buffer)); }
    if (op === 'shift') { const r = DSP.pitchShift(a.chs, a.sr, a.semi, progress); postMessage({ id, r }, r.map(x => x.buffer)); }
  } catch (err) { postMessage({ id, err: String(err && err.message || err) }); }
};
