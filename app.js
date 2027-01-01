{
const $ = id => document.getElementById(id), D = window.DSP, FPS = D.FPS;
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = m => { const r = Math.round(m); return NAMES[(r % 12 + 12) % 12] + (Math.floor(r / 12) - 1); };
const mmss = f => { const s = Math.max(0, Math.round(f / FPS)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const LABEL = { pitch: '音程', steady: '安定性', expr: '表現力', rhythm: 'リズム', vl: 'ビブラート＆ロングトーン' };
const TECH = {
  vibrato: ['ビブラート', '伸ばす音を規則的に揺らす'], scoop: ['しゃくり', '低い音からすべり上げて入る'], fall: ['フォール', '語尾をすべり落とす'],
  kobushi: ['こぶし', '伸ばす途中で一度だけ回す'], long: ['ロングトーン', '0.9秒以上まっすぐ伸ばす'] };

/* ---------- 保存 ---------- */
const KEY = 'utasuji', load = (k, d) => { try { return JSON.parse(localStorage.getItem(KEY + k)) ?? d; } catch { return d; } }, save = (k, v) => { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch { } };
const set = Object.assign({ gvo: 60, vol: 90, tol: '0.5', lag: 120, spk: false, last: 'demo', demoK: 0 }, load('-set', {}));
if (!set.lags) set.lags = set.lag !== 120 ? { mic: set.lag, tab: set.lag, file: set.lag } : {};
const keep = () => save('-set', set), boot = set.last;
let dbp; const idb = () => dbp ||= new Promise((ok, ng) => { const r = indexedDB.open(KEY, 1); r.onupgradeneeded = () => r.result.createObjectStore('songs', { keyPath: 'id' }); r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
const tx = async (mode, f) => { const d = await idb(); return new Promise((ok, ng) => { const t = d.transaction('songs', mode), q = f(t.objectStore('songs')); t.oncomplete = () => ok(q.result); t.onerror = t.onabort = () => ng(t.error); }); };
const mem = new Map();                         // 保存できない環境では、開いている間だけ覚えておく
const putSong = async s => { mem.set(s.id, s); const { buf, play, ...rec } = s; try { await tx('readwrite', o => o.put(rec)); return true; } catch { return false; } };
const getSong = async id => mem.get(id) || await tx('readonly', o => o.get(id)).catch(() => null);
const allSongs = async () => { const m = new Map(); try { for (const s of await tx('readonly', o => o.getAll())) m.set(s.id, s); } catch { } for (const [k, s] of mem) if (k !== 'demo' && !m.has(k)) m.set(k, s); return [...m.values()].sort((a, b) => b.added - a.added); };
const delSong = async id => { mem.delete(id); try { await tx('readwrite', o => o.delete(id)); } catch { } };

/* きろく: この端末 + (使えるときは)自分だけが読める保存先 */
let plays = load('-log', []), remote = null;
(async () => { try {
  const db = await window.claude?.use?.('db'), user = await window.claude?.use?.('user'), id = await user?.id?.(); if (!db || !id) return;
  remote = db.collection('data/users/' + id); const snap = await remote.get(), have = new Set(plays.map(p => p.id)), there = new Set();
  const gone = new Set(load('-gone', []));
  snap.docs.forEach(d => { const v = d.data(); if (v.kind !== 'play') return; there.add(v.id); if (!have.has(v.id) && !gone.has(v.id)) plays.push({ ...v }); });
  plays.sort((a, b) => b.at - a.at); save('-log', plays); for (const p of plays) if (!there.has(p.id)) await remote.doc(p.id).set({ ...p, kind: 'play' }); if (!$('log').hidden) drawLog();
} catch { } })();

/* ---------- 重い計算は Worker で ---------- */
let wk = null, wid = 0; const jobs = new Map();
function work(op, a, onp) {
  const local = async () => { await new Promise(r => setTimeout(r, 30)); return op === 'extract' ? D.extract(a.L, a.R, a.sr, a.opt) : D.pitchShift(a.chs, a.sr, a.semi); };
  if (wk === false) return local();
  return new Promise((ok, ng) => {
    try {
      if (!wk) { wk = new Worker('worker.js?v=11'); wk.onmessage = e => { const j = jobs.get(e.data.id); if (!j) return; if ('p' in e.data) return j.onp?.(e.data.p); jobs.delete(e.data.id); e.data.err ? j.ng(new Error(e.data.err)) : j.ok(e.data.r); }; wk.onerror = () => { wk = false; for (const j of jobs.values()) j.local().then(j.ok, j.ng); jobs.clear(); }; }
      const id = ++wid; jobs.set(id, { ok, ng, onp, local }); wk.postMessage({ id, op, a });
    } catch { wk = false; local().then(ok, ng); }
  });
}
let vb = null;                                 // ビブラート練習中の状態
const say = t => { const m = $(vb ? 'vbMsg' : 'msg'); m.hidden = !t; m.textContent = t || ''; };
const busy = (t, p) => { $('work').hidden = !t; if (t) { $('workT').textContent = t; if (p == null) $('workP').removeAttribute('value'); else $('workP').value = p; } };

/* ---------- 曲 ---------- */
let song = null, ref = null, pos = 0, result = null, loading = 0;
const decode = ab => new Promise((ok, ng) => { const p = new OfflineAudioContext(2, 44100, 44100).decodeAudioData(ab, ok, ng); p?.catch?.(ng); });
async function down16(buf) { const o = new OfflineAudioContext(2, Math.ceil(buf.duration * 16000), 16000), s = o.createBufferSource(); s.buffer = buf; s.connect(o.destination); s.start(); const r = await o.startRendering(); return [r.getChannelData(0).slice(), r.getChannelData(1).slice()]; }
async function melody(buf, opt, label) { busy('音を整えています'); const [L, R] = await down16(buf); busy(label, 0); return work('extract', { L, R, sr: 16000, opt: { ...opt, alts: true } }, p => busy(label, p)); }

async function addFile(file) {
  halt();
  try {
    busy('ファイルを読み込んでいます'); const data = await file.arrayBuffer(); let buf;
    try { buf = await decode(data.slice(0)); } catch { throw new Error('このファイルは再生できません。Apple MusicやSpotifyなど、配信サービスのダウンロード曲は保護されていて読み込めません。購入した曲やCDから取り込んだファイルを選んでください。'); }
    const voice = document.querySelector('[name=voice]:checked').value, r = await melody(buf, { voice }, '歌のメロディーを探しています');
    if (!r.notes.length) throw new Error('歌のメロディーが見つかりませんでした。別の音源で試してください。');
    const s = { id: 's' + Date.now(), name: file.name.replace(/\.[^.]+$/, ''), data, voice, ref: r, ly: [], k: 0, dur: buf.duration, added: Date.now(), buf };
    const ok = await putSong(s); await use(s); show('sing');
    say(r.mono ? 'モノラルの音源なので、原曲の歌声を小さくする機能は使えません。' : ok ? '' : 'この環境では曲を保存できません。ページを閉じると消えます。');
  } catch (e) { busy(e.message, 0); $('workP').hidden = true; drawList(); return; }
  $('workP').hidden = false; busy('');
}
function demoSong() { const m = mem.get('demo'); if (m) return m; const s = { id: 'demo', name: '練習曲「はじめの一節」', demo: true, ref: null, ly: [], k: set.demoK, voice: 'auto' }; const d = D.demo(32000), b = new AudioBuffer({ numberOfChannels: 2, length: d.L.length, sampleRate: 32000 }); b.copyToChannel(d.L, 0); b.copyToChannel(d.R, 1); s.buf = b; s.ref = d.ref; s.dur = b.duration; mem.set('demo', s); return s; }

async function use(s) {
  halt(); const my = ++loading;
  if (song && song !== s && !song.demo) { mem.delete(song.id); if (!(await getSong(song.id))) mem.set(song.id, song); else { song.buf = song.play = null; } }
  song = s; result = null; pos = 0; set.last = s.id; loadLag(); applyKey(); clearVoice(); loopOn(false);
  $('title').textContent = s.name; if (s.yt) subYt(); else $('sub').textContent = s.demo ? '内蔵のオリジナル曲。好きな曲は「曲」から入れます' : `${mmss(s.dur * FPS)}　音符 ${s.ref.notes.length}　フレーズ ${s.ref.phrases.length}`;
  const first = s.ref.notes[0]; pos = first ? Math.max(0, first.a / FPS - 3) : 0; if (s.demo) pos = 1.4;
  $('editIn').hidden = !!s.demo; $('editH').textContent = `「${s.name}」の調整`; $('voice2').value = s.voice; $('ly').value = lyText(s.ly);
  $('gvo').disabled = !!s.ref.mono || !!s.yt; $('own').hidden = $('voiceL').hidden = !!s.yt; $('ytIn').hidden = $('premium').hidden = !s.yt; $('mkVoice').value = s.voice; maker(!!s.yt && !s.ref.notes.length); cap = null; $('video').hidden = !s.yt; $('noKey').hidden = !s.yt; if (s.yt) offShow(); else yt.leave(); drawResult(); drawLyric(true); dirty = true;
  if (s.yt) { buttons(true); say('動画を開いています'); try { await yt.open(s); if (my !== loading) return; say(''); buttons(false); knobs(); } catch (e) { if (my === loading) say(e.message); } return; }
  if (!s.buf) { buttons(true); say('曲を開いています'); try { s.buf = await decode(s.data.slice(0)); if (my === loading) say(''); } catch { if (my === loading) say('曲を開けませんでした。「曲」からもう一度入れてください。'); return; } }
  if (my !== loading) return; if (s.k) await makeKey(); buttons(false);
}
const buttons = off => { ['go', 'play', 'prac'].forEach(i => $(i).disabled = off); ['keyU', 'keyD'].forEach(i => $(i).disabled = off || !!song.yt); }, ready = () => !!(song?.buf || song?.yt && yt.ok);

/* キー */
let range = [55, 76];
function applyKey() {
  amtShow();
  const k = song.k || 0, r = song.ref; ref = r;
  if (song.yt) {                                  // お手本を動画の時間軸へずらす
    const o = Math.round((song.off || 0) * FPS), n = Math.ceil((song.dur || 600) * FPS), f0 = new Float32Array(n).fill(NaN); r.f0.forEach((p, i) => { if (i + o >= 0 && i + o < n) f0[i + o] = p; });
    const notes = r.notes.map(x => ({ ...x, a: x.a + o, b: x.b + o })).filter(x => x.a >= 0 && x.b <= n); ref = { ...r, f0, notes, phrases: D.phrasesOf(notes) };
  }
  if (k) ref = { ...ref, f0: ref.f0.map(x => x + k), notes: ref.notes.map(n => ({ ...n, p: n.p + k })) };
  const ps = ref.notes.map(n => n.p);
  if (ps.length) { const lo = D.quant(ps, .02), hi = D.quant(ps, .98), mid = (lo + hi) / 2, half = Math.max(8, (hi - lo) / 2 + 3); range = [mid - half, mid + half]; } else range = [50, 74];
  $('keyO').textContent = k ? (k > 0 ? '＋' : '－') + Math.abs(k) : '原曲'; dirty = true;
}
let keyT = 0;
function setKey(d) {
  if (song.yt) return; const k = D.clamp((song.k || 0) + d, -7, 7); if (k === song.k) return; halt(); song.k = k; result = null; clearVoice(); applyKey(); if (song.demo) { set.demoK = k; keep(); } else putSong(song);
  clearTimeout(keyT); ['go', 'play', 'prac'].forEach(i => $(i).disabled = true); keyT = setTimeout(async () => { await makeKey(); }, 600);
}
async function makeKey() {
  const s = song, k = s.k; ['go', 'play', 'prac'].forEach(i => $(i).disabled = true);
  if (k) { say('キーを変えています'); const chs = Array.from({ length: s.buf.numberOfChannels }, (_, c) => s.buf.getChannelData(c)); const out = await work('shift', { chs, sr: s.buf.sampleRate, semi: k }, p => { if (s === song && k === s.k) say(`キーを変えています ${Math.round(p * 100)}%`); }); if (s !== song || k !== s.k) return; const b = new AudioBuffer({ numberOfChannels: out.length, length: out[0].length, sampleRate: s.buf.sampleRate }); out.forEach((x, c) => b.copyToChannel(x, c)); s.play = b; } else s.play = null;
  say(''); ['go', 'play', 'prac'].forEach(i => $(i).disabled = false);
}

/* ---------- 音の出口と入口 ---------- */
let ctx = null, g = null, ear = null, run = null, wake = null;
function audio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    const G = v => { const n = ctx.createGain(); n.gain.value = v; return n; }, F = (type, f) => { const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = .5; return n; };
    const inn = G(1); inn.channelCount = 2; inn.channelCountMode = 'explicit'; const sp = ctx.createChannelSplitter(2), mid = G(.5), full = G(1), cut = G(0), sum = G(1), side = G(1), a = G(.5), b = G(-.5), neg = G(-1), mg = ctx.createChannelMerger(2), out = G(1);
    inn.connect(sp); sp.connect(mid, 0); sp.connect(mid, 1); sp.connect(a, 0); sp.connect(b, 1); a.connect(side); b.connect(side);
    mid.connect(full).connect(sum); mid.connect(F('lowpass', 170)).connect(cut); mid.connect(F('highpass', 7500)).connect(cut); cut.connect(sum);
    sum.connect(mg, 0, 0); sum.connect(mg, 0, 1); side.connect(mg, 0, 0); side.connect(neg).connect(mg, 0, 1); mg.connect(out).connect(ctx.destination); g = { inn, full, cut, out }; mix();
  }
  ctx.resume(); return ctx;
}
function mix() { if (song?.yt) try { yt.p?.setVolume(set.vol); } catch { } if (!g) return; const v = song?.ref.mono ? 1 : set.gvo / 100; g.full.gain.value = v; g.cut.gain.value = 1 - v; g.out.gain.value = (set.vol / 100) ** 1.6; }
const session = t => { try { if (navigator.audioSession) navigator.audioSession.type = t; } catch { } };

/* ---------- 音の入口(マイクとタブで共通) ----------
   iPhoneのSafariは、許可のあとで間をあけてつなぐと無音になったり、動画の再生で音の処理が止まったりする。
   部品を先に読み込んで許可の直後につなぎ、無音が続いたら つなぎ直し → 作り直し の順で自動復帰する。 */
const PLAIN = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const tapReady = async c => { try { if (!c.tapOK) { await c.audioWorklet.addModule('tap.js?v=11'); c.tapOK = true; } } catch { } };
function plug(e) {
  unplug(e); const two = e.kind === 'tab' || e.two; e.src = ctx.createMediaStreamSource(e.st); e.mute = ctx.createGain(); e.mute.gain.value = 0;
  const got = m => { let k = 0; for (let i = 0; i < m.d.length; i += 4) k = Math.max(k, Math.abs(m.d[i])); e.fr = performance.now(); if (k > 1e-6) e.at = e.fr; e.pk = Math.max(k, e.pk * .8); e.max = Math.max(e.max, k); e.on?.(m); };
  if (ctx.tapOK) { e.node = new AudioWorkletNode(ctx, 'tap', { channelCount: two ? 2 : 1, channelCountMode: e.kind === 'mic' && two ? 'max' : 'explicit' }); e.node.port.onmessage = m => got(m.data); }
  else { e.node = ctx.createScriptProcessor(1024, 1, 1); e.node.onaudioprocess = m => got({ d: m.inputBuffer.getChannelData(0).slice(), e: null, t: ctx.currentTime - 1024 / ctx.sampleRate }); }
  e.src.connect(e.node); e.node.connect(e.mute); e.mute.connect(ctx.destination);
}
function unplug(e) { try { e.src?.disconnect(); e.node?.disconnect(); e.mute?.disconnect(); if (e.node?.port) e.node.port.onmessage = null; } catch { } }
/* 使うマイク: phone=本体, ear=イヤホン, null=Safari任せ。名前は許可のあとでないと読めないので、必要なら選び直す */
const BUILTIN = /iphone|ipad|built-?in|内蔵/i, isPhone = l => BUILTIN.test(l || '');
const mics = async () => { try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId && d.label && !/^(default|communications)$/.test(d.deviceId)); } catch { return []; } };
const micOf = (L, use) => use === 'phone' ? L.find(d => isPhone(d.label)) : use === 'ear' ? L.find(d => d.label === set.earName) || L.find(d => !isPhone(d.label)) : null;
async function grab(want, use) {
  const get = a => navigator.mediaDevices.getUserMedia({ audio: a }), by = d => get({ ...want, deviceId: { exact: d.deviceId } }); if (!use) return get(want);
  const d = micOf(await mics(), use); if (d) try { return await by(d); } catch (e) { if (e.name === 'NotAllowedError') throw e; }
  const st = await get(want), q = d ? null : micOf(await mics(), use); if (!q || q.deviceId === st.getAudioTracks()[0]?.getSettings?.().deviceId) return st;
  try { const s2 = await by(q); st.getTracks().forEach(t => t.stop()); return s2; } catch { return st.getAudioTracks()[0]?.readyState === 'live' ? st : get(want); }
}
async function hear(kind, want, two, use = null) {
  closeEar(); audio(); await tapReady(ctx); let st;
  if (kind === 'mic') { if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(), { name: 'NotAllowedError' }); session('play-and-record'); st = await grab(want, use); }
  else st = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { ...want, suppressLocalAudioPlayback: false }, preferCurrentTab: true, selfBrowserSurface: 'include', systemAudio: 'include' });
  const e = { kind, want, two, use, st, on: null, at: performance.now(), fr: performance.now(), pk: 0, max: 0, fix: 0 }; if (!st.getAudioTracks().length) return e;
  ear = e; ctx.resume(); plug(e); ends(e); e.timer = setInterval(() => watch(e), 300); watch(e); return e;
}
const ends = e => e.st.getTracks().forEach(t => t.onended = () => { if (ear === e && e.st.getTracks().includes(t)) e.ended?.(); });
function closeEar() { const e = ear; if (!e) return; ear = null; clearInterval(e.timer); unplug(e); e.st.getTracks().forEach(t => { t.onended = null; t.stop(); }); $('lvl').hidden = true; session('playback'); }
function closeMic() { if (ear && batch) ear.on = null; else closeEar(); }
const micErr = e => e.name === 'NotFoundError' ? 'マイクが見つかりません。接続を確認してください。' : e.name === 'NotReadableError' || e.name === 'AbortError' || e.name === 'InvalidStateError' ? 'ほかのアプリがマイクを使っているため、使えません。通話や録音のアプリを閉じて、もう一度押してください。' : yt.can ? 'マイクを使えません。Safariのアドレス欄のメニューからこのサイトの設定を開き、マイクを「許可」にして、もう一度押してください。' : 'マイクを使えません。Claudeアプリの中ではマイクが動かないため、SafariやChromeでclaude.aiにログインしてこのページを開いてください。いま許可したところなら、もう一度押してください。';
function watch(e) {
  if (ear !== e) return; if (ctx.state !== 'running') ctx.resume().catch(() => { });
  /* 一度でも音が来たあとの完全な無音は、イヤホンの雑音除去でも起きるので故障とみなさない */
  const t = performance.now(), gap = t - (e.max > 1e-6 && !e.st.getAudioTracks()[0]?.muted ? e.fr : e.at), db = 20 * Math.log10(e.pk + 1e-9), dead = gap > 1200; $('lvl').hidden = false; $('lvlB').value = dead ? 0 : D.clamp((db + 60) / 54, 0, 1);
  $('lvlT').textContent = (e.kind === 'mic' ? 'マイクの入力' : 'タブの音') + '：' + (dead ? '音が来ていません' : db < -46 ? 'とても小さい' : '届いています');
  /* 動画は進んでいるのに、マイクに音が届いていない */
  if (cap && run?.mode === 'cap' && yt.live && e.kind === 'mic' && !dead) { const c = cap; c.since ||= t; c.top = Math.max(c.top ?? -99, db); if (c.top < -46 && t - c.since > 6000 && !c.told) { c.told = true; say(yt.p.isMuted?.() ? '動画がミュートになっています。動画をタップして、ミュートを解除してください。' : '動画の音がマイクに届いていません。動画の音が聞こえないときは、動画をタップしてミュートを解除し、本体の音量を上げてください。聞こえるときは、イヤホンやBluetoothスピーカーの接続を切ってください。'); } else if (c.told && db > -46) { c.told = false; c.top = db; say(capMsg()); } }
  if (e.kind !== 'mic' || e.calm) return; if (!dead) { if (e.fix > 2) say(''); e.fix = 0; return; }
  if (gap > 1500 && e.fix < 1) { e.fix = 1; try { plug(e); } catch { } }
  else if (gap > 3500 && e.fix < 2) { e.fix = 2; remake(e).catch(() => { }); }
  else if (gap > 8000 && e.fix < 3) { e.fix = 3; say(e.st.getAudioTracks()[0]?.muted ? 'iPhoneがマイクを止めています。通話や録音のアプリ、YouTubeを開いているほかのタブを閉じて、もう一度押してください。' : cap ? 'マイクから音が来ていません。Bluetoothのイヤホンを外し、ページを読み込み直して、もう一度押してください。' : 'マイクから音が来ていません。イヤホンを使っているときは、「うたう」画面の下の「イヤホンで歌う」で、使えるマイクを探してください。使っていないときは、ページを読み込み直してください。'); }
}
/* マイクを取り直す。動画の曲なら音の処理ごと作り直す(ファイルの曲は再生に使っているので残す) */
async function remake(e) {
  /* イヤホンのマイクが無音のままなら、本体のマイクに切り替える(音はイヤホンに出したまま) */
  const name = e.st.getAudioTracks()[0]?.label, swap = !cap && name && !isPhone(name) && !!micOf(await mics(), 'phone'); if (swap) e.use = 'phone';
  const st = await grab(e.want, e.use); if (swap && ear === e && isPhone(st.getAudioTracks()[0]?.label)) say('イヤホンのマイクから音が来ないため、本体のマイクに切り替えました。そのまま歌えます。'); if (ear !== e) { st.getTracks().forEach(t => t.stop()); return; }
  e.st.getTracks().forEach(t => { t.onended = null; t.stop(); }); e.st = st; ends(e);
  if (!run || run.yt) { const old = ctx, hz = old.sampleRate; unplug(e); ctx = null; g = null; audio(); await tapReady(ctx); old.close().catch(() => { }); yt.d = null; trk = null; if (ctx.sampleRate !== hz) { if (cap) { cap.rows = []; cap.done = 0; cap.hz = ctx.sampleRate; } if (rec && run?.mode === 'score') rec = []; } if (rec && !rec.length) rec.rate = ctx.sampleRate; if (ear !== e) return; }
  plug(e);
}
async function openMic() { const e = await hear('mic', { ...PLAIN, echoCancellation: !!set.spk, channelCount: 1 }, false, set.mic); e.on = m => heard(m.d, m.t); e.ended = () => { if (run?.mic) stop(); }; }
async function tryMic() {
  if (run || batch) return; epEnd(); const b = $('micTry'); if (b.disabled) return; b.disabled = true; $('micOut').textContent = '6秒間、声を出してください。';
  try { const e = await hear('mic', PLAIN, false, set.mic); await new Promise(r => setTimeout(r, 6000)); const db = 20 * Math.log10(e.max + 1e-9); if (ear === e) { closeEar(); $('micOut').textContent = db < -100 ? '音が来ていません。ほかのアプリやタブを閉じ、Bluetoothのイヤホンを外して試してください。' : db < -40 ? `届いていますが、とても小さいです（最大 ${db.toFixed(0)}dB）。マイクに近づいてください。` : `マイクは使えています（最大 ${db.toFixed(0)}dB）。`; } else $('micOut').textContent = ''; }
  catch (e) { closeEar(); session('playback'); $('micOut').textContent = micErr(e); } b.disabled = false;
}

/* ---------- イヤホンで歌う準備 ----------
   マイクを1つずつ開いて音を鳴らし、「イヤホンから聞こえて、声も入る」組み合わせを探して覚える */
let ep = null;
const epBtn = (...b) => { $('epAct').innerHTML = b.map(([k, t]) => `<button type="button" data-ep="${k}">${t}</button>`).join(''); }, epSay = t => { $('epOut').textContent = t; };
const micName = l => !l ? 'いまのマイク' : isPhone(l) ? '本体のマイク' : `「${l}」のマイク`;
function micShow() { $('micSel').value = set.mic || ''; }
/* 動画は<audio>と同じ経路、曲ファイルはWeb Audioで鳴るので、いまの曲に合わせて鳴らし分ける */
const chime = (() => { let url; return async () => {
  const sr = 22050, n = sr * 2.4 | 0, x = new Float32Array(n); [0, 4, 7, 12].forEach((k, i) => { for (let j = 0; j < sr * .9 && i * sr * .45 + j < n; j++) x[(i * sr * .45 | 0) + j] += .28 * Math.min(1, j / 200) * Math.exp(-j / sr * 4) * Math.sin(2 * Math.PI * D.m2hz(69 + k) * j / sr); });
  if (song?.yt) { if (!url) { const v = new DataView(new ArrayBuffer(44 + n * 2)), w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0))); w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true); x.forEach((c, i) => v.setInt16(44 + i * 2, D.clamp(c, -1, 1) * 32767, true)); url = URL.createObjectURL(new Blob([v], { type: 'audio/wav' })); } try { await new Audio(url).play(); return; } catch { } }
  const b = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr }), q = ctx.createBufferSource(); b.copyToChannel(x, 0); q.buffer = b; q.connect(ctx.destination); q.start(); }; })();
function epEnd(t) { if (!ep) return; ep = null; closeEar(); epBtn(); epSay(t || ''); $('epGo').disabled = false; micShow(); }
async function epGo() {
  if (run || vb || batch || starting || ep) return; const me = ep = { i: -1, L: [] }; $('epGo').disabled = true; epSay('マイクを開いています。'); epBtn(['quit', 'やめる']);
  try {
    const e = await hear('mic', PLAIN); if (ep !== me) { if (ear === e) closeEar(); return; } e.calm = true; const L = await mics(), now = e.st.getAudioTracks()[0]?.label || '';
    me.L = [...L.filter(d => isPhone(d.label)).slice(0, 1).map(d => ({ use: 'phone', name: d.label })), ...L.filter(d => !isPhone(d.label)).map(d => ({ use: 'ear', name: d.label }))]; if (!me.L.length) me.L = [{ use: null, name: now }]; await epNext(me);
  } catch (x) { if (ep === me) epEnd(micErr(x)); }
}
async function epNext(me) {
  const c = me.L[++me.i]; if (!c) { epEnd('使える組み合わせが見つかりませんでした。イヤホンを一度外してつなぎ直し、ほかのアプリを閉じてから、もう一度試してください。有線のイヤホンがあれば、そちらが確実です。'); return; }
  epBtn(['quit', 'やめる']); epSay(`${micName(c.name)}を試しています（${me.i + 1}／${me.L.length}）。`);
  try { if (c.use === 'ear') set.earName = c.name; const e = await hear('mic', PLAIN, false, c.use); if (ep !== me) { if (ear === e) closeEar(); return; } e.calm = true; await new Promise(r => setTimeout(r, 900)); if (ep !== me) return; await chime(); } catch (x) { if (ep !== me) return; if (x.name === 'NotAllowedError') { epEnd(micErr(x)); return; } return epNext(me); }
  if (ep !== me) return; epSay(`${micName(c.name)}を使いながら、音を鳴らしました（${me.i + 1}／${me.L.length}）。どこから聞こえましたか？`); epBtn(['yes', 'イヤホンから'], ['no', '本体のスピーカーから'], ['no', '聞こえない・途切れた'], ['again', 'もう一度鳴らす'], ['quit', 'やめる']);
}
async function epVoice(me) {
  const c = me.L[me.i], e = ear; if (!e) return epEnd('マイクが止まりました。もう一度試してください。'); epBtn(['quit', 'やめる']); epSay('次に、3秒ほど「アー」と声を出してください。'); await new Promise(r => setTimeout(r, 700)); e.max = 0; await new Promise(r => setTimeout(r, 3300)); if (ep !== me) return;
  const db = 20 * Math.log10(e.max + 1e-9); if (db < -42) { epSay('声が入りませんでした。'); epBtn(['voice', 'もう一度声を出す'], ['no', '別のマイクを試す'], ['quit', 'やめる']); return; }
  set.mic = c.use; set.spk = false; keep(); knobs(); epEnd(`準備ができました。歌うときは${micName(c.name)}を使います。「うたって採点」を押してください。Bluetoothのイヤホンは音が遅れて聞こえるので、最初に「マイクと遅れの設定」で「声の線の位置」を合わせ直してください。`);
}

/* 声の記録: raw=届いた時刻のまま, line=遅れを引いた線 */
let raw, line, trk, rec = null, judged, tally;
function clearVoice() { const n = ref.f0.length + 120; raw = { p: new Float32Array(n).fill(NaN), db: new Float32Array(n).fill(-120) }; line = new Float32Array(n).fill(NaN); judged = new Float32Array(ref.notes.length).fill(NaN); tally = [0, 0]; dirty = true; }
/* マイクで聴き取った音程バーは、作った時点でマイクの遅れを含んでいるので0から始める */
const lagKind = () => song.yt ? song.mk || 'mic' : 'file', sec = ms => `${ms < 0 ? '－' : ''}${(Math.abs(ms) / 1000).toFixed(2)}秒`; let lagT = 0;
/* 手動の値(hand)と自動で測った値(lag)は別に持つ。自動補正がオフのときは、手動の値だけを使い、勝手に変えない */
const lagBase = () => { const k = lagKind(), d = k === 'file' ? 120 : 0; return set.auto ? song.lag ?? set.lags[k] ?? d : song.hand ?? set.hand?.[k] ?? d; };
const lagShow = () => { $('lag').value = set.lag; $('lagO').textContent = sec(set.lag); $('auto').checked = !!set.auto; $('offRow').hidden = !song.yt; };
function loadLag() { set.lag = lagBase(); keep(); lagShow(); $('lagOut').textContent = ''; }
function byHand(ms) { set.auto = false; relag(D.clamp(Math.round(ms / 10) * 10, -300, 600)); lagShow(); }
/* 直前の歌とお手本から、ズレを測って合わせる。大きなズレは音程バーの位置の間違いとみなす */
function measure() {
  if (run || !raw) return null; const l = D.measureLag(raw.p, ref.f0, 0, ref.f0.length); if (l === null) return null; let ms = l * 10, moved = 0;
  if (song.yt && (l > 60 || l < -30)) { const base = lagBase(); moved = (ms - base) / 1000; song.off = +((song.off || 0) + moved).toFixed(2); song.synced = true; ms = base; applyKey(); offShow(); judged = new Float32Array(ref.notes.length).fill(NaN); putSong(song); }
  relag(ms); return { total: l * 10, ms, moved };
}
function relag(ms) { set.lag = ms; if (set.auto) { set.lags[lagKind()] = ms; song.lag = ms; } else { set.hand = { ...set.hand, [lagKind()]: ms }; song.hand = ms; } const so = song; clearTimeout(lagT); lagT = setTimeout(() => { if (!so.demo) putSong(so); }, 500); keep(); knobs(); const l = Math.round(ms / 10); line.fill(NaN); for (let i = 0; i < raw.p.length; i++) if (i + l >= 0 && i + l < raw.p.length) line[i] = raw.p[i + l]; dirty = true; }
const songT = c => { if (run.yt) return yt.at(c); let t = run.from + c - run.t0; if (run.loop && t >= run.loop[1]) t = run.loop[0] + (t - run.loop[0]) % (run.loop[1] - run.loop[0]); return t; };
let last = { p: NaN, at: 0 };
function heard(d, t) {
  if (!run?.mic || run.yt && !yt.live) return; if (!trk) trk = new D.Tracker(ctx.sampleRate, (i, p, db) => {
    if (!run) return; const c = i / FPS; if (!run.yt && c < run.t0) return; const j = Math.round(songT(c) * FPS), l = Math.round(set.lag / 10); if (j < 0 || j >= raw.p.length) return;
    raw.p[j] = p; raw.db[j] = db; if (j - l >= 0) line[j - l] = p; if (p === p) last = { p, at: performance.now(), j: j - l };
  });
  trk.push(d, t);
  if (run.mode === 'score' && !run.ending) { const q = new Int16Array(d.length); for (let i = 0; i < d.length; i++) q[i] = D.clamp(d[i], -1, 1) * 32767; rec.push({ t: songT(t), d: q }); }
}

/* ---------- 再生・採点の流れ ---------- */
let loop = null, starting = false;
const now = () => !run ? pos : run.yt ? Math.min(yt.time(), (song.dur || 600) + .6) : Math.min(songT(ctx.currentTime), song.dur + .6);
async function start(mode) {
  if (starting) return; epEnd(); if (run) { stop(); return; } if (mode === 'score' && !ref.notes.length) { maker(true); $('maker').scrollIntoView({ block: 'center' }); say('音程バーがまだないので採点できません。先に作ってください。'); return; } starting = true; say(''); audio();
  try {
    if (mode !== 'play') { try { await openMic(); } catch (e) {
      closeEar(); session('playback'); say(micErr(e)); return; } } else session('playback');
    const buf = song.play || song.buf; if (!buf && !song.yt) return;
    if (mode === 'score') { loopOn(false); if (pos > song.dur - 3 || pos * FPS < (ref.notes[0]?.a || 0) + 50) pos = Math.max(0, (ref.notes[0]?.a || 0) / FPS - 4); rec = []; result = null; rec.rate = ctx.sampleRate; clearVoice(); }
    else if (mode === 'prac') { clearVoice(); result = null; } if (song.dur && pos > song.dur - .3) pos = 0;
    if (song.yt) { mix(); trk = null; const me = run = { mode, yt: true, from: pos, loop, mic: mode === 'score' || mode === 'prac', begin: Math.round(pos * FPS), lagAt: 0 }; yt.play(pos); knobs(); awake(); setTimeout(() => { if (run === me && !me.on) say('動画の再生ボタンを押してください。再生が始まると、ここも動きます。'); }, 2500); return; }
    mix(); const src = ctx.createBufferSource(); src.buffer = buf; src.connect(g.inn); const t0 = ctx.currentTime + .12;
    if (loop) { src.loop = true; src.loopStart = loop[0]; src.loopEnd = loop[1]; if (pos < loop[0] || pos >= loop[1]) pos = loop[0]; }
    src.start(t0, pos); trk = null; run = { mode, src, t0, from: pos, loop, mic: mode !== 'play' && mode !== 'review', begin: Math.round(pos * FPS), lagAt: 0 };
    if (mode === 'review') { const b = recBuffer(), s2 = ctx.createBufferSource(), off = pos + set.lag / 1000 - b.t; s2.buffer = b.b; s2.connect(ctx.destination); if (off >= 0) s2.start(t0, off); else s2.start(t0 - off); run.src2 = s2; }
    const me = run; src.onended = () => { if (run === me) stop(); }; knobs(); awake();
  } finally { starting = false; if (!run) closeMic(); }
}
async function awake() { try { const w = await navigator.wakeLock?.request('screen'); if (run) wake = w; else w?.release(); } catch { } }
function recBuffer() { const n = Math.round((rec[rec.length - 1].t - rec[0].t) * rec.rate) + 4096, b = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: rec.rate }), x = b.getChannelData(0); for (const c of rec) { const o = Math.round((c.t - rec[0].t) * rec.rate); for (let i = 0; i < c.d.length && o + i < n; i++) x[o + i] = c.d[i] / 32768; } return { b, t: rec[0].t }; }
/* 途中で画面を離れたときなど、採点せずに止める */
function halt() { if (!run) return; const r = run; run = null; for (const s of [r.src, r.src2]) try { s?.stop(); } catch { } if (r.yt) yt.pause(); closeMic(); wake?.release?.().catch(() => { }); knobs(); }
function stop(natural) {
  if (batch && run?.mode === 'cap' && !natural) { abortBatch('まとめて作るのを止めました。'); return; }
  if (!run || run.ending) return; const r = run;
  if (r.mode === 'cap') { halt(); capDone(); return; }
  if (r.mode !== 'score') { pos = D.clamp(now(), 0, song.dur || 600); if (r.mode === 'play' && pos > song.dur - .3) pos = 0; halt(); dirty = true; return; }
  // 遅れて届く最後の声まで受け取ってから採点する
  const end = Math.min(ref.f0.length, Math.round(now() * FPS)); r.ending = true; if (r.yt) yt.pause(true); else try { r.src.stop(); } catch { }
  $('go').disabled = true; setTimeout(() => { if (run !== r) return; halt(); $('go').disabled = false; finish(r.begin, end); }, Math.max(200, set.lag + 150));
}
function finish(from, to) {
  if (song.yt && !song.synced) {                  // 動画と曲ファイルの頭のずれを、最初の採点の歌声で合わせる
    const l = D.findOffset(raw.p, ref.f0, 0, raw.p.length); if (l !== null) { song.synced = true; if (Math.abs(l * 10 - set.lag) > 150) { song.off = +((song.off || 0) + l / 100 - set.lag / 1000).toFixed(2); applyKey(); judged = new Float32Array(ref.notes.length).fill(NaN); offShow(); } putSong(song); }
  }
  let wide = null; if (set.auto && lagKind() === 'file' && (D.findLag(raw.p, ref.f0, from, to) === null || Math.abs(D.measureLag(raw.p, ref.f0, from, to) ?? 0) > 60)) wide = measure();
  const s = D.score(raw, ref, [from, to], { tol: +set.tol, lag: Math.round(set.lag / 10), fixed: !set.auto }); pos = from / FPS; dirty = true;
  if (!s.ok) { say(s.voiced < 2 ? '声がほとんど届きませんでした。マイクの選択と、イヤホンのマイクを確認してください。' : '採点には、お手本のある部分を2秒以上歌う必要があります。'); return; }
  s.moved = wide?.moved || 0; s.auto = !!set.auto; if (s.lagFound && set.auto) relag(s.lag); s.from = from; s.to = to; result = s; s.notes.forEach((r, i) => judged[i] = r === null ? NaN : r);
  const c = {}; for (const t of s.tech) c[t.k] = (c[t.k] || 0) + 1;
  const p = { id: 'p' + Date.now(), song: song.id, name: song.name, v: 2, at: Date.now(), total: +s.total.toFixed(3), hit: Math.round(s.hit), parts: Object.fromEntries(Object.entries(s.parts).map(([k, v]) => [k, v === null ? null : Math.round(v)])), tech: c, key: song.k || 0, tol: +set.tol };
  s.best = Math.max(0, ...plays.filter(x => x.song === song.id && x.v === 2).map(x => x.total)); plays.unshift(p); plays = plays.slice(0, 500); save('-log', plays); remote?.doc(p.id).set({ ...p, kind: 'play' }).catch(() => { });
  drawResult(); show('result');
}
function loopOn(v) { loop = v || null; $('loop').setAttribute('aria-pressed', !!loop); dirty = true; }
const phraseAt = f => { const P = ref.phrases; let i = P.findIndex(p => f < p.b + 20); return i < 0 ? P.length - 1 : i; };
function toPhrase(i) { const P = ref.phrases[D.clamp(i, 0, ref.phrases.length - 1)]; if (!P) return; const was = run?.mode; if (was === 'score' || was === 'cap') return; halt(); pos = Math.max(0, P.a / FPS - 1.2); if (loop) loopOn([pos, Math.min(song.dur || 600, P.b / FPS + .6)]); dirty = true; if (was) start(was); }

/* ---------- YouTube ----------
   公式の埋め込みプレーヤーをそのまま使う。動画の時刻は約0.25秒おきにしか更新されないので、
   更新された瞬間を集めて滑らかな時計を作る。 */
const EMPTY = () => ({ f0: new Float32Array(0), notes: [], phrases: [], tune: 0, mono: false });
const YTERR = { 2: '動画のURLが正しくありません。', 5: 'この動画は再生できませんでした。', 100: '動画が見つかりません。削除されたか、非公開です。', 101: 'この動画は開けません。投稿者がYouTube以外での再生を許可していないか、動画がありません。別の動画を選んでください。', 153: 'YouTubeがこのページを確認できず、再生を断りました。ファイルを直接開かず、http:// か https:// のURLで開いてください。' }; YTERR[150] = YTERR[101];
const yt = {
  p: null, ok: false, playing: false, last: 0, sm: [], off: 0, d: null, hush: 0, rate: 1,
  can: /^https?:$/.test(location.protocol) && window.top === window && !window.claude,
  get live() { return this.playing && this.sm.length > 0; },
  api() { return this.apiP ||= new Promise((ok, ng) => { const no = () => { this.apiP = null; ng(new Error('YouTubeに接続できませんでした。通信を確認して、曲を開き直してください。')); }, t = setTimeout(no, 12000); window.onYouTubeIframeAPIReady = () => { clearTimeout(t); ok(); }; const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = no; document.head.append(s); }); },
  async open(s) {
    if (!this.can) throw new Error('このページではYouTubeの動画を表示できません。YouTube対応版（別の場所に置いたうたすじ）で開いてください。');
    await this.api(); this.ok = false; this.playing = false; this.last = 0; this.sm = []; this.err = 0;
    if (this.p) this.p.cueVideoById(s.yt);
    else await new Promise((ok, ng) => { const t = setTimeout(() => { this.p = null; ng(new Error('YouTubeのプレーヤーが応答しません。')); }, 15000); this.p = new YT.Player('ytp', { width: '100%', height: '100%', videoId: s.yt, playerVars: { playsinline: 1, rel: 0, origin: location.origin }, events: { onReady: () => { clearTimeout(t); ok(); }, onStateChange: e => this.state(e.data), onError: e => { if (run) halt(); this.err = e.data; const m = YTERR[e.data] || 'この動画は再生できませんでした。'; say(m); batch?.done?.({ ok: false, msg: [101, 150].includes(e.data) ? '埋め込み再生が禁止' : '再生できない動画' }); } } }); });
    this.ok = true; mix(); this.meta(); mkTime(); setTimeout(() => this.meta(), 1500);
  },
  /* 題名と長さは、読み込みが進むと分かる */
  meta() {
    const s = song; if (!s?.yt || !this.p) return; let ch = false; try { const v = this.p.getVideoData?.(); if (v?.video_id === s.yt && v.title && s.name !== v.title) { s.name = v.title; $('title').textContent = s.name; $('editH').textContent = `「${s.name}」の調整`; ch = true; }
      const d = this.p.getDuration?.(); if (d > 1 && (v?.video_id === s.yt || this.playing) && Math.abs(d - (s.dur || 0)) > 1) { s.dur = d; applyKey(); if (!(run?.mode === 'score' && run.on)) clearVoice(); ch = true; } } catch { } if (ch) { putSong(s); subYt(); mkTime(); }
  },
  state(st) {
    if (!song?.yt) return; const v = this.p.getCurrentTime?.() || 0;
    if (st === 1) { if (run?.mode === 'cap') { this.speed(+$('mkRate').value); this.loud(true); } this.meta(); this.playing = true; this.sm = []; this.last = v; if (!run && performance.now() > this.hush) { say(''); run = { mode: 'play', yt: true, from: v, loop: null, mic: false, begin: 0 }; loopOn(false); knobs(); } else if (run) say(run.mode === 'cap' ? capMsg() : ''); }
    else if (st === 0) { if (run) stop(true); }
    else if (run && !run.ending && (st === 2 || st === 3)) { if (st === 2 && performance.now() < this.hush) return; this.playing = false; this.sm = []; this.last = v; if (st === 2) { if (run.mode === 'play' || run.mode === 'review') { pos = v; halt(); dirty = true; } else say('一時停止中です。動画を再生すると続きます。'); } }
  },
  clock() {
    if (!this.p || !run?.yt) return; const v = this.p.getCurrentTime?.() || 0, t = performance.now() / 1000;
    if (ctx) { const d = t - ctx.currentTime; this.d = this.d === null || Math.abs(d - this.d) > .06 ? d : this.d + (d - this.d) * .04; }
    if (v === this.last || run.ending) return;
    if (!this.playing) { if (this.p.getPlayerState?.() !== 1) return; this.playing = true; this.sm = []; }
    const rt = this.p.getPlaybackRate?.() || 1; if (rt !== this.rate) { this.rate = rt; this.sm = []; }
    this.last = v; const o = v - t * rt; if (this.sm.length && Math.abs(o - D.median(this.sm)) > .4) this.sm = []; this.sm.push(o); if (this.sm.length > 12) this.sm.shift(); this.off = D.quant(this.sm, .7);
    if (this.sm.length === 1 && !run.on) { run.on = true; if (run.mode !== 'cap') say(''); if (Math.abs(v - run.from) > 1) run.begin = Math.round(v * FPS); }
    if (run.mode === 'review' && !run.src2 && this.sm.length > 1 && ctx) { const b = recBuffer(), s = ctx.createBufferSource(), off = this.time() + set.lag / 1000 - b.t; s.buffer = b.b; s.connect(ctx.destination); if (off >= 0) s.start(0, off); else s.start(ctx.currentTime - off); run.src2 = s; }
    if (run.loop && v >= run.loop[1] && t > (run.jump || 0)) { run.jump = t + 1; this.p.seekTo(run.loop[0], true); }
  },
  time() { return this.live ? performance.now() / 1000 * this.rate + this.off : this.last || pos; },
  at(c) { return (c + (this.d ?? 0)) * this.rate + this.off; },
  /* 動画がミュートで始まることがあるので解除する。作成中は最大音量で流す */
  loud(full) { try { this.p.unMute?.(); this.p.setVolume(full ? 100 : set.vol); } catch { } },
  speed(r) { try { this.p.setPlaybackRate(r); } catch { } },
  play(t, r = 1) { this.speed(r); this.loud(run?.mode === 'cap'); this.sm = []; this.playing = false; this.hush = 0; const st = this.p.getPlayerState?.(); this.last = this.p.getCurrentTime?.() || 0; if (st === -1 || st === 5 || st === undefined) this.p.loadVideoById({ videoId: song.yt, startSeconds: t }); else { if (Math.abs(this.last - t) > .4 || st === 0) this.p.seekTo(t, true); this.p.playVideo(); } if (r !== 1) setTimeout(() => { if (run?.mode === 'cap') this.speed(r); }, 1200); },
  pause(tail) { this.hush = performance.now() + 700; if (!tail) { this.playing = false; this.sm = []; } try { this.p?.pauseVideo(); if (this.rate !== 1) this.speed(1); } catch { } },
  leave() { if (this.p) { this.pause(); this.ok = false; } }
};
const subYt = () => $('sub').textContent = `YouTube${song.dur ? '　' + mmss(song.dur * FPS) : ''}　${song.ref.notes.length ? `音符 ${song.ref.notes.length}` : '音程バー未作成'}`;
const offShow = () => $('offO').textContent = `${(song.off || 0) >= 0 ? '＋' : '－'}${Math.abs(song.off || 0).toFixed(2)}秒`;
function nudge(d) { if (run?.mode === 'cap') return; set.auto = false; song.off = d === 0 ? 0 : +((song.off || 0) + d).toFixed(2); song.synced = true; result = null; applyKey(); judged = new Float32Array(ref.notes.length).fill(NaN); tally = [0, 0]; if (run) run.redo = true; offShow(); lagShow(); keep(); putSong(song); drawResult(); dirty = true; }
const vid = u => (u.trim().match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/) || u.trim().match(/^([\w-]{11})$/))?.[1];
async function ytSong(v, name) { const id = 'y' + v; let s = song?.id === id ? song : await getSong(id); if (!s) { s = { id, yt: v, name: name || 'YouTubeの動画', ref: EMPTY(), voice: 'auto', ly: [], k: 0, off: 0, dur: 0, added: Date.now() }; await putSong(s); } return s; }
async function addYt(url) {
  const v = vid(url); if (!v) { if (/[?&]list=/.test(url)) { $('blIn').value = url; $('ytUrl').value = ''; $('bulk').scrollIntoView(); return addList(url); } busy('YouTubeの動画のURLを貼り付けてください。', 0); return; }
  busy(''); const s = await ytSong(v); $('ytUrl').value = ''; show('sing'); await use(s);
}
async function setRef(r, extra) { Object.assign(song, { ref: r, synced: false, mk: 'file' }, extra); delete song.lag; loadLag(); knobs(); await putSong(song); maker(false); applyKey(); clearVoice(); result = null; drawResult(); offShow(); subYt(); const f = ref.notes[0]; pos = f ? Math.max(0, f.a / FPS - 3) : 0; dirty = true; }
/* ---------- 音程バーを作る ----------
   埋め込み動画の音はページから読めない。そこで
   (1) 動画をスピーカーで流してマイクで聴き取る(iPhoneでも可) (2) PCのタブ共有 (3) 同じ曲のファイル
   のどれかで音を受け取り、メロディーの線だけを残す。 */
/* 読み取りの量。3段階の線を先に作ってあるので、すぐ切り替わる */
const amtShow = () => { $('amtL').hidden = !song?.ref.alts; $('amt').value = song?.ref.lv ?? 1; };
function setAmt(k) { const r = song.ref; if (!r.alts) return; halt(); song.ref = { ...r, f0: r.alts[k], lv: k, ...D.segment(r.alts[k]) }; putSong(song); applyKey(); clearVoice(); result = null; drawResult(); if (song.yt) subYt(); dirty = true; }
const maker = v => { $('maker').hidden = !v; $('mkClose').hidden = !song?.ref.notes.length; mkTime(); };
function mkTime() { const r = +$('mkRate').value, d = song?.dur || 0; $('mkTime').textContent = d ? `約${Math.floor(d / r / 60) ? Math.floor(d / r / 60) + '分' : ''}${String(Math.round(d / r % 60)).padStart(d / r >= 60 ? 2 : 1, '0')}秒` : ''; }
async function refFile(file) {
  const s = song; halt(); show('sing'); try { say('ファイルを読み込んでいます'); let buf; try { buf = await decode(await file.arrayBuffer()); } catch { throw new Error('このファイルは再生できない形式か、配信サービスの保護された曲です。'); }
    s.voice = $('mkVoice').value; const r = await melody(buf, { voice: s.voice, stem: $('isStem').checked }, '歌のメロディーを探しています'); busy(''); if (!r.notes.length) throw new Error('歌のメロディーが見つかりませんでした。'); if (s !== song) return;
    await setRef(r, { off: 0 }); say('音程バーができました。動画と頭がずれていても、最初の採点で歌声から自動で合わせます。');
  } catch (e) { busy(''); say(e.message); }
}
let cap = null; const capMsg = () => batch ? `まとめて作成中（${batch.i + 1}／${batch.q.length}曲目）。画面を開いたまま、静かにして置いておいてください。` : cap?.kind === 'mic' ? `動画の音を聴き取っています。イヤホンを外して音量を上げ、静かにしてお待ちください。バーは少し遅れて出てきます。` : '動画の音を解析しています。このタブは開いたままにします。バーは少し遅れて出てきます。';
const pcm = x => { const q = new Int16Array(x.length); for (let i = 0; i < q.length; i++) q[i] = D.clamp(x[i], -1, 1) * 32767; return q; };
async function listen(kind) {
  epEnd(); say(''); let e; try { e = await hear(kind, PLAIN, true); } catch (x) { closeEar(); session('playback'); say(kind === 'mic' ? micErr(x) : 'タブの共有が許可されませんでした。'); return null; }
  if (!e.st.getAudioTracks().length) { e.st.getTracks().forEach(t => t.stop()); session('playback'); say('音が共有されていません。もう一度押して、共有の画面で「タブの音声も共有する」をオンにしてください。'); return null; }
  return e;
}
async function capture(kind, shared) {
  if (run) halt(); if (!ready()) return; const e = shared ? ear : await listen(kind); if (!e) return;
  const s = song; if (!shared) s.voice = $('mkVoice').value; const from = !shared && ref.notes.length && pos > 3 ? pos : 0, c = cap = { kind, shared: !!shared, rows: [], hz: ctx.sampleRate, song: s, base: song.ref.f0.slice(), alts: song.ref.alts, lv: song.ref.lv, rate: 0, done: 0 };
  e.on = m => { if (run?.mode !== 'cap' || cap !== c || !yt.live) return; const t = songT(m.t); if (t < 0) return; if (yt.rate !== c.rate) { if (c.rows.length > 100) return; c.rate = yt.rate; c.rows = []; c.done = 0; } c.rows.push({ t, l: pcm(m.d), r: kind === 'tab' && m.e ? pcm(m.e) : null }); if ((c.rows.length - c.done) * 1024 / c.hz > 9 && !c.wait) preview(c); };
  if (!shared) e.ended = () => { if (run?.mode === 'cap') stop(); };
  loopOn(false); clearVoice(); result = null; pos = from; $('maker').hidden = true; const me = run = { mode: 'cap', yt: true, from, loop: null, mic: false, begin: 0 }; yt.play(from, +$('mkRate').value); knobs(); say(capMsg()); awake(); scrollTo(0, 0);
  setTimeout(() => { if (run === me && !me.on) say('動画の再生ボタンを押してください。再生が始まると、聴き取りも始まります。'); }, 2500);
}
/* rows[a..b] を1本の音にして解析し、動画の時間軸の線 f に書き込む */
async function lift(c, a, b, fs, label) {
  const R = c.rows.slice(a, b), n = R.length * 1024, buf = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: c.hz }), x = buf.getChannelData(0), y = buf.getChannelData(1);
  // 一時停止などで時刻が飛んだところは、別々に解析する
  const cuts = [0]; for (let i = 1; i < R.length; i++) if (Math.abs(R[i].t - R[i - 1].t - 1024 / c.hz * c.rate) > .25) cuts.push(i); cuts.push(R.length);
  R.forEach((r, i) => { const o = i * 1024, q = r.r || r.l; for (let k = 0; k < 1024; k++) { x[o + k] = r.l[k] / 32768; y[o + k] = q[k] / 32768; } });
  const [L16, R16] = await down16(buf), out = await work('extract', { L: L16, R: R16, sr: 16000, opt: { voice: c.song.voice, alts: fs.length > 1 } }, label && (p => say(`${label} ${Math.round(p * 100)}%`)));
  for (let g = 0; g + 1 < cuts.length; g++) { const i0 = cuts[g], i1 = cuts[g + 1], t0 = D.median(R.slice(i0, i1).map((r, i) => r.t - i * 1024 / c.hz * c.rate)), base = i0 * 1024 / c.hz * FPS, len = (i1 - i0) * 1024 / c.hz * FPS; fs.forEach((f, m) => { const src = fs.length > 1 ? out.alts[m] : out.f0; for (let k = Math.max(0, Math.round(t0 * FPS)); k < f.length; k++) { const j = (k - t0 * FPS) / c.rate; if (j >= len) break; const v = src[Math.round(base + j)]; f[k] = v === undefined ? NaN : v; } }); }
  return out;
}
const blank = (c, base = c.base) => { const n = Math.ceil((c.song.dur || Math.max((c.rows[c.rows.length - 1]?.t || 0) + 1, base.length / FPS)) * FPS), f = new Float32Array(n).fill(NaN); f.set(base.subarray(0, n)); return f; };
function putLine(f, alts) { song.ref = { f0: f, mono: false, ...(alts ? { alts, lv: 1 } : {}), ...D.segment(f) }; song.off = 0; applyKey(); judged = new Float32Array(ref.notes.length).fill(NaN); dirty = true; }
async function preview(c) {
  c.wait = true; try { const a = Math.max(0, c.done - 40), b = c.rows.length; c.view ||= blank(c); if (!c.song.dur && c.view.length < (c.rows[b - 1].t + 1) * FPS) { const f = blank(c); f.set(c.view.subarray(0, f.length)); c.view = f; } await lift(c, a, b, [c.view]); if (cap === c && run?.mode === 'cap') putLine(c.view.slice()); c.done = b; } catch { c.done = c.rows.length; } c.wait = false;
}
async function capDone() {
  const c = cap; cap = null; if (!c || c.song !== song) return; const back = () => { if (c.song === song) { putLine(c.base, c.alts); if (c.alts) { song.ref.lv = c.lv; amtShow(); } maker(true); subYt(); } };
  try {
    let pk = 0; for (const r of c.rows) for (let i = 0; i < r.l.length; i += 8) pk = Math.max(pk, Math.abs(r.l[i])); const sec = c.rows.length * 1024 / c.hz;
    if (sec < 5) throw new Error('短すぎて作れませんでした。5秒以上流してください。');
    if (pk < (c.kind === 'mic' ? 130 : 60)) throw new Error(c.kind === 'mic' ? '動画の音がマイクに届きませんでした。イヤホンを外し、音量を上げて、もう一度試してください。' : 'タブの音がほとんど届きませんでした。共有するタブと「タブの音声も共有する」を確認してください。');
    buttons(true); say('音程バーを仕上げています'); const fs = [0, 1, 2].map(i => blank(c, c.alts?.[i])), out = await lift(c, 0, c.rows.length, fs, '音程バーを仕上げています'); c.rows = []; if (c.song !== song) return; buttons(false); knobs(); if (!out.notes.length) throw new Error('歌のメロディーが見つかりませんでした。音量を上げるか、音楽ファイルから作ってください。');
    putLine(fs[1], fs); song.synced = true; song.mk = c.kind; delete song.lag; loadLag(); knobs(); await putSong(song); clearVoice(); offShow(); subYt(); maker(false); drawResult(); const n = ref.notes[0]; pos = n ? Math.max(0, n.a / FPS - 3) : 0; say('音程バーができました。保存したので、次からは動画を開くとすぐ出ます。'); if (c.shared) batch?.done?.({ ok: true });
  } catch (e) { if (c.song === song) { buttons(false); knobs(); back(); say(e.message); } if (c.shared) batch?.done?.({ ok: false, msg: /届き/.test(e.message) ? '音が届かなかった' : 'メロディーが見つからない', quiet: /届き/.test(e.message) }); }
}
/* ---------- よく聴く曲をまとめて ----------
   list = [{v:動画ID, n:題名, c:再生回数, on:選択, voice, st:'ok'|失敗の理由}] */
let list = load('-bulk', []), batch = null; const keepList = () => save('-bulk', list);
const note = t => { $('blMsg').hidden = !t; $('blMsg').textContent = t || ''; };
async function drawBulk() {
  const made = new Map((await allSongs()).filter(s => s.yt && s.ref.notes.length).map(s => [s.yt, !!s.ref.alts])); for (const x of list) { if (made.get(x.v)) x.st = 'ok'; else if (x.st === 'ok') x.st = ''; x.old = made.get(x.v) === false; }
  $('blList').innerHTML = list.map((x, i) => `<li class="${x.st === 'ok' ? 'ok' : ''}"><input type="checkbox" id="bl${i}" data-i="${i}" ${x.on && x.st !== 'ok' ? 'checked' : ''} ${x.st === 'ok' ? 'disabled' : ''}><label for="bl${i}">${esc(x.n || x.v)}<small>${[x.c > 1 ? `${+x.c}回再生` : '', x.st === 'ok' ? '作成済み' : esc(x.st || (x.old ? '前の方式で作成済み。作り直せます' : ''))].filter(Boolean).join('　')}</small></label><select data-s="${i}" aria-label="歌っている人の声">${[['auto', '混在・不明'], ['male', '男性'], ['female', '女性']].map(o => `<option value="${o[0]}" ${x.voice === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}</select></li>`).join('');
  $('blTools').hidden = !list.length; count();
}
const todo = () => list.filter(x => x.on && x.st !== 'ok');
function count() { const n = todo().length, m = Math.round(n * 4 / +$('blRate').value); $('blGo').textContent = $('blTab').textContent = ''; $('blGo').textContent = n ? `${n}曲をまとめて作る（約${m >= 60 ? Math.floor(m / 60) + '時間' : ''}${m % 60 || m < 60 ? m % 60 + '分' : ''}）` : '曲を選んでください'; $('blTab').textContent = 'このタブの音から作る（PC）'; $('blGo').disabled = $('blTab').disabled = !n; }
$('blList').onchange = e => { const t = e.target; if (t.dataset.i) list[t.dataset.i].on = t.checked; if (t.dataset.s) list[t.dataset.s].voice = t.value; keepList(); count(); };
/* 新しい曲だけ足す。題名と埋め込みの可否はYouTubeの公開情報で確かめる */
async function putIn(items) {
  const have = new Map(list.map(x => [x.v, x])), add = []; for (const x of items) { const h = have.get(x.v); if (h) { h.c = Math.max(h.c || 0, x.c || 0); if (x.n && !h.n) h.n = x.n; } else { const y = { v: x.v, n: x.n || '', c: x.c || 0, on: x.on !== false, voice: 'auto', st: '' }; have.set(x.v, y); add.push(y); } }
  list = [...list, ...add].sort((a, b) => (b.c || 0) - (a.c || 0)).slice(0, 300); keepList(); await drawBulk();
  const q = add.filter(x => list.includes(x)).slice(0, 200); let k = 0; const one = async () => { while (k < q.length) { const x = q[k++]; try { const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + x.v)}`); if (r.ok) x.n = String((await r.json()).title || x.n).slice(0, 200); else if ([400, 401, 403, 404].includes(r.status)) { x.st = r.status === 401 || r.status === 403 ? '埋め込み再生が禁止' : '動画がない'; x.on = false; } } catch { } } };
  await Promise.all([one(), one(), one(), one()]); keepList(); await drawBulk(); return add.length;
}
/* 再生リスト: 公式プレーヤーに読ませて、中の動画IDを受け取る */
async function playlist(id) {
  await yt.api(); const box = $('blBox'); box.hidden = false; box.innerHTML = '<div id="blp"></div>'; let p;
  try { return await new Promise((ok, ng) => { const end = Date.now() + 15000, bad = () => ng(new Error('再生リストを読めませんでした。YouTubeで公開設定を「限定公開」か「公開」にしてください。「高く評価した動画」や「後で見る」は非公開なので読めません。')); p = new YT.Player('blp', { width: '100%', height: 200, playerVars: { listType: 'playlist', list: id, playsinline: 1, origin: location.origin }, events: { onReady: () => { const t = setInterval(() => { const l = p.getPlaylist?.(); if (l?.length) { clearInterval(t); ok([...l]); } else if (Date.now() > end) { clearInterval(t); bad(); } }, 300); } } }); setTimeout(bad, 20000); }); }
  finally { try { p?.destroy(); } catch { } box.hidden = true; box.innerHTML = ''; }
}
async function addList(text) {
  const rows = text.split(/\s+/).filter(Boolean), items = []; if (!rows.length) return; $('blAdd').disabled = true;
  try {
    for (const r of rows) { const l = r.match(/[?&]list=([\w-]{2,64})/)?.[1]; if (l && !/youtu\.be\//.test(r) && !/[?&]v=/.test(r) || l && rows.length === 1) { note('再生リストを読んでいます'); try { (await playlist(l)).forEach(v => /^[\w-]{11}$/.test(v) && items.push({ v })); } catch (e) { if (vid(r)) items.push({ v: vid(r) }); else throw e; } } else if (vid(r)) items.push({ v: vid(r) }); }
    if (!items.length) throw new Error('YouTubeの再生リストか動画のURLを貼り付けてください。'); $('blIn').value = ''; note('題名を調べています'); const n = await putIn(items); note(`${n}曲をリストに入れました。`);
  } catch (e) { note(e.message); } $('blAdd').disabled = false;
}
/* 再生履歴(Google データ エクスポート)。zipのままでも、中のjson/htmlでも読む */
async function unzip(buf) {
  const v = new DataView(buf), u = new Uint8Array(buf), dec = new TextDecoder(); let e = buf.byteLength - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw 0;
  let o = v.getUint32(e + 16, true); const n = v.getUint16(e + 10, true); let best = null;
  for (let i = 0; i < n && v.getUint32(o, true) === 0x02014b50; i++) { const nl = v.getUint16(o + 28, true), name = dec.decode(u.subarray(o + 46, o + 46 + nl)); if (/(watch-history|再生履歴|視聴履歴)\.(json|html)$/i.test(name) && (!best || /json$/i.test(name))) best = { name, m: v.getUint16(o + 10, true), size: v.getUint32(o + 20, true), at: v.getUint32(o + 42, true) }; o += 46 + nl + v.getUint16(o + 30, true) + v.getUint16(o + 32, true); }
  if (!best) throw new Error('このzipに再生履歴が入っていません。書き出すときに「履歴」を選んでください。');
  const s = best.at + 30 + v.getUint16(best.at + 26, true) + v.getUint16(best.at + 28, true), raw = u.subarray(s, s + best.size); return best.m === 0 ? dec.decode(raw) : new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
}
function readHistory(t) {
  const m = new Map(), put = (v, n, ch, music, time) => { if (!v) return; const h = m.get(v) || m.set(v, { v, n: '', c: 0, music: false }).get(v); h.c++; if (n && !/^https?:/.test(n)) h.n ||= n.slice(0, 200); if (music || / - (Topic|トピック)$/.test(ch) || /\bM\/?V\b|music video|official (audio|video)|lyric|the first take|歌ってみた|カラオケ|ライブ|\blive\b|cover|主題歌/i.test(n)) h.music = true; };
  if (/^\s*\[/.test(t)) { for (const r of JSON.parse(t)) { if (!r?.titleUrl || r.details) continue; put(vid(String(r.titleUrl)), String(r.title || '').replace(/^Watched /, '').replace(/\s*を視聴しました$/, ''), String(r.subtitles?.[0]?.name || ''), /Music/.test(r.header)); } }
  else { const plain = x => new DOMParser().parseFromString(x, 'text/html').body.textContent.trim(); for (const b of t.split('class="outer-cell').slice(1)) { if (/Google (広告|Ads)/.test(b)) continue; const a = [...b.matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]; if (a[0]) put(vid(plain(a[0][1])), plain(a[0][2]), a[1] ? plain(a[1][2]) : '', /YouTube Music/.test(b.slice(0, 400))); } }
  return [...m.values()].sort((a, b) => b.music - a.music || b.c - a.c);
}
async function addHistory(f) {
  try { note('再生履歴を読んでいます'); const buf = await f.arrayBuffer(), z = new Uint8Array(buf, 0, 2), t = z[0] === 0x50 && z[1] === 0x4b ? await unzip(buf) : new TextDecoder().decode(buf), all = readHistory(t); if (!all.length) throw 0;
    const pick = [...all.filter(x => x.music && x.c > 1).slice(0, 50), ...all.filter(x => !x.music && x.c > 2).slice(0, 20).map(x => ({ ...x, on: false }))], use = pick.length ? pick : all.filter(x => x.music).slice(0, 30); if (!use.length) throw new Error('くり返し再生した曲が見つかりませんでした。'); note('題名を調べています'); const n = await putIn(use); note(`再生回数の多い${use.length}件から${n}件を入れました。曲ではなさそうな動画は、チェックを外してあります。`);
  } catch (e) { note(e?.message && !(e instanceof SyntaxError) ? e.message : '再生履歴として読めませんでした。書き出したzipか、watch-history.json・watch-history.htmlを選んでください。'); }
}
function abortBatch(msg) { if (!batch) return; batch.stop = true; batch.msg = msg; if (run) halt(); cap = null; batch.done?.({ ok: false, retry: true }); }
async function runBatch(kind) {
  const q = todo(); if (!q.length || batch) return; if (run) halt(); const st = await listen(kind); if (!st) { note($('msg').textContent); say(''); return; }
  const b = batch = { kind, q, i: 0, stop: false, ok: 0, quiet: 0 }; note(''); show('sing'); st.ended = () => abortBatch('音の入力が切れたので止めました。続きから再開できます。');
  for (; b.i < q.length && !b.stop; b.i++) {
    const x = q[b.i], r = await makeOne(b, x); b.done = null; if (r.retry) break; x.st = r.ok ? 'ok' : r.msg; if (!r.ok) x.on = false; else b.ok++; keepList();
    b.quiet = r.quiet ? b.quiet + 1 : 0; if (b.quiet >= 2) { q.slice(b.i - 1, b.i + 1).forEach(y => { y.on = true; }); b.msg = r.msg === '再生が始まらない' ? '動画が自動で始まらないので止めました。もう一度押し、始まらなければ動画の再生ボタンを押してください。' : '2曲続けて音が届きませんでした。イヤホンを外し、音量を上げて、もう一度押してください。'; break; }
  }
  if (run) halt(); batch = null; cap = null; closeEar(); keepList(); knobs(); say(''); const left = todo().length, ng = q.filter(x => x.st && x.st !== 'ok' && !x.on).length;
  if (!$('sing').hidden) show('songs'); $('bulk').scrollIntoView(); note(`${b.msg || '終わりました。'} ${b.ok}曲できました。${ng ? `${ng}曲は作れませんでした（理由はリストに出ています）。` : ''}${left ? `残り${left}曲。` : ''}`);
}
async function makeOne(b, x) {
  const s = await ytSong(x.v, x.n); if (s.ref.notes.length && s.ref.alts) return { ok: true }; s.voice = x.voice; let timer = 0;
  const done = new Promise(r => b.done = r); await use(s); if (b.stop) return { ok: false, retry: true }; if (yt.err) return { ok: false, msg: [101, 150].includes(yt.err) ? '埋め込み再生が禁止' : '再生できない動画' }; if (!yt.ok) return { ok: false, retry: !(b.msg = 'YouTubeに接続できないので止めました。') };
  await capture(b.kind, true); const t0 = Date.now(); let on = false;
  timer = setInterval(() => { if (run?.on) on = true; const long = song === s && s.dur > 900, stuck = !on && Date.now() - t0 > 150000; if (long || stuck) { if (run) halt(); cap = null; b.done?.({ ok: false, msg: long ? '15分より長い' : '再生が始まらない', quiet: !long }); } }, 1000);
  const r = await done; clearInterval(timer); return r;
}
$('blForm').onsubmit = e => { e.preventDefault(); addList($('blIn').value); }; $('blFile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) addHistory(f); };
$('blGo').onclick = () => runBatch('mic'); $('blTab').onclick = () => runBatch('tab'); $('blAll').onclick = () => { const v = !todo().length; for (const x of list) if (x.st !== 'ok') x.on = v; keepList(); drawBulk(); };
$('blClear').onclick = e => { const b = e.currentTarget; if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = '本当に空にする'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'リストを空にする'; }, 3000); return; } delete b.dataset.sure; b.textContent = 'リストを空にする'; list = []; keepList(); drawBulk(); note('リストを空にしました。作った音程バーは残っています。'); };
$('blRate').onchange = e => { set.rate = $('mkRate').value = e.target.value; keep(); mkTime(); count(); };

/* 音程バーのデータの受け渡し(ほかの端末で使う) */
$('exp').onclick = () => { const s = song, o = { app: 'utasuji', v: 1, yt: s.yt, name: s.name, off: s.off || 0, synced: !!s.synced, dur: s.dur, voice: s.voice, ly: s.ly, f0: Array.from(s.ref.f0, x => x === x ? Math.round(x * 20) : 0) }, a = document.createElement('a'); if (!s.ref.notes.length) { busy('書き出す音程バーがまだありません。', 0); return; } a.href = URL.createObjectURL(new Blob([JSON.stringify(o)], { type: 'application/json' })); a.download = `utasuji-${s.yt}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
$('imp').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try {
  const o = JSON.parse(await f.text()); if (o.app !== 'utasuji' || !/^[\w-]{11}$/.test(o.yt) || !Array.isArray(o.f0) || o.f0.length > 4e5) throw 0; const f0 = Float32Array.from(o.f0, x => x > 0 && x < 2600 ? x / 20 : NaN), num = (x, d) => Number.isFinite(x) ? x : d;
  const s = { id: 'y' + o.yt, yt: o.yt, name: String(o.name).slice(0, 200), ref: { f0, mono: false, ...D.segment(f0) }, voice: ['male', 'female'].includes(o.voice) ? o.voice : 'auto', ly: lyParse(lyText((Array.isArray(o.ly) ? o.ly : []).map(l => ({ t: Number.isFinite(l?.t) ? l.t : null, s: String(l?.s ?? '') })))), k: 0, off: num(o.off, 0), synced: !!o.synced, dur: num(o.dur, 0), added: Date.now() };
  mem.delete(s.id); await putSong(s); busy(''); show('sing'); await use(s); } catch { busy('うたすじの音程バーのデータではないようです。', 0); } };
$('ytForm').onsubmit = e => { e.preventDefault(); addYt($('ytUrl').value); }; $('ytRef').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) refFile(f); }; $('copyYt').onclick = async e => { const b = e.currentTarget; try { await navigator.clipboard.writeText('https://m.youtube.com/'); b.textContent = 'コピーしました'; } catch { b.textContent = 'コピーできません。入力してください'; } setTimeout(() => b.textContent = 'アドレスをコピー', 2500); };
$('micTry').onclick = tryMic; $('epGo').onclick = epGo; $('epAct').onclick = e => { const k = e.target.closest('[data-ep]')?.dataset.ep, me = ep; if (!k || !me) return; if (k === 'quit') epEnd('やめました。'); else if (k === 'again') chime(); else if (k === 'no') epNext(me); else epVoice(me); };
$('micSel').onchange = e => { set.mic = e.target.value || null; keep(); }; micShow(); $('lagGo').onclick = () => { if (run || batch) { $('lagOut').textContent = '歌い終わってから押してください。'; return; } const n = raw.p.reduce((a, x) => a + (x === x), 0), r = n < 300 ? null : measure(); $('lagOut').textContent = r ? `声のズレは ${sec(r.total)} でした。${r.moved ? `音程バーを ${sec(Math.round(r.moved * 1000))} 動かし、マイクの遅れを ${sec(r.ms)} にしました。` : 'この値に合わせました。'}` : n < 300 ? '測れる歌がまだありません。「うたって採点」か「マイクで練習」で30秒ほど歌ってから押してください。' : 'はっきり測れませんでした。音程の動きが大きいサビを、30秒ほど歌ってから押してください。'; }; $('mkMic').onclick = () => capture('mic'); $('mkTab').onclick = () => capture('tab'); $('mkClose').onclick = () => maker(false); $('mkAgain').onclick = () => { show('sing'); maker(true); $('maker').scrollIntoView({ block: 'center' }); };
$('mkRate').value = $('blRate').value = set.rate || '1'; $('mkRate').onchange = e => { set.rate = $('blRate').value = e.target.value; keep(); mkTime(); }; $('amt').onchange = e => setAmt(+e.target.value);
for (const b of document.querySelectorAll('[data-off]')) b.onclick = () => nudge(+b.dataset.off);
$('ytForm').hidden = $('impL').hidden = $('bulk').hidden = !yt.can; $('ytNo').hidden = yt.can; $('blTab').hidden = $('mkTab').hidden = !(navigator.mediaDevices?.getDisplayMedia && /Chrome|Edg/.test(navigator.userAgent) && !/Mobile|Android/.test(navigator.userAgent));

/* ---------- 譜面 ---------- */
let dirty = true, vbDirty = true, col = {}, shown = 0, callAt = 0;
function colors() { const s = getComputedStyle(document.documentElement), p = document.createElement('i'); document.body.append(p); for (const k of ['red', 'bg', 'ink', 'soft', 'line', 'pale', 'blue', 'bar', 'off', 'gold']) { p.style.color = `var(--${k})`; col[k] = getComputedStyle(p).color; } p.remove(); dirty = vbDirty = true; }
function fit(c) { const r = Math.min(3, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight; if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); } const x = c.getContext('2d'); x.setTransform(r, 0, 0, r, 0, 0); x.clearRect(0, 0, w, h); return [x, w, h]; }
const near = (u, j) => { let t = ref.f0[j]; if (t !== t || t === undefined) { t = null; for (let k = 1; k < 80 && t === null; k++) { if (ref.f0[j - k] === ref.f0[j - k] && ref.f0[j - k] !== undefined) t = ref.f0[j - k]; else if (ref.f0[j + k] === ref.f0[j + k] && ref.f0[j + k] !== undefined) t = ref.f0[j + k]; } if (t === null) t = (range[0] + range[1]) / 2; } return u - 12 * Math.round((u - t) / 12); };
const noteAtF = j => { const N = ref.notes; let a = 0, b = N.length - 1; while (a <= b) { const m = a + b >> 1; if (N[m].b <= j) a = m + 1; else if (N[m].a > j) b = m - 1; else return m; } return -1; };
const pxs = w => w / (w < 560 ? 5.5 : w < 900 ? 8 : 10);
function drawRoll(t) {
  const [x, w, h] = fit($('roll')), S = pxs(w), nowX = w * .36, f = t * FPS, [lo, hi] = range, Y = m => h - 14 - (m - lo) / (hi - lo) * (h - 34), X = j => nowX + (j - f) / FPS * S, row = (h - 34) / (hi - lo), tol = +set.tol;
  x.font = '700 13px "Zen Kaku Gothic New",sans-serif'; x.textBaseline = 'middle';
  for (let m = Math.ceil(lo); m <= hi; m++) { const n = m % 12; if ([0, 2, 4, 5, 7, 9, 11].includes(n)) { x.fillStyle = col.line; x.fillRect(0, Y(m), w, n === 0 ? 2 : 1); } }
  if (loop) { x.fillStyle = col.pale; x.fillRect(X(loop[0] * FPS), 0, (loop[1] - loop[0]) * S, h); }
  const j0 = Math.max(0, Math.floor(f - nowX / S * FPS)), j1 = Math.ceil(f + (w - nowX) / S * FPS), bh = Math.max(7, Math.min(20, row * .9));
  for (let i = 0; i < ref.notes.length; i++) { const n = ref.notes[i]; if (n.b < j0) continue; if (n.a > j1) break; const a = X(n.a), W = Math.max(4, X(n.b) - a - 1.5), y = Y(n.p) - bh / 2; x.fillStyle = col.bar; x.beginPath(); x.roundRect ? x.roundRect(a, y, W, bh, 3) : x.rect(a, y, W, bh); x.fill(); if (judged[i] >= .85) { x.strokeStyle = col.blue; x.lineWidth = 2; x.stroke(); } }
  x.lineWidth = 4; x.lineJoin = x.lineCap = 'round'; let pv = null, c0 = null; const lim = run ? f - set.lag / 10 + 3 : 1e9;
  const flush = () => { if (c0) x.stroke(); c0 = null; };
  for (let j = j0; j < Math.min(j1, line.length); j++) {
    const u = line[j]; if (u !== u || (run && j > lim && run.mode !== 'review')) { flush(); pv = null; continue; }
    const p = near(u, j), i = noteAtF(j), e = i < 0 ? 9 : Math.abs(D.fold(u - ref.notes[i].p)), c = i < 0 ? col.soft : e <= .2 ? col.gold : e <= tol ? col.blue : col.off, X1 = X(j), Y1 = Y(D.clamp(p, lo - .5, hi + .5));
    if (c !== c0) { flush(); x.strokeStyle = c; x.beginPath(); if (pv && Math.abs(pv[2] - p) < 5) x.moveTo(pv[0], pv[1]); else x.moveTo(X1, Y1); c0 = c; } else if (pv && Math.abs(pv[2] - p) >= 5) x.moveTo(X1, Y1);
    x.lineTo(X1, Y1); pv = [X1, Y1, p];
  } flush();
  if (result) { x.fillStyle = col.ink; let end = [-99, -99]; for (const q of result.tech) { if (q.b < j0 || q.a > j1) continue; const a = X(q.a), l = TECH[q.k][0], r = a > end[0] ? 0 : 1; if (a < end[r]) continue; x.fillText(l, a, 10 + r * 16); end[r] = a + x.measureText(l).width + 8; } }
  x.fillStyle = col.red; x.fillRect(nowX - 1, 0, 3, h);
  for (let m = Math.ceil(lo); m <= hi; m++) { const n = m % 12; if (n === 0 || n === 7 || (row > 13 && n === 4)) { const s = noteName(m), W = x.measureText(s).width + 8; x.fillStyle = col.bg; x.fillRect(0, Y(m) - 9, W + 4, 18); x.fillStyle = col.soft; x.fillText(s, 6, Y(m) + 1); } }
  if (run?.mic && performance.now() - last.at < 180) { const j = Math.max(0, Math.round(f - set.lag / 10)); x.fillStyle = col.ink; x.beginPath(); x.arc(X(j), Y(D.clamp(near(last.p, j), lo - .5, hi + .5)), 7, 0, 7); x.fill(); }
}
function drawMap(t) {
  const [x, w, h] = fit($('map')), n = (song.dur || 600) * FPS, [lo, hi] = range;
  if (loop) { x.fillStyle = col.bar; x.fillRect(loop[0] * FPS / n * w, 0, Math.max(3, (loop[1] - loop[0]) * FPS / n * w), h); }
  ref.notes.forEach((o, i) => { x.fillStyle = judged[i] === judged[i] ? judged[i] >= .6 ? col.blue : col.off : col.soft; x.fillRect(o.a / n * w, h - 6 - D.clamp((o.p - lo) / (hi - lo), 0, 1) * (h - 14), Math.max(1.5, (o.b - o.a) / n * w), 3); });
  x.fillStyle = col.red; x.fillRect(t / (song.dur || 600) * w - 1, 0, 3, h);
}
function readout(t) {
  const f = Math.round(t * FPS - (run?.mic ? set.lag / 10 : 0)), i = noteAtF(f), fresh = run?.mic && performance.now() - last.at < 180;
  $('refNote').textContent = i >= 0 && run ? noteName(ref.notes[i].p) : '－'; $('nowNote').textContent = fresh ? noteName(last.p) : '－';
  const d = fresh && i >= 0 ? Math.round(D.fold(last.p - ref.notes[i].p) * 100) : null; $('cents').textContent = d === null ? '－' : Math.abs(d) <= 10 ? 'ぴたり' : (d > 0 ? '＋' : '－') + Math.abs(d);
  $('rate').textContent = result ? Math.round(result.hit) + '%' : tally[1] ? Math.round(tally[0] / tally[1] * 100) + '%' : '－';
}
function live(t) {
  const f = t * FPS - set.lag / 10 - 8;
  if (run.loop && f < run.prev - 50) { judged.fill(NaN); tally = [0, 0]; for (let j = Math.round(run.loop[0] * FPS); j < run.loop[1] * FPS; j++) if (j > f + 20) line[j] = NaN; } run.prev = f;
  const redo = run.redo; run.redo = false;
  for (let i = 0; i < ref.notes.length; i++) { const n = ref.notes[i]; if (n.b > f) break; if (judged[i] === judged[i] || n.a < run.begin - 5 && !run.loop || n.b < f - 100 && !redo) continue;
    const r = D.judge(n, line, +set.tol); judged[i] = r.r; if (r.v < .15) { judged[i] = NaN; continue; } tally[0] += r.r * r.len; tally[1] += r.len;
    if (n.b > f - 100 && r.len > 22 && performance.now() - callAt > 500) { callAt = performance.now(); const c = $('call'); c.textContent = r.r >= .85 ? 'ぴったり' : r.r >= .5 ? 'おしい' : r.dev > 0 ? '高い' : '低い'; c.style.color = r.r >= .5 ? 'var(--good)' : 'var(--off)'; c.className = ''; void c.offsetWidth; c.className = 'on'; } }
  if (set.auto && !run.loop && ctx.currentTime - run.lagAt > 5 && tally[1] > 350 && !(song.yt && !song.synced)) { run.lagAt = ctx.currentTime; const to = Math.min(ref.f0.length, Math.round(f)), l = D.findLag(raw.p, ref.f0, Math.max(run.begin, to - 3000), to); if (l !== null && Math.abs(l * 10 - set.lag) > 20) { relag(l * 10); judged.fill(NaN); tally = [0, 0]; run.redo = true; } }
}
function tick() {
  if (run?.yt) yt.clock(); if (song && !$('sing').hidden && (run || dirty)) { const t = now(), dur = song.dur || 600; if (run?.mic && !run.ending && (!run.yt || yt.live)) live(t); drawRoll(t); drawMap(t); readout(t); drawLyric(); if (run && !dragging) $('seek').value = t / dur * 1000; if (!run) { dirty = false; $('seek').value = pos / dur * 1000; } $('seek').setAttribute('aria-valuetext', mmss(t * FPS)); }
  if (!$('vib').hidden) vbTick();
  requestAnimationFrame(tick);
}

/* ---------- ビブラートの練習 ----------
   1本ごとに v=歌い始め, w=ゆらし始め, b=終わり(秒)。声の線は、その音のバーを0としたセントで描く */
const VB = set.vib = { r: 3, d: 50, how: 'auto', p: 57, a: 57, ...set.vib }; let vbView = null, vbT = 0, vbBusy = false, vbLog = load('-vib', []);
const vbLong = () => ref.notes.filter(n => n.b - n.a >= 80).sort((a, b) => (b.b - b.a) - (a.b - a.a)).slice(0, 6).sort((a, b) => a.a - b.a);
function vbKnobs() {
  const L = vbLong(), o = $('vbHow').options[2]; o.disabled = !L.length; o.textContent = L.length ? 'いまの曲の長い音' : 'いまの曲（長い音なし）'; if (!L.length && VB.how === 'song') VB.how = 'auto';
  $('vbRate').value = VB.r; $('vbDep').value = VB.d; $('vbHow').value = VB.how; $('vbKey').hidden = VB.how !== 'fix'; $('vbP').textContent = noteName(VB.p);
  $('vbSub').textContent = VB.how === 'song' ? `${song.name}　長い音だけ` : VB.how === 'fix' ? `${noteName(VB.p)}の高さで` : 'まっすぐ伸ばしてから、ゆらします';
  $('vbGo').textContent = vb?.sing ? '練習を止める' : '練習をはじめる'; $('vbEx').textContent = vb && !vb.sing ? 'お手本を止める' : 'お手本を聴く'; $('vbGo').disabled = !!vb && !vb.sing; $('vbEx').disabled = !!vb?.sing; $('vbZero').disabled = !!vb || !vbView; for (const i of ['vbRate', 'vbDep', 'vbHow', 'vbDn', 'vbUp']) $(i).disabled = !!vb; vbDirty = true;
}
function vbShow() { vbKnobs(); }
function vbPlan(sing) {
  const L = VB.how === 'song' ? vbLong().map(n => ({ p: n.p, len: D.clamp((n.b - n.a) / FPS, 3, 6), at: mmss(n.a) })) : Array.from({ length: 4 }, () => ({ p: VB.how === 'fix' ? VB.p : VB.a, len: 5.2 })), I = []; let t = 2.2;
  for (const n of sing ? L : L.slice(0, 1)) { I.push({ p: n.p, at: n.at, v: t, w: t + Math.min(1.2, n.len * .3), b: t + n.len, set: VB.how !== 'auto' || !sing }); t += n.len + 1.9; } return I;
}
/* 案内の音(歌う前だけ鳴らす)と、お手本の声 */
function vbSound(s) {
  try { s.out?.disconnect(); } catch { } s.ctx = ctx; s.out = ctx.createGain(); s.out.gain.value = (set.vol / 100) ** 1.6 * .3; s.out.connect(ctx.destination);
  const tone = (p, a, b, wave) => { if (s.t0 + a < ctx.currentTime) return; const o = ctx.createOscillator(), f = ctx.createBiquadFilter(), e = ctx.createGain(); o.type = 'sawtooth'; o.frequency.value = D.m2hz(p); f.type = 'lowpass'; f.frequency.value = 1300; e.gain.setValueAtTime(0, s.t0 + a); e.gain.linearRampToValueAtTime(1, s.t0 + a + .05); e.gain.setValueAtTime(1, s.t0 + b - .1); e.gain.linearRampToValueAtTime(0, s.t0 + b); o.connect(f).connect(e).connect(s.out); o.start(s.t0 + a); o.stop(s.t0 + b);
    if (wave) { const l = ctx.createOscillator(), d = ctx.createGain(); l.frequency.value = s.r; d.gain.setValueAtTime(0, s.t0 + wave); d.gain.linearRampToValueAtTime(s.d, s.t0 + wave + .3); l.connect(d).connect(o.detune); l.start(s.t0 + wave); l.stop(s.t0 + b); } };
  for (const n of s.I) if (!s.sing) tone(n.p, n.v, n.b, n.w); else if (n.set) tone(n.p, n.v - 1.5, n.v - .4);
}
const vbGuide = (s, n, t) => t < n.w ? 0 : s.d * Math.min(1, (t - n.w) / .3) * Math.sin(2 * Math.PI * s.r * (t - n.w));
async function vbStart(sing) {
  if (vb) { vbStop(); return; } if (vbBusy || batch || starting) return; vbBusy = true; halt(); $('vbMsg').hidden = true; audio(); let e = null;
  try {
    if (sing) { try { e = await hear('mic', { ...PLAIN, channelCount: 1 }, false, set.mic); } catch (x) { closeEar(); session('playback'); $('vbMsg').hidden = false; $('vbMsg').textContent = micErr(x); return; } } else session('playback');
    if ($('vib').hidden || document.hidden) { if (ear === e) closeEar(); return; }
    const I = vbPlan(sing), end = I[I.length - 1].b + .5, n = Math.ceil(end * FPS) + 50, s = vb = { sing, I, end, r: +VB.r, d: +VB.d, how: VB.how, t0: ctx.currentTime + .1, y: new Float32Array(n).fill(NaN), db: new Float32Array(n).fill(-120), good: new Uint8Array(n), lag: Math.round((set.hand?.file ?? 120) / 10), at: 0, now: null };
    vbView = s; $('vbOut').innerHTML = ''; vbSound(s); if (!sing) for (const o of I) for (let j = Math.ceil(o.v * FPS); j < o.b * FPS; j++) { s.y[j] = o.p + vbGuide(s, o, j / FPS) / 100; s.db[j] = -18; if (j > o.w * FPS + 30) s.good[j] = 1; }
    if (e) { e.on = m => vbHeard(s, m.d, m.t); e.ended = () => vbStop(); } navigator.wakeLock?.request('screen').then(w => { if (vb === s) s.wake = w; else w.release(); }).catch(() => { }); vbKnobs();
  } finally { vbBusy = false; }
}
function vbHeard(s, d, t) {
  if (vb !== s) return; if (!s.trk) s.trk = new D.Tracker(ctx.sampleRate, (i, p, db) => {
    const j = i - Math.round(s.t0 * FPS) - s.lag; if (j < 0 || j >= s.y.length) return; const n = s.I.find(o => j >= (o.v - .1) * FPS && j < (o.b + .2) * FPS); if (!n) return; s.y[j] = p; s.db[j] = db; if (p === p) s.last = { p, at: performance.now() };
    /* 高さを決めていないときは、まっすぐ伸ばした声の高さにバーを合わせる */
    if (!n.set && p === p) { (n.got ||= []).push(p); if (n.got.length >= 25) { n.p = D.median(n.got); n.seen = true; if (j > (n.w - .1) * FPS || n.got.length > 110) { n.set = true; VB.a = Math.round(n.p); for (const o of s.I) if (o.v > n.v) o.p = n.p; } } }
  });
  s.trk.push(d, t);
}
const vbMark = (s, w) => ({ r: 100 - D.clamp((Math.abs(w.rate / s.r - 1) - .1) / .4, 0, 1) * 100, d: D.clamp((w.depth / s.d - .3) / .5, 0, 1) * 100 - D.clamp((w.depth / s.d - 1.6) / 1.4, 0, 1) * 100 });
function vbLive(s, t) {
  const n = s.I.find(o => t < o.b + .15) || s.I[s.I.length - 1], j = Math.round(t * FPS) - (s.sing ? s.lag + 4 : 0), a = Math.max(Math.round(n.w * FPS), j - 110), w = j > a + 45 ? D.swing(s.y, a, j) : null, ok = w?.rate && w.on > .55, H = $('vbHint'); let h = '', good = false;
  if (t < n.v) h = `${n.at ? n.at + 'の音　' : ''}あと${Math.ceil(n.v - t)}秒`; else if (t < n.w) h = 'まっすぐ'; else if (j < n.w * FPS + 80) h = 'ゆらす'; else if (!ok) h = 'もっと、ゆらす';
  else { const m = vbMark(s, w), q = w.rate / s.r, z = w.depth / s.d; if (m.r < 70) h = q < 1 ? 'もっと速く' : 'もっとゆっくり'; else if (m.d < 70) h = z < 1 ? 'もっと大きく' : 'もう少し小さく'; else if (w.reg < 60) h = '同じ幅でゆらす'; else { h = 'いい感じ'; good = true; } if (good) for (let k = Math.max(a, j - 25); k <= j; k++) s.good[k] = 1; }
  if (!s.sing && t >= n.v) h = t < n.w ? 'まっすぐ' : 'ゆらす'; H.textContent = h; H.style.color = good ? col.gold : col.ink;
  $('vbR').textContent = ok ? w.rate.toFixed(1) + '回' : '－'; $('vbD').textContent = ok ? '±' + Math.round(w.depth) : '－'; $('vbQ').textContent = ok ? Math.round(w.reg) + '%' : '－'; $('vbN').textContent = !s.sing && t >= n.v && t < n.b ? noteName(n.p) : s.last && performance.now() - s.last.at < 200 ? noteName(s.last.p) : '－';
}
function vbStop(quiet) {
  const s = vb; if (!s) return; $('vbMsg').hidden = true; vb = null; try { s.out.gain.value = 0; s.out.disconnect(); } catch { } if (s.sing) closeEar(); s.wake?.release?.().catch(() => { }); $('vbHint').textContent = ''; for (const i of ['vbR', 'vbD', 'vbQ', 'vbN']) $(i).textContent = '－';
  keep(); const t = Math.min(s.now || 0, s.end); vbT = t; if (s.sing) vbDone(s, t); vbKnobs(); if (quiet) $('vbMsg').hidden = true;
}
function vbDone(s, t) {
  const R = s.I.filter(n => n.b <= t + .05).map(n => { const w = D.swing(s.y, Math.round((n.w + .15) * FPS), Math.round(n.b * FPS)), m = vbMark(s, w), sung = s.y.slice(Math.round(n.v * FPS), Math.round(n.b * FPS)).filter(x => x === x).length > 40; return { n, w, m, sung, pt: w.rate ? Math.round(Math.min(1, w.on / .75) * (.3 * m.r + .35 * m.d + .35 * w.reg)) : 0 }; }); if (!R.length) return;
  if (!R.some(r => r.sung)) { $('vbMsg').hidden = false; $('vbMsg').textContent = '声が届きませんでした。「うたう」画面の「マイクを試す」で、マイクを確認してください。'; return; }
  const V = R.filter(r => r.w.rate), avg = f => V.length ? D.mean(V.map(f)) : 0, pt = Math.round(D.mean(R.map(r => r.pt))), same = vbLog.filter(l => l.r === s.r && l.d === s.d), top = Math.max(0, ...same.map(l => l.pt));
  const q = avg(r => r.w.rate) / s.r, z = avg(r => r.w.depth) / s.d, on = avg(r => r.w.on), A = [];
  if (V.length < R.length / 2) A.push('まだ、ゆれがはっきり出ていません。「1秒に3回」と「深い」を選び、ゆっくり大きく上下させてください。');
  else {
    if (avg(r => r.m.r) < 75) A.push(q < 1 ? `お手本より遅めです。波の間隔を少し詰めてください。${s.r > 3 ? '難しければ、速さを1つ下げてください。' : ''}` : 'お手本より速めです。1つずつの波を、ゆったり動かしてください。');
    if (avg(r => r.m.d) < 75) A.push(z < 1 ? 'ゆれが浅めです。バーから上下へ、もう少し大きく離してください。' : 'ゆれが大きすぎます。バーの近くで動かしてください。');
    if (avg(r => r.w.reg) < 70) A.push('波の幅や間隔がばらついています。息を一定に出しながら、同じ幅を保ってください。'); if (on < .7) A.push('途中でゆれが止まっています。バーの終わりまで続けてください。');
    if (!A.length) A.push(s.r < 5 ? `よくそろっています。次は「1秒に${s.r + 1}回」に上げてみてください。` : 'よくそろっています。「いまの曲の長い音」で、歌の中でも試してください。');
  }
  $('vbOut').innerHTML = `<h3>今回の練習</h3><p class="big">${pt}点</p><p>${same.length ? `同じ設定の前回は${same[0].pt}点、これまでの最高は${top}点` : 'この設定では初めての記録です'}</p>${A.map(a => `<p>${esc(a)}</p>`).join('')}<table><thead><tr><th>回</th><th>速さ</th><th>深さ</th><th>そろい</th><th>点</th></tr></thead><tbody>${R.map((r, i) => `<tr><td><button type="button" data-vb="${i}" aria-label="${i + 1}回目の波形を見る">${r.n.at || i + 1 + '回目'}</button></td>${r.w.rate ? `<td>${r.w.rate.toFixed(1)}回</td><td>±${Math.round(r.w.depth)}</td><td>${Math.round(r.w.reg)}%</td>` : '<td>－</td><td>－</td><td>－</td>'}<td>${r.pt}</td></tr>`).join('')}</tbody></table><p>回のボタンを押すと、その波形へ移ります。波形は指で左右に動かせます。</p>`;
  vbLog.unshift({ at: Date.now(), r: s.r, d: s.d, pt, rate: +avg(r => r.w.rate).toFixed(2), depth: Math.round(avg(r => r.w.depth)), reg: Math.round(avg(r => r.w.reg)) }); vbLog = vbLog.slice(0, 200); save('-vib', vbLog);
}
function vbTick() {
  const s = vb; if (s) {
    if (s.ctx !== ctx) { s.t0 = ctx.currentTime - (s.now || 0); s.trk = null; vbSound(s); }   // 音の処理が作り直されたら、続きの時刻から合わせ直す
    const t = s.now = ctx.currentTime - s.t0; if (t >= s.end) { vbStop(); return; } if (performance.now() - s.at > 90) { s.at = performance.now(); vbLive(s, t); } vbDraw(s, t);
  } else if (vbDirty) { vbDirty = false; vbDraw(vbView, vbT); }
}
const vbPx = w => w / (w < 560 ? 3.6 : w < 900 ? 5.5 : 7);
function vbDraw(s, t) {
  const [x, w, h] = fit($('wave')), S = vbPx(w), nowX = w * .62, top = 44, bot = 42, mid = top + (h - top - bot) / 2, k = (h - top - bot) / 400, Y = c => mid - D.clamp(c, -205, 205) * k, X = q => nowX + (q - t) * S;
  s ||= { I: vbPlan(true), y: [], db: [], good: [], r: +VB.r, d: +VB.d, idle: true }; if (s.idle) { s.I = s.I.map(n => ({ ...n, seen: true })); t = s.I[0].v + 1.4; }
  x.font = '700 13px "Zen Kaku Gothic New",sans-serif'; x.textBaseline = 'middle'; x.lineJoin = x.lineCap = 'round';
  for (const c of [-200, -100, 0, 100, 200]) { x.fillStyle = col.line; x.fillRect(0, Y(c), w, c ? 1 : 2); }
  for (const n of s.I) {
    const a = X(n.v), b = X(n.b), v = X(n.w); if (b < -20 || a > w + 20) continue;
    x.fillStyle = col.pale; x.fillRect(v, Y(s.d), b - v, Y(-s.d) - Y(s.d)); x.fillStyle = col.bar; x.beginPath(); x.roundRect ? x.roundRect(a, mid - 9, b - a, 18, 5) : x.rect(a, mid - 9, b - a, 18); x.fill();
    x.setLineDash([7, 7]); x.lineWidth = 2.5; x.strokeStyle = col.soft; x.beginPath(); x.moveTo(a, mid); for (let q = Math.max(a, -5); q <= Math.min(b, w + 5); q += 2) { const c = Y(vbGuide(s, n, t + (q - nowX) / S)); q <= Math.max(a, -5) ? x.moveTo(q, c) : x.lineTo(q, c); } x.stroke(); x.setLineDash([]);
    x.fillStyle = col.soft; x.fillRect(v - .5, top, 1, h - top - bot); x.fillText('まっすぐ', a + 4, Y(-185)); x.fillText('ゆらす', v + 6, Y(-185)); if (n.set || n.seen) x.fillText(noteName(n.p), a + 4, Y(185));
    /* 声の線 */
    let pv = null, c0 = null; const j0 = Math.max(0, Math.floor((n.v - .1) * FPS), Math.floor((t - nowX / S) * FPS)), j1 = Math.min(s.y.length, (n.b + .2) * FPS, (t + (vb === s ? 0 : (w - nowX) / S)) * FPS); x.lineWidth = 4;
    if (n.set || n.seen) for (let j = j0; j < j1; j++) { const u = s.y[j]; if (u !== u) { if (c0) x.stroke(); c0 = pv = null; continue; } const d = D.fold(u - n.p) * 100, lim = j < (n.w - .15) * FPS ? 40 : s.d + 50, c = s.good[j] ? col.gold : Math.abs(d) <= lim ? col.blue : col.off, X1 = X(j / FPS), Y1 = Y(d), jump = pv && Math.abs(pv[2] - d) > 500; if (c !== c0) { if (c0) x.stroke(); x.strokeStyle = c; x.beginPath(); pv && !jump ? x.moveTo(pv[0], pv[1]) : x.moveTo(X1, Y1); c0 = c; } else if (jump) x.moveTo(X1, Y1); x.lineTo(X1, Y1); pv = [X1, Y1, d]; } if (c0) x.stroke();
  }
  /* 声の大きさの波形 */
  x.fillStyle = col.blue; const base = h - bot / 2; for (let q = 0; q < w; q += 4) { const j = Math.round((t + (q - nowX) / S) * FPS); if (j < 0 || j >= s.db.length || vb === s && q > nowX) continue; const v = D.clamp((s.db[j] + 55) / 45, 0, 1) * (bot / 2 - 4); if (v > .5) x.fillRect(q, base - v, 2.5, v * 2); }
  x.fillStyle = col.line; x.fillRect(0, h - bot, w, 1);
  if (!s.idle && vb === s) { x.fillStyle = col.red; x.fillRect(nowX - 1, top - 4, 3, h - top + 4); const j = Math.round(t * FPS) - s.lag; let n = null; if (s.sing && s.last && performance.now() - s.last.at < 180 && (n = s.I.find(o => j / FPS > o.v - .1 && j / FPS < o.b + .2)) && (n.set || n.seen)) { x.fillStyle = col.ink; x.beginPath(); x.arc(X(j / FPS), Y(D.fold(s.last.p - n.p) * 100), 6, 0, 7); x.fill(); } }
  for (const [c, l] of [[100, '＋100'], [0, '0'], [-100, '－100']]) { const W = x.measureText(l).width + 8; x.textAlign = 'right'; x.fillStyle = col.bg; x.fillRect(w - W, Y(c) - 9, W, 18); x.fillStyle = col.soft; x.fillText(l, w - 4, Y(c) + 1); x.textAlign = 'left'; }
}
$('vbGo').onclick = () => vbStart(true); $('vbEx').onclick = () => vbStart(false); $('vbZero').onclick = () => { vbView = null; $('vbOut').innerHTML = ''; $('vbMsg').hidden = true; vbKnobs(); };
for (const [i, k] of [['vbRate', 'r'], ['vbDep', 'd'], ['vbHow', 'how']]) $(i).onchange = e => { VB[k] = k === 'how' ? e.target.value : +e.target.value; vbView = null; $('vbOut').innerHTML = ''; keep(); vbKnobs(); };
for (const [i, d] of [['vbUp', 1], ['vbDn', -1]]) $(i).onclick = () => { VB.p = D.clamp(VB.p + d, 40, 84); vbView = null; $('vbOut').innerHTML = ''; keep(); vbKnobs(); };
$('vbOut').onclick = e => { const b = e.target.closest('[data-vb]'); if (!b || vb || !vbView) return; const n = vbView.I[+b.dataset.vb]; vbT = n.w + 1.2; vbDirty = true; $('wave').scrollIntoView({ block: 'nearest' }); };
let vbDrag = null; $('wave').onpointerdown = e => { if (vb || !vbView) return; vbDrag = { x: e.clientX, t: vbT }; $('wave').setPointerCapture(e.pointerId); }; $('wave').onpointermove = e => { if (!vbDrag || vb || !vbView) return; vbT = D.clamp(vbDrag.t - (e.clientX - vbDrag.x) / vbPx($('wave').clientWidth), 0, vbView.end); vbDirty = true; }; $('wave').onpointerup = $('wave').onpointercancel = () => vbDrag = null;

/* ---------- 歌詞 ---------- */
let lyI = -2;
const lyParse = s => { const out = []; for (const l of s.split(/\r?\n/)) { const ts = [...l.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)], tx = l.replace(/\[[^\]]*\]/g, '').trim(); if (ts.length) for (const m of ts) out.push({ t: +m[1] * 60 + +m[2], s: tx }); else if (tx) out.push({ t: null, s: tx }); } return out.every(l => l.t !== null) ? out.sort((a, b) => a.t - b.t) : out; };
const lyText = a => a.map(l => (l.t === null ? '' : `[${String(Math.floor(l.t / 60)).padStart(2, '0')}:${(l.t % 60).toFixed(2).padStart(5, '0')}]`) + l.s).join('\n');
function drawLyric(force) {
  const L = song.ly || []; $('lyric').hidden = !L.length; if (!L.length) return; const t = now(); let i = -1; for (let k = 0; k < L.length && L[k].t !== null; k++) if (L[k].t <= t + .15) i = k;
  const wait = i + 1 < L.length && L[i + 1].t === null; $('stamp').hidden = !(wait && run); if (i === lyI && !force) return; lyI = i; $('lyNow').textContent = L[i]?.s || ''; $('lyNext').textContent = L[i + 1]?.s || '';
}
$('stamp').onclick = () => { const L = song.ly, i = L.findIndex(l => l.t === null); if (i < 0 || !run) return; L[i].t = Math.max(0, now() - .15); if (!song.demo) putSong(song); $('ly').value = lyText(L); drawLyric(true); };
$('lySave').onclick = async () => { song.ly = lyParse($('ly').value); if (!song.demo) await putSong(song); drawLyric(true); $('lySave').textContent = '保存しました'; setTimeout(() => $('lySave').textContent = '歌詞を保存', 1500); };

/* ---------- 結果 ---------- */
function advice(r) {
  const p = r.parts, a = [], T = k => r.tech.filter(t => t.k === k), best = Object.keys(p).filter(k => p[k] !== null).sort((x, y) => p[y] - p[x])[0];
  if (Math.abs(r.dev) > 12) a.push([90, `全体に${Math.abs(r.dev).toFixed(0)}セント${r.dev > 0 ? '高め' : '低め'}`, r.dev > 0 ? '力みで上ずりやすい状態です。声量を少し落として、お手本の線の中心をねらってください。' : '息の支えが弱いと下がります。音の最後まで息を送り続けると線の中心に寄ります。']);
  if (r.high !== null && r.high < r.hit - 12) a.push([85, `高い音（${noteName(r.highNote)}以上）の一致は${r.high.toFixed(0)}%`, `曲全体の${r.hit.toFixed(0)}%より下がっています。キーを1〜2下げて合うなら、音感ではなく音域の問題です。`]);
  if (r.jump !== null && r.jump < r.hit - 12) a.push([80, `大きく跳ぶ音の一致は${r.jump.toFixed(0)}%`, '跳ぶ先の音を頭の中で鳴らしてから出すと、当たりやすくなります。']);
  if (p.steady !== null && p.steady < 60) a.push([75, `伸ばす音が平均${r.wob.toFixed(0)}セント揺れています`, '同じ強さの息で4秒伸ばす練習が効きます。']);
  if (p.rhythm !== null && p.rhythm < 60) a.push([70, `歌い出しのタイミングが平均${r.beat.toFixed(0)}ミリ秒ばらつき`, 'フレーズの直前で息を吸う位置を決めると、入りがそろいます。']);
  if (r.expr.dyn < 45) a.push([60, '声の強弱が小さめ', '表現力のいちばん大きな部分が抑揚です。Aメロを抑え、サビを強くするだけで伸びます。']);
  if (T('long').length >= 2 && !T('vibrato').length) a.push([55, `伸ばす音${T('long').length}回で、ビブラートは0回`, '長い音の後半だけ、1秒に5〜6回の速さで揺らしてみてください。']);
  if (r.expr.dyn >= 45 && r.expr.scoop < 40) a.push([58, `しゃくりは${T('scoop').length}回`, '歌い出しを少し低い音から入れると、表現力とAi感性の両方が伸びます。']);
  const slow = T('vibrato').filter(v => v.rate < 4.5); if (slow.length > 1) a.push([50, 'ビブラートがゆっくりめ', `平均${D.mean(T('vibrato').map(v => v.rate)).toFixed(1)}回/秒です。5〜7回/秒が自然に聞こえやすい速さです。`]);
  if (best && p[best] >= 70) a.push([40, `いちばん良いのは${LABEL[best]}（${Math.round(p[best])}）`, 'この調子を保ってください。']);
  return a.sort((x, y) => y[0] - x[0]).slice(0, 4);
}
function techNote(k, L) {
  if (!L.length) return TECH[k][1];
  if (k === 'vibrato') { const d = D.mean(L.map(v => v.depth)), r = D.mean(L.map(v => v.rate)), s = L.reduce((a, v) => a + (v.b - v.a) / FPS, 0); return `合計${s.toFixed(1)}秒、${r.toFixed(1)}回/秒、幅±${d.toFixed(0)}セント。${d < 30 ? '浅く' : d > 70 ? '深く' : 'ほどよい深さで'}${r < 4.8 ? 'ゆっくり' : r > 6.8 ? '速め' : '自然な速さ'}`; }
  if (k === 'long') { const m = Math.max(...L.map(l => l.b - l.a)) / FPS, w = L.filter(l => l.wob !== null); return `最長${m.toFixed(1)}秒${w.length ? `、揺れ平均${D.mean(w.map(l => l.wob)).toFixed(0)}セント` : ''}`; }
  return `平均${(D.mean(L.map(v => v.depth)) / 100).toFixed(1)}半音の幅`;
}
function drawResult() {
  const r = result, m = $('result');
  if (!r) { m.innerHTML = `<div class="in empty"><h2>まだ採点がありません</h2><p>「うたう」で曲を最後まで歌うか、途中で止めると、ここに点数とテクニックが出ます。</p><div class="acts"><button class="go" data-act="sing">うたう画面へ</button></div></div>`; return; }
  const worst = [...r.phrases].sort((a, b) => a.r - b.r).slice(0, Math.min(6, Math.max(1, Math.ceil(r.phrases.length / 2)))).sort((a, b) => a.a - b.a);
  m.innerHTML = `<section class="hero"><div class="in"><div><div class="pt">${Math.floor(r.total)}<small>.${r.total.toFixed(3).split('.')[1]}点</small></div><p class="sum">素点 ${r.base.toFixed(3)} ＋ Ai感性ボーナス ${r.bonus.toFixed(3)}</p><p>${esc(song.name)}${song.k ? `（キー${song.k > 0 ? '＋' : '－'}${Math.abs(song.k)}）` : ''}</p><p>${r.best ? (r.total > r.best ? `自己ベスト更新。これまでは${r.best.toFixed(1)}点` : `自己ベストは${r.best.toFixed(1)}点`) : 'この曲の初めての採点（いまの基準）'}</p></div>
  <ul class="bars">${Object.keys(LABEL).map(k => `<li><span>${LABEL[k]}（${D.WEIGHT[k]}%）</span><i><u style="width:${r.parts[k] ?? 0}%"></u></i><b>${r.parts[k] === null ? '－' : Math.round(r.parts[k])}</b></li>`).join('')}</ul></div></section>
  <div class="in end"><h2>次に直すところ</h2><ul class="advice">${advice(r).map(a => `<li><b>${esc(a[1])}</b>${esc(a[2])}</li>`).join('') || '<li>大きな弱点は見つかりませんでした。判定を「きびしい」にして試してください。</li>'}</ul>
  <h2>Ai感性</h2><p>フレーズごとの、音程の正確さ・技・強弱の総合です。平均は${r.ai.toFixed(0)}。</p><div class="ai" role="img" aria-label="フレーズごとのAi感性">${r.phrases.map(f => `<i style="flex:${Math.max(1, f.b - f.a)}"><u class="${f.ai >= 70 ? '' : f.ai >= 45 ? 'mid' : 'low'}" style="height:${Math.max(3, f.ai)}%"></u></i>`).join('')}</div>
  <h2>表現力の内訳</h2><ul class="bars dark">${[['dyn', '抑揚'], ['scoop', 'しゃくり'], ['kobushi', 'こぶし'], ['fall', 'フォール']].map(([k, l]) => `<li><span>${l}</span><i><u style="width:${r.expr[k]}%"></u></i><b>${Math.round(r.expr[k])}</b></li>`).join('')}</ul>
  <h2>テクニック</h2><ul class="tech">${Object.keys(TECH).map(k => { const L = r.tech.filter(t => t.k === k); return `<li class="${L.length ? '' : 'none'}"><span>${TECH[k][0]}</span><b>${L.length}</b>回<p>${esc(techNote(k, L))}</p></li>`; }).join('')}</ul>
  <h2>一致が低いフレーズ</h2><ul class="phr">${worst.map(p => `<li class="${p.r < 60 ? 'bad' : ''}"><span>${mmss(p.a)}</span><i><u style="width:${p.r}%"></u></i><b>${Math.round(p.r)}%</b><button data-p="${p.a}">練習</button></li>`).join('')}</ul>
  <h2>歌の全体</h2><canvas id="over" aria-label="曲全体の音程一致。青は合った音、赤は外れた音"></canvas>
  <dl class="facts" style="margin-top:16px"><div><dt>音程正確率</dt><dd>${r.hit.toFixed(0)}%</dd></div><div><dt>特に正確（±20セント）</dt><dd>${r.gold.toFixed(0)}%</dd></div><div><dt>ビブラート</dt><dd>上手さ${r.vibSkill || '－'}／10、${r.vibSec.toFixed(1)}秒</dd></div><div><dt>ロングトーン</dt><dd>上手さ${r.longSkill || '－'}／10</dd></div><div><dt>高さの偏り</dt><dd>${Math.round(r.dev) > 0 ? '＋' : Math.round(r.dev) < 0 ? '－' : ''}${Math.abs(r.dev).toFixed(0)}セント</dd></div><div><dt>出した音域</dt><dd>${noteName(r.lo)}〜${noteName(r.hi)}</dd></div><div><dt>採点した長さ</dt><dd>${r.sung.toFixed(0)}秒</dd></div><div><dt>声のズレ</dt><dd>${r.auto ? r.lagFound ? `${sec(r.lag)}（自動で合わせました）` : '測れず' : `${sec(r.lag)}（手動の設定で採点）${r.lagSeen !== null && Math.abs(r.lagSeen - r.lag) > 30 ? `<br>歌声から測ると${sec(r.lagSeen)}` : ''}`}${r.moved ? `<br>音程バーも${sec(Math.round(r.moved * 1000))}動かしました` : ''}</dd></div></dl>
  ${r.skipped ? `<p class="note">声のなかった${r.skipped.toFixed(0)}秒は、間奏とみなして採点から外しました。</p>` : ''}<p class="note">DAM「精密採点Ai」の構成と公開されている目安に近づけた計算です。本家の計算方法は非公開なので、同じ点数にはなりません。</p>
  <div class="acts"><button class="go" data-act="again">もう一度うたう</button>${rec?.length ? '<button data-act="review">録音を聴く</button>' : ''}</div></div>`;
}
function drawOver() { const c = $('over'); if (!c || !result) return; const [x, w, h] = fit(c), a = result.from, b = result.to, [lo, hi] = range, X = j => (j - a) / (b - a) * w, Y = m => h - 8 - D.clamp((m - lo) / (hi - lo), 0, 1) * (h - 16); ref.notes.forEach((n, i) => { if (n.b < a || n.a > b) return; const r = result.notes[i]; x.fillStyle = r === null ? col.line : r >= .6 ? col.blue : col.off; x.fillRect(X(n.a), Y(n.p) - 3, Math.max(2, X(n.b) - X(n.a) - .5), 6); }); }
$('result').onclick = e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.p) { const i = ref.phrases.findIndex(p => p.a === +b.dataset.p); show('sing'); loopOn([0, 1]); toPhrase(i); say('フレーズを選びました。「マイクで練習」でくり返します。'); } const a = b.dataset.act; if (a) show('sing'); if (a === 'again') { pos = 0; start('score'); } if (a === 'review') { loopOn(false); pos = Math.max(result.from / FPS, rec[0].t); start('review'); } };

/* ---------- 曲の一覧ときろく ---------- */
async function drawList() {
  const L = await allSongs(); $('list').innerHTML = [demoSong(), ...L].map(s => `<li><div><b>${esc(s.name)}</b><small>${s.yt ? 'YouTube　' : ''}${s.dur ? mmss(s.dur * FPS) : ''}${s.yt && !s.ref.notes.length ? '　音程バー未作成' : ''}${song?.id === s.id ? '　選択中' : ''}</small></div><button data-use="${esc(s.id)}">開く</button>${s.demo ? '<span></span>' : `<button data-del="${esc(s.id)}">消す</button>`}</li>`).join('');
}
$('list').onclick = async e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.use) { const s = b.dataset.use === song.id ? song : b.dataset.use === 'demo' ? demoSong() : await getSong(b.dataset.use); if (s) { show('sing'); if (s !== song) use(s); } } if (b.dataset.del) { if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = '本当に消す'; setTimeout(() => { if (b.isConnected) { delete b.dataset.sure; b.textContent = '消す'; } }, 3000); return; } const id = b.dataset.del; if (id === song.id) await use(demoSong()); await delSong(id); drawList(); } };
function drawLog() {
  if (!plays.length) { $('logIn').innerHTML = '<p>採点するたびに、点数がここに残ります。</p>'; return; }
  const by = new Map(); for (const p of plays) (by.get(p.song) || by.set(p.song, []).get(p.song)).push(p);
  $('logIn').innerHTML = [...by.values()].map(a => { const cur = a.filter(p => p.v === 2), best = Math.max(...cur.map(p => p.total)), t = cur.slice(0, 24).reverse(); return `<h3 style="margin-top:22px">${esc(a[0].name)}</h3><p>${cur.length ? `最高 ${best.toFixed(3)}点、` : ''}${a.length}回</p>${t.length > 1 ? `<div class="trend" role="img" aria-label="点数の推移">${t.map(p => `<u style="height:${Math.max(3, +p.total)}%"></u>`).join('')}</div>` : ''}${a.slice(0, 10).map(p => `<div class="rec"><b>${(+p.total).toFixed(1)}</b><div><span>音程 ${+p.hit}%${p.v === 2 ? '' : '（旧基準）'}</span><br><small>${esc(new Date(p.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}${p.key ? `　キー${p.key > 0 ? '＋' : '－'}${Math.abs(+p.key)}` : ''}　${esc(Object.keys(TECH).filter(k => p.tech?.[k]).map(k => TECH[k][0] + p.tech[k]).join('・'))}</small></div><button data-rm="${esc(p.id)}">消す</button></div>`).join('')}`; }).join('');
}
$('logIn').onclick = e => { const b = e.target.closest('[data-rm]'); if (!b) return; if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = '本当に'; return; } const id = b.dataset.rm; plays = plays.filter(p => p.id !== id); save('-log', plays); save('-gone', [...load('-gone', []), id].slice(-500)); remote?.doc(id).delete().catch(() => { }); drawLog(); };

/* ---------- 操作 ---------- */
function show(v) { for (const s of document.querySelectorAll('main')) s.hidden = s.id !== v; for (const b of document.querySelectorAll('nav button')) b.dataset.view === v ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'); if (v !== 'sing') epEnd(); if (v !== 'vib') vbStop(true); else vbShow(); if (v === 'songs') { drawList(); drawBulk(); } if (v === 'log') drawLog(); if (v === 'result') requestAnimationFrame(drawOver); dirty = true; scrollTo(0, 0); }
for (const b of document.querySelectorAll('nav button')) b.onclick = () => { if (batch && b.dataset.view !== 'sing') abortBatch('まとめて作るのを止めました。'); if (run && b.dataset.view !== 'sing') run.mode === 'score' || run.mode === 'cap' ? stop() : halt(); show(b.dataset.view); };
function knobs() {
  $('gvo').value = set.gvo; $('gvoO').textContent = set.gvo + '%'; $('vol').value = set.vol; $('volO').textContent = set.vol + '%'; $('tol').value = set.tol; $('spk').checked = set.spk; $('lag').value = set.lag; $('lagO').textContent = sec(set.lag);
  const m = run?.mode; $('go').textContent = m === 'score' ? '止めて採点する' : 'うたって採点'; $('play').textContent = m === 'cap' ? (batch ? 'まとめて作るのを止める' : 'ここまでで作る') : m === 'play' || m === 'review' ? '止める' : song?.yt ? '動画を見るだけ' : '聴くだけ'; $('prac').textContent = m === 'prac' ? '練習を止める' : 'マイクで練習';
  if (ready()) { $('go').disabled = !!m && m !== 'score'; $('play').disabled = m === 'score' || m === 'prac'; $('prac').disabled = !!m && m !== 'prac'; } for (const i of ['loop', 'prevP', 'nextP', 'seek']) $(i).disabled = m === 'score' || m === 'cap';
}
$('go').onclick = () => start('score'); $('play').onclick = () => start('play'); $('prac').onclick = () => start('prac');
$('gvo').oninput = e => { set.gvo = +e.target.value; mix(); knobs(); keep(); }; $('vol').oninput = e => { set.vol = +e.target.value; mix(); knobs(); keep(); };
$('tol').onchange = e => { set.tol = e.target.value; keep(); dirty = true; }; $('spk').onchange = e => { set.spk = e.target.checked; keep(); }; $('lag').oninput = e => byHand(+e.target.value); for (const b of document.querySelectorAll('[data-lag]')) b.onclick = () => byHand(set.lag + +b.dataset.lag); $('auto').onchange = e => { set.auto = e.target.checked; relag(lagBase()); lagShow(); };
$('keyU').onclick = () => setKey(1); $('keyD').onclick = () => setKey(-1);
$('loop').onclick = () => { if (!ref.phrases.length) { say('音程バーがないので、フレーズに分けられません。'); return; } if (loop) { const was = run?.mode; const p = now(); halt(); loopOn(false); pos = Math.min(p, song.dur); if (was) start(was); return; } loopOn([0, 1]); toPhrase(phraseAt(now() * FPS)); };
$('prevP').onclick = () => toPhrase(phraseAt(now() * FPS + 122) - 1); $('nextP').onclick = () => toPhrase(phraseAt(now() * FPS + 122) + 1);
function jump(t) { if (run?.mode === 'score' || run?.mode === 'cap') return; const was = run?.mode; halt(); pos = D.clamp(t, 0, (song.dur || 600) - .2); if (loop && (pos < loop[0] || pos > loop[1])) loopOn(false); dirty = true; if (was) start(was); }
let dragging = false; $('seek').oninput = e => { dragging = true; if (!run) { pos = e.target.value / 1000 * (song.dur || 600); dirty = true; } }; $('seek').onchange = e => { dragging = false; jump(e.target.value / 1000 * (song.dur || 600)); };
let drag = null; $('roll').onpointerdown = e => { if (run) return; drag = { x: e.clientX, p: pos }; $('roll').setPointerCapture(e.pointerId); }; $('roll').onpointermove = e => { if (!drag || run) return; pos = D.clamp(drag.p - (e.clientX - drag.x) / pxs($('roll').clientWidth), 0, song.dur || 600); dirty = true; }; $('roll').onpointerup = $('roll').onpointercancel = () => drag = null;
$('file').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) addFile(f); };
async function redo(stemFile) {
  const s = song; halt(); try {
    s.voice = $('voice2').value; let buf = s.buf; if (stemFile) { busy('歌だけの音源を読み込んでいます'); try { buf = await decode(await stemFile.arrayBuffer()); } catch { throw new Error('この音源は再生できない形式です。'); } if (Math.abs(buf.duration - s.dur) > 2) throw new Error(`長さが原曲と${Math.abs(buf.duration - s.dur).toFixed(0)}秒違います。同じ長さの音源を選んでください。`); }
    if (!buf) throw new Error('曲を開いてから試してください。'); $('work').scrollIntoView({ block: 'center' });
    const r = await melody(buf, { voice: s.voice, stem: !!stemFile }, 'メロディーを取り直しています'); if (!r.notes.length) throw new Error('メロディーが見つかりませんでした。設定を変えて試してください。'); if (stemFile) r.mono = s.ref.mono; s.ref = r; await putSong(s); busy(''); if (s === song) { await use(s); show('sing'); }
  } catch (e) { busy(e.message, 0); }
}
$('redo').onclick = () => redo(); $('stem').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) redo(f); };
addEventListener('keydown', e => { if (e.code !== 'Space' || $('sing').hidden || batch || !ready() || /INPUT|SELECT|TEXTAREA|BUTTON|SUMMARY/.test(e.target.tagName)) return; e.preventDefault(); run ? stop() : start('play'); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { vbStop(); epEnd(); } if (document.hidden && batch) { abortBatch('画面が閉じたので止めました。続きから再開できます。'); return; } if (document.hidden && (run?.mic || run?.mode === 'cap')) run.mode === 'score' || run.mode === 'cap' ? stop() : halt(); });
const ro = new ResizeObserver(() => { dirty = vbDirty = true; if (!$('result').hidden) drawOver(); }); ro.observe(document.body);
const mo = new MutationObserver(colors); mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); matchMedia('(prefers-color-scheme:dark)').addEventListener('change', colors); document.fonts?.ready.then(() => dirty = true);

colors(); use(demoSong()); knobs(); tick();
(async () => { const id = boot; if (id && id !== 'demo') { const s = await getSong(id); if (s && song.demo && !run) use(s); } })();
}
