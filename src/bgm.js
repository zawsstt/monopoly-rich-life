/* ============================================================
 * 音乐模块：主界面 / 对局双场景 mp3 播放列表（独立于系统音效开关）
 *  - 主界面：bgm_menu.mp3 单曲循环（预取 blob 后零等待起播；bgm_game2 同源复用）
 *  - 对局：bgm_game1→4 顺序循环，切歌空 2.6s
 *  - 开关与音量持久化 localStorage.df_bgm / df_bgm_vol；自动播放被拦截时在首个手势补播
 *  - 切场景 / 静音 / PSA 让位平滑淡入淡出（~260–300ms）；开关切换保留播放进度续播
 *  - 加载失败自动降级本地副本并顺延下一曲，不静默死锁也不无限重试
 *  - 移动端页面可见性：hidden/pagehide 暂停（保留进度），回可见从原进度续播
 * ============================================================ */
'use strict';

const BGM = (() => {
  const MENU_LOCAL = 'assets/audio/bgm_menu.mp3';
  const GAME_LOCALS = [
    'assets/audio/bgm_game1.mp3',
    'assets/audio/bgm_game2.mp3',
    'assets/audio/bgm_game3.mp3',
    'assets/audio/bgm_game4.mp3',
  ];

  function resolveUrl(localPath) {
    const mapped = window.A ? A(localPath) : localPath;
    if (window.__preloaded) {
      if (window.__preloaded[mapped]) return window.__preloaded[mapped];
      if (window.__preloaded[localPath]) return window.__preloaded[localPath];
      /* bgm_game2.mp3 与 bgm_menu.mp3 字节完全一致，直接复用已预载的 blob */
      if (localPath === 'assets/audio/bgm_game2.mp3') {
        const menuMapped = window.A ? A(MENU_LOCAL) : MENU_LOCAL;
        if (window.__preloaded[menuMapped]) return window.__preloaded[menuMapped];
        if (window.__preloaded[MENU_LOCAL]) return window.__preloaded[MENU_LOCAL];
      }
    }
    return mapped;
  }

  let audio = null;
  let audioMode = null;     // 当前 audio 实例对应的模式
  let audioEndedFn = null;
  let audioErrFn = null;
  let audioRetried = false;
  let fadeTimer = 0;
  let mode = null;          // 'menu' | 'game' | null
  let idx = 0;
  let gapTimer = 0;         // 对局切歌空档计时器
  let failedStreak = 0;     // 连续曲目加载失败计数
  let loadFailed = false;   // 全曲目不可用：抑制后续手势无效重试

  let on = (function () { try { return localStorage.getItem('df_bgm') !== '0'; } catch (e) { return true; } })();
  let volume = (function () {
    try {
      const v = parseFloat(localStorage.getItem('df_bgm_vol'));
      return (isFinite(v) && v >= 0 && v <= 1) ? v : 0.35;
    } catch (e) { return 0.35; }
  })();

  let hiddenPaused = false;
  let gapFrozen = false;
  let psaDucked = false;
  let duckGapFrozen = false;
  const listeners = new Set();

  function emitChange() {
    listeners.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
  }

  function clearFade() {
    if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = 0; }
  }

  function fadeEl(el, fromVol, toVol, ms, onDone) {
    if (!el) { if (onDone) onDone(); return 0; }
    const start = Math.max(0, Math.min(1, fromVol));
    const end = Math.max(0, Math.min(1, toVol));
    if (ms <= 0 || Math.abs(end - start) < 0.005) {
      try { el.volume = end; } catch (e) { /* ignore */ }
      if (onDone) onDone();
      return 0;
    }
    const t0 = Date.now();
    try { el.volume = start; } catch (e) { /* ignore */ }
    const id = setInterval(() => {
      const k = Math.min(1, (Date.now() - t0) / ms);
      try { el.volume = Math.max(0, Math.min(1, start + (end - start) * k)); } catch (e) { /* ignore */ }
      if (k >= 1) {
        clearInterval(id);
        if (fadeTimer === id) fadeTimer = 0;
        if (onDone) onDone();
      }
    }, 25);
    return id;
  }

  function detachEl(el, endedFn, errFn) {
    if (!el) return;
    if (endedFn) { try { el.removeEventListener('ended', endedFn); } catch (e) { /* ignore */ } }
    if (errFn) { try { el.removeEventListener('error', errFn); } catch (e) { /* ignore */ } }
    try { el.pause(); } catch (e) { /* ignore */ }
    try { el.src = ''; } catch (e) { /* ignore */ }
  }

  function stop(fadeMs) {
    clearFade();
    if (gapTimer) { clearTimeout(gapTimer); gapTimer = 0; }
    hiddenPaused = false;
    gapFrozen = false;
    duckGapFrozen = false;
    if (audio) {
      const old = audio, oldEnd = audioEndedFn, oldErr = audioErrFn;
      audio = null; audioMode = null; audioEndedFn = null; audioErrFn = null;
      audioRetried = false;
      if (fadeMs && !old.paused && !old.ended) {
        if (oldEnd) { try { old.removeEventListener('ended', oldEnd); } catch (e) { /* ignore */ } }
        if (oldErr) { try { old.removeEventListener('error', oldErr); } catch (e) { /* ignore */ } }
        fadeEl(old, old.volume, 0, fadeMs, () => detachEl(old, null, null));
      } else {
        detachEl(old, oldEnd, oldErr);
      }
    }
  }

  function attempt(fadeInMs) {
    if (!audio || !on || psaDucked || loadFailed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    clearFade();
    const el = audio;
    const target = volume;
    if (fadeInMs > 0) {
      try { el.volume = 0; } catch (e) { /* ignore */ }
    } else {
      try { el.volume = target; } catch (e) { /* ignore */ }
    }
    const p = el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        failedStreak = 0;
        if (audio === el && on && !psaDucked && fadeInMs > 0) {
          clearFade();
          fadeTimer = fadeEl(el, el.volume, volume, fadeInMs);
        }
      }, () => { /* 自动播放被拦截：等手势 */ });
    } else if (fadeInMs > 0) {
      fadeTimer = fadeEl(el, 0, target, fadeInMs);
    }
  }

  function play(fadeInMs) {
    if (!on || !mode || psaDucked) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    stop(fadeInMs ? 220 : 0);
    loadFailed = false;
    const list = mode === 'menu' ? [MENU_LOCAL] : GAME_LOCALS;
    const localPath = list[idx % list.length];
    const url = resolveUrl(localPath);
    const el = new Audio();
    el.preload = 'auto';
    el.src = url;
    el.volume = fadeInMs ? 0 : volume;
    el.loop = (mode === 'menu');

    const onEnded = () => {
      if (audio !== el || mode === 'menu') return;
      if (gapTimer) clearTimeout(gapTimer);
      gapTimer = setTimeout(() => { gapTimer = 0; idx++; play(260); }, 2600);
    };
    const onError = () => {
      if (audio !== el) return;
      /* CDN 地址失败 → 整会话降级本地并重试当前曲目一次 */
      if (!audioRetried && url !== localPath) {
        audioRetried = true;
        if (window.SB && SB.degrade) SB.degrade();
        try { el.src = localPath; } catch (e) { /* ignore */ }
        attempt(fadeInMs || 240);
        return;
      }
      failedStreak++;
      if (mode === 'game' && failedStreak < GAME_LOCALS.length) {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = setTimeout(() => { gapTimer = 0; idx++; play(240); }, 600);
      } else {
        loadFailed = true;
      }
    };

    if (mode !== 'menu') el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    audio = el;
    audioMode = mode;
    audioEndedFn = mode !== 'menu' ? onEnded : null;
    audioErrFn = onError;
    audioRetried = false;
    attempt(fadeInMs || 0);
  }

  /* 只在“有曲目却因拦截/暂停未播”时补一次 play；正在播放、曲间空档、已结束、加载失败一律不动 */
  function tryResume(fadeInMs) {
    if (!on || !mode || psaDucked || loadFailed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!audio || audioMode !== mode) { play(fadeInMs || 260); return; }
    if (audio.paused && !audio.ended && !gapTimer) attempt(fadeInMs || 0);
  }

  function duck(on_) {
    on_ = !!on_;
    if (on_ === psaDucked) return;
    psaDucked = on_;
    if (on_) {
      clearFade();
      if (gapTimer) { clearTimeout(gapTimer); gapTimer = 0; duckGapFrozen = true; }
      if (audio && !audio.paused && !audio.ended) {
        const el = audio;
        fadeTimer = fadeEl(el, el.volume, 0, 220, () => {
          if (psaDucked && audio === el) { try { el.pause(); } catch (e) { /* ignore */ } }
        });
      }
    } else {
      if (duckGapFrozen) {
        duckGapFrozen = false;
        if (on && mode === 'game' && !(typeof document !== 'undefined' && document.hidden)) {
          gapTimer = setTimeout(() => { gapTimer = 0; idx++; play(280); }, 600);
        }
      }
      tryResume(280);
    }
  }

  function pauseForHidden() {
    clearFade();
    if (gapTimer) { clearTimeout(gapTimer); gapTimer = 0; gapFrozen = true; }
    if (audio && !audio.paused && !audio.ended) {
      try { audio.pause(); } catch (e) { /* ignore */ }
      hiddenPaused = true;
    }
  }

  function resumeFromHidden() {
    const wasHiddenPaused = hiddenPaused;
    hiddenPaused = false;
    if (gapFrozen) {
      gapFrozen = false;
      if (on && !psaDucked && mode === 'game') {
        gapTimer = setTimeout(() => { gapTimer = 0; idx++; play(260); }, 600);
        return;
      }
    }
    if (wasHiddenPaused || (audio && audio.paused && !audio.ended)) {
      tryResume(220);
    }
  }

  function onGesture() {
    if (!on || !mode || psaDucked || loadFailed) return;
    if (!audio) { play(200); return; }
    if (audio.paused && !audio.ended && !gapTimer) attempt(180);
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
    document.addEventListener('touchstart', onGesture, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pauseForHidden();
      else resumeFromHidden();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', pauseForHidden);
    window.addEventListener('pageshow', e => { if (e && e.persisted) resumeFromHidden(); });
  }

  const api = {
    setMode(m) {
      const next = m || null;
      if (!next) { mode = null; stop(240); return; }
      if (next !== mode) {
        mode = next;
        idx = 0;
        failedStreak = 0;
        loadFailed = false;
        if (on) play(300);
        else stop(220);
        return;
      }
      if (on) tryResume(200);
    },
    setEnabled(v) {
      const next = !!v;
      if (next === on) return;
      on = next;
      try { localStorage.setItem('df_bgm', on ? '1' : '0'); } catch (e) { /* ignore */ }
      if (!on) {
        clearFade();
        if (gapTimer) { clearTimeout(gapTimer); gapTimer = 0; }
        gapFrozen = false;
        duckGapFrozen = false;
        hiddenPaused = false;
        /* 暂停而非销毁：再次开启时从原进度平滑淡入续播 */
        if (audio && !audio.paused) {
          const el = audio;
          fadeTimer = fadeEl(el, el.volume, 0, 240, () => {
            if (!on && audio === el) { try { el.pause(); } catch (e) { /* ignore */ } }
          });
        }
      } else {
        failedStreak = 0;
        loadFailed = false;
        if (mode) tryResume(260);
      }
      emitChange();
    },
    isEnabled() { return on; },
    setVolume(v) {
      const n = Math.max(0, Math.min(1, Number(v)));
      if (!isFinite(n)) return;
      volume = n;
      try { localStorage.setItem('df_bgm_vol', volume.toFixed(2)); } catch (e) { /* ignore */ }
      if (audio && on && !psaDucked && !audio.paused) {
        clearFade();
        try { audio.volume = volume; } catch (e) { /* ignore */ }
      }
      emitChange();
    },
    getVolume() { return volume; },
    onChange(fn) { if (typeof fn === 'function') listeners.add(fn); },
    getMode() { return mode; },
    duck,
    debug() {
      return {
        mode, on, volume, ducked: psaDucked,
        playing: !!audio && !audio.paused,
        ended: !!audio && audio.ended,
        t: audio ? audio.currentTime : 0,
        src: audio ? audio.src : '',
        hiddenPaused, gapFrozen, loadFailed,
      };
    },
  };
  return api;
})();
if (typeof window !== 'undefined') window.BGM = BGM;
