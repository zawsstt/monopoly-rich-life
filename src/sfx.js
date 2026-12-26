/* ============================================================
 * 音效引擎：Kenney CC0 采样 + WebAudio 合成音（Safari/iOS 无 OGG 自动合成兜底）
 *  - 懒创建 AudioContext：loadSamples() 先预取原始字节，首次手势（pointerdown / keydown / touchend）
 *    再建 ctx 并解码，杜绝首屏自动播放警告与桌面端未解锁失声
 *  - 挂起态（标签后台 / 未解锁）直接丢弃音效，杜绝切回前台时积压音效瞬间爆音
 *  - master 增益统一协调 enabled / psaDucked / volume（持久化 df_sfx / df_sfx_vol）
 * ============================================================ */
'use strict';

const SFX = (() => {
  let ctx = null;
  let master = null;
  let sampleGain = null;
  let noiseBuf = null;
  const buffers = {};
  const rawBuffers = {};
  const decoding = {};
  let cardTimer = 0;

  let enabled = (function () { try { return localStorage.getItem('df_sfx') !== '0'; } catch (e) { return true; } })();
  let volume = (function () {
    try {
      const v = parseFloat(localStorage.getItem('df_sfx_vol'));
      return (isFinite(v) && v >= 0 && v <= 1) ? v : 0.9;
    } catch (e) { return 0.9; }
  })();
  let psaDucked = false;   /* PSA 影院锁屏期间：游戏音效让位片源声音 */
  const listeners = new Set();

  function emitChange() {
    listeners.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
  }

  function effectiveGain() {
    return (enabled && !psaDucked) ? volume : 0;
  }

  function applyGain(immediate) {
    if (!ctx || !master) return;
    const g = effectiveGain();
    try {
      if (immediate) {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setValueAtTime(g, ctx.currentTime);
      } else {
        master.gain.setTargetAtTime(g, ctx.currentTime, 0.03);
      }
    } catch (e) {
      try { master.gain.value = g; } catch (e2) { /* ignore */ }
    }
  }

  function ensure() {
    if (ctx) return ctx;
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
    } catch (e) { return null; }
    master = ctx.createGain();
    master.gain.value = effectiveGain();
    master.connect(ctx.destination);
    sampleGain = ctx.createGain();
    sampleGain.gain.value = 0.9;
    sampleGain.connect(master);
    noiseBuf = null;
    decodePending();
    return ctx;
  }

  function decodeOne(k) {
    if (!ctx || buffers[k] || decoding[k] || !rawBuffers[k]) return;
    decoding[k] = true;
    try {
      const copy = rawBuffers[k].slice(0);
      const p = ctx.decodeAudioData(copy);
      if (p && typeof p.then === 'function') {
        p.then(buf => {
          buffers[k] = buf;
          delete rawBuffers[k];
          delete decoding[k];
        }, () => {
          /* Safari/iOS 不支持 .ogg：放弃采样解码，保留合成音兜底 */
          delete rawBuffers[k];
          delete decoding[k];
        });
      }
    } catch (e) {
      delete rawBuffers[k];
      delete decoding[k];
    }
  }

  function decodePending() {
    if (!ctx) return;
    Object.keys(rawBuffers).forEach(decodeOne);
  }

  let samplesRequested = false;
  async function loadSamples() {
    if (samplesRequested) return;
    samplesRequested = true;
    const files = {
      dice: 'assets/sfx/dieThrow1.ogg',
      shuffle: 'assets/sfx/dieShuffle1.ogg',
      cardSlide: 'assets/sfx/cardSlide1.ogg',
      cardPlace: 'assets/sfx/cardPlace3.ogg',
      chips: 'assets/sfx/chipsCollide1.ogg',
      chips2: 'assets/sfx/chipsCollide2.ogg',
    };
    await Promise.all(Object.entries(files).map(async ([k, path]) => {
      try {
        let res = await fetch(window.A ? A(path) : path);
        if (!res.ok && window.A) res = await fetch(path);   /* CDN 失败 → 本地副本 */
        if (!res.ok) return;
        rawBuffers[k] = await res.arrayBuffer();
        if (ctx) decodeOne(k);
      } catch (e) { /* file:// 或离线静默失败，合成音兜底 */ }
    }));
  }

  function isPlayable() {
    if (!enabled || psaDucked || !ctx || ctx.state !== 'running') return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    return true;
  }

  function playSample(k, vol = 1, rate = 1) {
    if (!isPlayable() || !buffers[k]) return false;
    try {
      const src = ctx.createBufferSource();
      src.buffer = buffers[k];
      src.playbackRate.value = rate;
      const g = ctx.createGain();
      g.gain.value = vol;
      src.connect(g);
      g.connect(sampleGain);
      src.start();
      return true;
    } catch (e) {
      return false;
    }
  }

  /* --- 幂等的 context 恢复 / 挂起（桌面 + 移动端手势解锁 + 页面可见性） --- */
  function resumeCtx() {
    const c = ctx;
    if (c && (c.state === 'suspended' || c.state === 'interrupted')) {
      try {
        const p = c.resume();
        if (p && p.catch) p.catch(() => { /* ignore */ });
      } catch (e) { /* ignore */ }
      return true;
    }
    return false;
  }

  function suspendCtx() {
    if (cardTimer) { clearTimeout(cardTimer); cardTimer = 0; }
    const c = ctx;
    if (c && c.state === 'running') {
      try {
        const p = c.suspend();
        if (p && p.catch) p.catch(() => { /* ignore */ });
      } catch (e) { /* ignore */ }
      return true;
    }
    return false;
  }

  function unlockOnGesture() {
    const c = ensure();
    if (c) resumeCtx();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', unlockOnGesture, { passive: true, capture: true });
    document.addEventListener('keydown', unlockOnGesture, { passive: true, capture: true });
    document.addEventListener('touchend', unlockOnGesture, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) suspendCtx();
      else resumeCtx();
    });
  }

  /* --- 合成音 --- */
  function tone(freq, dur, { type = 'sine', vol = 0.2, when = 0, slide = 0 } = {}) {
    if (!isPlayable()) return;
    const t0 = ctx.currentTime + when;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(40, freq + slide), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g);
    g.connect(master);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }

  function getNoiseBuffer() {
    if (!ctx) return null;
    if (noiseBuf && noiseBuf.sampleRate === ctx.sampleRate) return noiseBuf;
    const dur = 0.8;
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    noiseBuf = buf;
    return noiseBuf;
  }

  function noiseBurst(dur, freqStart, freqEnd, vol, q = 1.4) {
    if (!isPlayable()) return;
    const buf = getNoiseBuffer();
    if (!buf) return;
    const t0 = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(Math.max(80, freqStart), t0);
    bp.frequency.exponentialRampToValueAtTime(Math.max(80, freqEnd), t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(bp);
    bp.connect(g);
    g.connect(master);
    src.start(t0, 0, Math.min(dur + 0.04, buf.duration));
  }

  let hopFlip = false;
  const api = {
    unlock() { unlockOnGesture(); },
    loadSamples,
    setEnabled(v) {
      enabled = !!v;
      try { localStorage.setItem('df_sfx', enabled ? '1' : '0'); } catch (e) { /* ignore */ }
      if (!enabled && cardTimer) { clearTimeout(cardTimer); cardTimer = 0; }
      applyGain(false);
      emitChange();
    },
    isEnabled() { return enabled; },
    setVolume(v) {
      const n = Math.max(0, Math.min(1, Number(v)));
      if (!isFinite(n)) return;
      volume = n;
      try { localStorage.setItem('df_sfx_vol', volume.toFixed(2)); } catch (e) { /* ignore */ }
      applyGain(false);
      emitChange();
    },
    getVolume() { return volume; },
    onChange(fn) { if (typeof fn === 'function') listeners.add(fn); },
    /* 影院让位：master 增益平滑拉零/恢复（psa.js 锁屏/释放时调用；视频走 <video> 通道不受影响） */
    duck(on_) {
      psaDucked = !!on_;
      if (psaDucked && cardTimer) { clearTimeout(cardTimer); cardTimer = 0; }
      applyGain(false);
    },
    isDucked() { return psaDucked; },

    click()  { tone(760, 0.06, { type: 'triangle', vol: 0.15 }); },
    hover()  { tone(520, 0.04, { type: 'sine', vol: 0.06 }); },
    tick()   { tone(1250, 0.025, { type: 'sine', vol: 0.045 }); },
    hop()    { hopFlip = !hopFlip; tone(hopFlip ? 620 : 560, 0.07, { type: 'square', vol: 0.07 }); },
    dice()   { if (!playSample('dice', 0.9)) { noiseBurst(0.18, 900, 320, 0.14, 1.8); tone(220, 0.22, { type: 'triangle', vol: 0.12, slide: -110 }); } },
    card()   {
      if (!playSample('cardSlide', 0.8)) noiseBurst(0.16, 1400, 2600, 0.12, 2.2);
      if (cardTimer) clearTimeout(cardTimer);
      cardTimer = setTimeout(() => {
        cardTimer = 0;
        if (!playSample('cardPlace', 0.7)) {
          noiseBurst(0.08, 1200, 500, 0.1, 2.0);
          tone(420, 0.07, { type: 'triangle', vol: 0.1, slide: -120 });
        }
      }, 260);
    },
    cash()   { tone(880, 0.1, { vol: 0.16 }); tone(1318, 0.16, { vol: 0.16, when: 0.09 }); playSample('chips', 0.5); },
    pay()    { tone(590, 0.1, { vol: 0.15 }); tone(415, 0.16, { vol: 0.15, when: 0.09 }); },
    buy()    { tone(523, 0.12, { vol: 0.15 }); tone(659, 0.12, { when: 0.09, vol: 0.15 }); tone(784, 0.2, { when: 0.18, vol: 0.16 }); playSample('chips2', 0.6); },
    build()  { tone(330, 0.08, { type: 'triangle', vol: 0.16 }); tone(440, 0.1, { when: 0.08, type: 'triangle', vol: 0.16 }); tone(550, 0.14, { when: 0.16, type: 'triangle', vol: 0.16 }); },
    jail()   { tone(150, 0.3, { type: 'sawtooth', vol: 0.14 }); tone(120, 0.35, { when: 0.25, type: 'sawtooth', vol: 0.12 }); },
    bad()    { tone(300, 0.2, { type: 'sawtooth', vol: 0.1, slide: -140 }); },
    boom()   { if (!playSample('shuffle', 0.9, 0.7)) tone(90, 0.4, { type: 'sawtooth', vol: 0.2, slide: -50 }); },
    /* 警笛：双音交替 */
    siren()  { for (let i = 0; i < 5; i++) { tone(660, 0.16, { type: 'triangle', vol: 0.1, when: i * 0.3 }); tone(880, 0.16, { type: 'triangle', vol: 0.1, when: i * 0.3 + 0.15 }); } },
    /* 飞机呼啸：复用缓存噪声缓冲带通扫频 */
    whoosh() {
      if (!isPlayable()) return;
      const buf = getNoiseBuffer();
      if (!buf) return;
      const dur = buf.duration;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(260, ctx.currentTime);
      bp.frequency.exponentialRampToValueAtTime(2400, ctx.currentTime + dur * 0.6);
      bp.frequency.exponentialRampToValueAtTime(320, ctx.currentTime + dur);
      const g = ctx.createGain();
      g.gain.value = 0.3;
      src.connect(bp);
      bp.connect(g);
      g.connect(master);
      src.start();
    },
    /* 拍卖落槌 */
    gavel()  { tone(190, 0.09, { type: 'square', vol: 0.22 }); tone(140, 0.14, { when: 0.1, type: 'square', vol: 0.18 }); tone(190, 0.09, { when: 0.3, type: 'square', vol: 0.2 }); },
    win()    { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.32, { when: i * 0.13, vol: 0.18 })); },
    lose()   { [440, 349, 293, 220].forEach((f, i) => tone(f, 0.3, { when: i * 0.15, vol: 0.14 })); },
  };
  return api;
})();
if (typeof window !== 'undefined') window.SFX = SFX;
