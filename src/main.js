/* ============================================================
 * 入口：开始界面 / 开局 / 重开
 * ============================================================ */
'use strict';

const main = (() => {
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

  let boardTheme = 'classic';
  /* 主题来源优先级：URL 参数 > localStorage；?theme=modern 此前被 localStorage 覆盖失效 */
  try {
    const qp = new URLSearchParams(location.search).get('theme');
    if (qp === 'modern' || qp === 'classic') { boardTheme = qp; localStorage.setItem('df_theme', qp); }
    else if (localStorage.getItem('df_theme') === 'modern') boardTheme = 'modern';
  } catch (e) { /* */ }
  let selectedChar = CHARACTERS[0].id;
  let aiCount = 3;
  let prevAiCount = 3;
  let humanCount = 1;      // 同屏本地玩家数（1 = 单人 vs AI；2–4 = 同一台电脑轮流操作）
  let lastConfig = null;

  function buildCharCards() {
    const wrap = $('#char-grid');
    wrap.innerHTML = '';
    wrap.setAttribute('role', 'radiogroup');
    wrap.setAttribute('aria-label', '选择角色');
    const selectChar = id => {
      SFX.click();
      selectedChar = id;
      $$('.char-card').forEach(x => {
        const on = x.dataset.id === selectedChar;
        x.classList.toggle('sel', on);
        x.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    };
    CHARACTERS.forEach((c, i) => {
      const el = document.createElement('div');
      el.className = 'char-card';
      el.tabIndex = 0;
      el.setAttribute('role', 'radio');
      el.setAttribute('aria-checked', i === 0 ? 'true' : 'false');
      el.style.setProperty('--pc', c.color);
      el.dataset.id = c.id;
      el.dataset.desc = c.desc;
      el.style.setProperty('--i', i);
      el.innerHTML = `
        <span class="cc-glow" aria-hidden="true"></span>
        <div class="cc-full"><img src="${c.tokenImg}" alt="${c.name}" draggable="false"></div>
        <div class="cc-plate">
          <div class="cc-name">${c.name}</div>
          <div class="cc-title"><i></i>${c.title}<i></i></div>
          <div class="cc-desc">${c.desc}</div>
        </div>
        <span class="cc-seal" aria-hidden="true">选</span>`;
      el.addEventListener('click', () => selectChar(c.id));
      el.addEventListener('keydown', e => {
        if (e.code === 'Enter' || e.code === 'Space') {
          e.preventDefault();
          selectChar(c.id);
        }
      });
      wrap.appendChild(el);
    });
    // 索引挪位：让前 4 个角色分别对应棋子更分散的起手位
    $$('.char-card')[0].classList.add('sel');
  }

  function bindStart() {
    $$('#opt-ai button').forEach(b => b.addEventListener('click', () => {
      if (b.disabled) return;
      aiCount = +b.dataset.n;
      if (aiCount > 0) prevAiCount = aiCount;
      $$('#opt-ai button').forEach(x => x.classList.toggle('on', x === b));
      SFX.click();
    }));
    injectHotseatOption();
    $('#btn-start').addEventListener('click', () => {
      SFX.unlock();
      startMatch({
        aiCount,
        humans: humanCount,
        startMoney: +$('#opt-money').value,
        maxRounds: +$('#opt-rounds').value,
      });
    });
    $('#btn-watch').addEventListener('click', () => {
      SFX.unlock();
      startMatch({ aiCount: 4, startMoney: +$('#opt-money').value, maxRounds: +$('#opt-rounds').value, spectate: true });
    });
  }

  /* 同屏多人：index.html 已内置带标签的分段控件 #opt-humans（单人 / 2 人 / 3 人 / 4 人）；
   * 若页面缺失该控件（旧版页面）则运行时注入到「AI 对手」旁作兜底。
   * 两三个朋友围着一台电脑就能开局，不必各自开电脑走联机。P1 用「你的名号」，其余为 玩家2/3/4。 */
  function injectHotseatOption() {
    if (!$('#opt-humans')) {
      const aiGroup = $('#opt-ai') && $('#opt-ai').closest('.opt-group');
      if (!aiGroup) return;
      const g = document.createElement('div');
      g.className = 'opt-group opt-seg';
      g.innerHTML = '<b title="同一台电脑轮流操作的真人数量">同屏玩家</b><span id="opt-humans" class="seg">' +
        [1, 2, 3, 4].map(n => `<button data-n="${n}" class="${n === 1 ? 'on' : ''}" title="${n === 1 ? '单人 vs AI' : n + ' 位真人同屏轮流'}"><em>${n === 1 ? '单人' : n + ' 人'}</em></button>`).join('') + '</span>';
      aiGroup.parentNode.insertBefore(g, aiGroup);
    }
    $$('#opt-humans button').forEach(b => b.addEventListener('click', () => {
      humanCount = +b.dataset.n;
      $$('#opt-humans button').forEach(x => x.classList.toggle('on', x === b));
      /* 真人 + AI 上限 4 席：真人多了自动压缩 AI 数；从 4 人切回单人/2/3 人时恢复合法 AI 数并高亮对应按钮 */
      $$('#opt-ai button').forEach(x => {
        const n = +x.dataset.n;
        const ok = humanCount + n <= 4;
        x.disabled = !ok;
        x.classList.toggle('off', !ok);
      });
      if (humanCount >= 4) {
        aiCount = 0;
      } else {
        const desired = aiCount > 0 ? aiCount : Math.max(1, prevAiCount || 1);
        aiCount = Math.max(1, Math.min(desired, 4 - humanCount));
      }
      $$('#opt-ai button').forEach(x => x.classList.toggle('on', !x.disabled && +x.dataset.n === aiCount));
      SFX.click();
    }));
    /* 棋盘风格：经典古风 / 现代写实（?theme=modern 等价；选择持久化 df_theme） */
    $$('#opt-board button').forEach(b => b.addEventListener('click', () => {
      boardTheme = b.dataset.bt;
      $$('#opt-board button').forEach(x => x.classList.toggle('on', x === b));
      try { localStorage.setItem('df_theme', boardTheme); } catch (e) { /* */ }
      SFX.click();
    }));
  }

  function pickChars(cfg) {
    // 玩家选中的角色排第一位（人类），其余按顺序补足 AI
    const rest = CHARACTERS.map(c => c.id).filter(id => id !== selectedChar);
    // 打乱 AI 阵容让每局不同
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    if (cfg.spectate) {
      const nPlayers = Math.max(2, Math.min(4, cfg.aiCount + 1));
      const four = [selectedChar, ...rest].slice(0, nPlayers);
      for (let i = four.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [four[i], four[j]] = [four[j], four[i]]; }
      return { chars: four, humanChar: '\u0000none' };
    }
    const humans = Math.max(1, Math.min(4, cfg.humans || 1));
    const ais = Math.max(humans > 1 ? 0 : 1, Math.min(cfg.aiCount, 4 - humans));
    const chars = [selectedChar, ...rest.slice(0, humans - 1 + ais)];
    let seats = null;
    if (humans > 1) {
      seats = chars.map((_, i) => ({ idx: i, ai: i >= humans, name: i >= humans ? null : (i === 0 ? (cfg.nickname || null) : ('玩家' + (i + 1))) }));
    }
    return { chars, humanChar: selectedChar, seats };
  }

  function readLocalNickname() {
    const nameEl = document.getElementById('opt-name');
    if (nameEl) {
      const v = cleanName(nameEl.value, '');
      if (v) {
        try { localStorage.setItem('df_nickname', v); } catch (e) { /* */ }
        return v;
      }
    }
    try { return cleanName(localStorage.getItem('df_nickname'), ''); } catch (e) { return ''; }
  }

  async function startMatch(cfg) {
    if (window.showBoardBoot) window.showBoardBoot();
    await Promise.race([
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
      new Promise(r => setTimeout(r, 120)),   /* 后台标签 rAF 不触发时兜底 */
    ]);   /* 让转圈先画出来 */
    cfg.nickname = readLocalNickname();

    lastConfig = cfg;
    window.__boardTheme = boardTheme;   /* 棋盘风格：modern 时地产消费 Props3DModern */
    /* 中途切风格后开局：该主题模型未预载时先补齐（幂等；board-boot 遮罩正好盖住加载过程） */
    if (window.__loadBoardTheme && ((boardTheme === 'modern' && !window.__modernReady) || (boardTheme === 'classic' && !window.__classicReady))) {
      try { await window.__loadBoardTheme(boardTheme); } catch (e) { /* 补载失败：3D 走既有回退 */ }
    }
    const { chars, humanChar, seats } = pickChars(cfg);
    $('#start-screen').classList.add('hidden');
    $('#game-screen').classList.remove('hidden');
    /* 尊重 ?auto=1&speed= 指定的测试倍速，不让 ui.loadSpeed() 覆盖 */
    const targetSpeed = (cfg && cfg.speed != null) ? cfg.speed : ui.loadSpeed();
    ui.applySpeed(targetSpeed, { persist: false });
    newGame(chars, humanChar, { startMoney: cfg.startMoney, maxRounds: cfg.maxRounds, nickname: cfg.nickname || '', allMax: cfg.allMax, seats });
    BGM.setMode('game');
    if (window.hideBoardBoot) window.hideBoardBoot();
    if (cfg.spectate) ui.toast('👀 观战模式：四位 AI 正在对决', '👀');
    if (seats) ui.toast(`🎮 同屏 ${seats.filter(s => !s.ai).length} 人局：轮到谁，谁来掷骰`, '🎮');
  }

  function restart() {
    // 同配置再来一局
    G.gameId++;            // 作废所有进行中的异步流程
    G.over = true;
    G.matchAborted = true;
    ui.abortTransient();   // 清理残留过场/等待
    $('#modal-root').innerHTML = '';
    $('#toasts').innerHTML = '';
    setTimeout(() => {
      G.over = false;
      if (!lastConfig) return;
      /* 联机局「再来一局」：房主用同一房间重新开局并广播给客人；此前会静默切成单机配置（客人全部失联） */
      if (lastConfig.net) {
        if (NET.active && NET.isHost && netState.guests.length) launchNetMatch();
        else backToMenu();
        return;
      }
      startMatch(lastConfig);
    }, 60);
  }

  function backToMenu() {
    /* 房主中途离场：先把当前名次广播给客人（他们立刻看到结算画面 + 「房主已离开」），再销毁连接。
     * 此前直接 destroy → 客人只看到连接断开 → 8 次重连全部失败（约 20~30s）才被告知可以回主菜单 */
    if (NET.active && NET.isHost && G.started && !G.over && G.players.length) {
      try {
        const ranking = G.players.slice().sort((a, b) => (a.alive !== b.alive) ? (a.alive ? -1 : 1) : (netWorth(b) - netWorth(a)));
        NET.broadcast({ t: 'chat', from: '系统', seat: -1, text: '🏠 房主已返回主菜单，本局到此结束' });
        NET.broadcast({ t: 'over', order: ranking.map(p => p.idx), worth: ranking.map(p => netWorth(p)), hostLeft: true });
      } catch (e) { /* 广播失败不影响回菜单 */ }
    }
    cancelReconnect();
    stopGuestWatchdog();
    guestStarting = false;
    lastGuestStartId = '';
    resetNetButtons();
    G.gameId++;
    G.over = true;
    G.started = false;
    G.matchAborted = true;
    ui.abortTransient();          // 解除掷骰等待 / 点选 / 残留过场
    $('#modal-root').innerHTML = '';
    $('#toasts').innerHTML = '';
    $('#game-screen').classList.add('hidden');
    $('#start-screen').classList.remove('hidden');
    /* 联机残留清理：不销毁 NET 的话，下一局单机里 decide() 仍会把 AI 座位的决策发给还连着的旧客人 */
    if (NET.active) { try { NET.destroy(); } catch (e) { /* */ } }
    window.__netGuest = false;
    window.__hostLeft = false;
    window.__seatCheck = null;
    hideReconnect();
    chatVisible(false);
    try { sessionStorage.removeItem('df_mp'); } catch (e) { /* */ }
    if (ui.refreshCareerBadge) { try { ui.refreshCareerBadge(); } catch (e) { /* */ } }
    BGM.setMode('menu');
  }

  /* 主菜单 -> 结算面板的返回按钮 */
  function hookGameOver() {
    const orig = ui.showGameOver;
    ui.showGameOver = async (ranking, humanWon) => {
      const r = await orig(ranking, humanWon);
      if (r === 'menu') { backToMenu(); return; }
      if (window.__netGuest) {
        /* 房主已离开（连接已销毁）：没有下一局可等，直接回主菜单 */
        if (!NET.active || window.__hostLeft) { backToMenu(); return; }
        /* 客人没有开局权：留在桌边等房主点「再来一局」（房主会重新广播 start） */
        ui.toast('⏳ 等待房主开始下一局…（也可返回主菜单）', '⏳');
        return;
      }
      restart();
    };
  }

  /* 调试参数：?auto=1&rounds=6&money=9000&players=2 直接开局，便于自动化测试 */
  function debugAutostart() {
    const q = new URLSearchParams(location.search);
    if (q.get('auto') !== '1') return;
    window.__auto = 'fired';
    const n = Math.max(2, Math.min(4, +q.get('players') || 4));
    const cfg = {
      aiCount: n - 1,
      humans: Math.max(1, Math.min(4, +q.get('humans') || 1)),   /* ?humans=2 → 同屏双人（自动化测试） */
      startMoney: +q.get('money') || 9000,
      maxRounds: q.get('rounds') != null ? +q.get('rounds') : 6,
      allMax: q.get('allmax') === '1',
      spectate: q.get('watch') === '1',
    };
    if (q.get('speed')) {
      cfg.speed = Math.max(1, Math.min(2.4, +q.get('speed') || 1));
      G.speed = cfg.speed;
    }
    selectedChar = q.get('char') || CHARACTERS[0].id;
    setTimeout(() => {
      window.__auto = 'starting';
      try { startMatch(cfg); window.__auto = 'started'; }
      catch (e) { window.__auto = 'err'; window.__autoErr = String(e && e.stack || e); }
      if (q.get('auction') != null && window.__forceAuction) {
        setTimeout(() => { window.__forceAuction(+q.get('auction')); }, 2500);
      }
    }, 300);
  }


  /* ================= 联机对战（Supabase Realtime 信令 + WebRTC P2P · 房主权威） ================= */
  const netState = { guests: [], hostRegistered: false, guestRegistered: false };
  const netBusy = { create: false, join: false, launch: false };
  let guestWatchdog = 0;
  let reconnecting = false;
  let reconnectTimer = 0;
  let reconnectGen = 0;

  function resetNetButtons() {
    netBusy.create = false;
    netBusy.join = false;
    netBusy.launch = false;
    ['#net-create', '#net-launch', '#net-join-btn'].forEach(sel => {
      const b = $(sel);
      if (b) b.disabled = false;
    });
  }
  function cancelReconnect() {
    reconnectGen++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
    reconnecting = false;
  }
  function stopGuestWatchdog() {
    if (guestWatchdog) { clearInterval(guestWatchdog); guestWatchdog = 0; }
  }
  function startGuestWatchdog() {
    stopGuestWatchdog();
    guestWatchdog = setInterval(() => {
      if (!NET.active || NET.isHost) return;
      if (!G.started || G.over || reconnecting) return;
      const idle = Date.now() - (window.__mpLastMsg || Date.now());
      if (idle > 22000) {
        guestReconnectLoop();
      } else if (idle > 12000) {
        showReconnect('网络不稳定，正在检测连接…');
      }
    }, 3000);
  }

  function closeLobby() {
    $('#net-lobby').classList.add('hidden');
    cancelReconnect();
    stopGuestWatchdog();
    guestStarting = false;
    lastGuestStartId = '';
    resetNetButtons();
    if (NET.active) { NET.destroy(); }
  }
  function renderGuests() {
    const box = $('#net-guests');
    if (!box) return;
    if (!netState.guests.length) { box.innerHTML = '<div class="net-hint">等待玩家加入…</div>'; return; }
    box.innerHTML = netState.guests.map(g => {
      const c = CHARACTERS.find(x => x.id === g.charId) || CHARACTERS[0];
      return `<div class="net-guest"><span>${c.emoji}</span><b>${escapeHTML(g.name)}</b><span class="dim">已加入（${g.seat + 1} 号位）</span></div>`;
    }).join('');
  }
  function mySide(m) {
    if (NET.isHost) return m.seat === 0;
    return m.seat === NET.mySeat;
  }
  function appendChat(m, opts = {}) {
    const feed = $('#chat-feed');
    if (!feed) return;
    const own = opts.own != null ? opts.own : mySide(m);
    const sticker = /^[\u{1F000}-\u{1FAFF}\u{2190}-\u{27BF}\u{FE0F}]+$/u.test(m.text);
    const d = document.createElement('div');
    d.className = 'chat-line ' + (own ? 'own' : 'other');
    if (m.seat >= 0) {
      const p = G.players[m.seat];
      if (p) d.style.setProperty('--pc', playerColor(p));
    }
    const safeText = escapeHTML(m.text), safeFrom = escapeHTML(m.from);
    d.innerHTML = `<span class="cb">${sticker ? `<span class="sticker">${safeText}</span>` : safeText}</span><b>${safeFrom}</b>`;
    /* 仅在接近底部（或本机发言）时自动滚底，避免回翻历史聊天时被新消息强行拉回 */
    const nearBottom = (feed.scrollHeight - feed.scrollTop - feed.clientHeight) <= 36;
    feed.appendChild(d);
    while (feed.children.length > 60) feed.firstChild.remove();
    if (nearBottom || own) feed.scrollTop = feed.scrollHeight;
    if (sticker) stickerPop(safeText, safeFrom);
  }
  function stickerPop(text, from) {
    const host3d = document.getElementById('board-center');
    if (!host3d) return;
    const d = document.createElement('div');
    d.className = 'sticker-pop';
    d.innerHTML = `<span>${text}</span><i>${from}</i>`;
    host3d.appendChild(d);
    SFX.click();
    setTimeout(() => d.remove(), 1600);
  }
  function chatVisible(v) { $('#chat-panel').classList.toggle('hidden', !v); }
  /* 远端文本消毒：昵称/聊天来自客人浏览器，经 pname()/appendChat 进入 innerHTML —— 不转义即是 P2P 局内 XSS */
  function escapeHTML(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function cleanName(s, fallback) {
    const v = String(s == null ? '' : s).replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, 10);
    return v || fallback;
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* 回退到 execCommand */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (e) {
      return false;
    }
  }

  function registerHostHandlers() {
    if (netState.hostRegistered) return;
    netState.hostRegistered = true;
    NET.on('drop', seat => {
      if (G.started && G.players[seat] && G.players[seat].alive && !G.players[seat].ai) {
        ui.toast(`⚠️ ${pname(G.players[seat])} 连接断开，90 秒内重连可续玩，期间行动将等待`, '⚠️');
      } else if (NET.active) {
        const g = netState.guests.find(x => x.seat === seat);
        if (g) ui.toast(`⚠️ ${g.name} 连接断开，等待重连…`, '⚠️');
      }
    });
    NET.on('waiting', seat => {
      if (G.players[seat]) ui.toast(`⏳ 等待 ${pname(G.players[seat])} 重连响应…`, '⏳');
    });
    NET.on('rejoin', seat => {
      const p = G.players[seat];
      if (p) {
        /* 宽限到期已交 AI 的座位，人回来了就把控制权还回去 */
        if (p.ai) { p.ai = false; ui.updatePlayers(); }
        ui.toast(`✅ ${pname(p)} 已重连，对局继续`, '✅');
        NET.broadcast({ t: 'chat', from: '系统', seat: -1, text: `${pname(p)} 重新连接成功` });
        appendChat({ from: '系统', text: `${pname(p)} 重新连接成功` });
      }
      NET.sendSync();
    });
    NET.on('hello', (m, conn) => {
      /* 座位号回收复用：在 1..3 找未被占用的最小号，避免「先到先离后到者撞号顶连接」 */
      const takenSeats = new Set(netState.guests.map(g => g.seat));
      let seat = -1;
      for (let s = 1; s <= 3; s++) { if (!takenSeats.has(s)) { seat = s; break; } }
      if (seat < 0) { conn.send(JSON.stringify({ t: 'welcome', seat: -1 })); return { seat: -1 }; }
      const taken = new Set([selectedChar, ...netState.guests.map(g => g.charId)]);
      const validReqChar = m.charId && CHARACTERS.some(c => c.id === m.charId) && !taken.has(m.charId);
      const fallbackChar = CHARACTERS.find(c => !taken.has(c.id)) || CHARACTERS[0];
      const cid = validReqChar ? m.charId : fallbackChar.id;
      /* 昵称在此消毒一次：之后经 snapshot/pname 进入所有端的 log/toast/面板 innerHTML */
      const cleanNick = cleanName(m.name, '玩家' + (seat + 1));
      netState.guests.push({ seat, name: cleanNick, charId: cid });
      renderGuests();
      return { seat, charId: cid, name: cleanNick };
    });
    NET.on('leave', seat => {
      netState.guests = netState.guests.filter(x => x.seat !== seat);
      renderGuests();
      if (G.started && !G.over && G.players[seat] && G.players[seat].alive) {
        const p = G.players[seat];
        p.ai = true;
        ui.toast(`🌐 ${pname(p)} 离开（宽限已过），改由 AI 接管`, '🌐');
        ui.updatePlayers();
        /* 引擎可能正卡在该座位的掷骰等待上：替它掷一次，回合流才能继续 */
        if (G.players[G.cur] === p) { if (ui.fireRemoteRoll) ui.fireRemoteRoll(p.idx); else ui.tryFireRoll(); }
      }
    });
    NET.on('chat', appendChat);
    NET.on('roll', m => {
      if (!G.started || G.over || G.propBusy) return;
      if (G.players[G.cur] && G.players[G.cur].idx === m.seat) {
        if (ui.fireRemoteRoll) ui.fireRemoteRoll(m.seat); else ui.tryFireRoll();
      }
    });
    NET.on('prop', m => {
      const seat = m.seat;
      if (!G.started || G.over || G.propBusy || !G.players[G.cur] || G.players[G.cur].idx !== seat) return;
      const p = G.players[seat];
      if (!p || p.ai || !p.alive) return;
      /* 只在掷骰前阶段受理（优先校验权威 rollPending），杜绝客人掷骰后补用护身符/均富卡 */
      const rb = document.getElementById('btn-roll');
      const canPreRoll = (typeof ui.rollPending === 'function')
        ? ui.rollPending()
        : !!(rb && rb.classList.contains('show'));
      if (!canPreRoll) { NET.toSeat(seat, { t: 'ui', fn: 'toast', args: ['只能在掷骰前使用道具', '🚫'] }); return; }
      const gid = G.gameId;
      /* 道具体系 2.0 白名单（漏改 = 客人静默失败）：
       *   无目标状态类：shield/equal/insurance/bailiff/piggy
       *   选格类（房主用 ui.propTargetFilter 同一套规则复核）：block/demo/sweeper/rush
       *   选人类（房主用 ui.propPlayerFilter 复核；窃贼卡随机偷哪件只在房主侧 rnd）：thief/frame */
      const STATE_KEYS = ['shield', 'equal', 'insurance', 'bailiff', 'piggy'];
      const TILE_KEYS = ['block', 'demo', 'sweeper', 'rush'];
      const PLAYER_KEYS = ['thief', 'frame'];
      if (!PROPS[m.key] || (p.props[m.key] || 0) <= 0) {
        NET.toSeat(seat, { t: 'ui', fn: 'toast', args: ['你没有这个道具', '🚫'] });
        return;
      }
      if (m.key === 'dice') {
        if (p.forcedDice != null) {
          NET.toSeat(seat, { t: 'ui', fn: 'toast', args: ['遥控骰子已设定', '🚫'] });
          return;
        }
        G.propBusy = true;
        if (ui.syncActionLocks) ui.syncActionLocks();
        NET.askSeat(seat, { kind: 'number' }).then(v => {
          if (G.gameId === gid) {
            G.propBusy = false;
            if (ui.syncActionLocks) ui.syncActionLocks();
          }
          if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 6
              && G.gameId === gid && G.started && !G.over && !G.propBusy
              && G.players[G.cur] === p && p.alive && !p.ai
              && (typeof ui.rollPending !== 'function' || ui.rollPending())
              && (p.props.dice || 0) > 0) {
            return useProp(gid, p, 'dice', v);
          }
        }).catch(() => {
          if (G.gameId === gid) {
            G.propBusy = false;
            if (ui.syncActionLocks) ui.syncActionLocks();
          }
        });
      } else if (STATE_KEYS.includes(m.key)) {
        useProp(gid, p, m.key);
      } else if (TILE_KEYS.includes(m.key)) {
        /* 客人已在本地棋盘点选目标格并上报格号；房主用同一套规则复核后执行（不信任客人端） */
        const f = ui.propTargetFilter ? ui.propTargetFilter(m.key, p) : null;
        const arg = m.arg;
        if (f && typeof arg === 'number' && Number.isInteger(arg) && arg >= 0 && arg < BOARD.length && f(arg)) {
          useProp(gid, p, m.key, arg);
        } else {
          NET.toSeat(seat, { t: 'ui', fn: 'toast', args: ['目标格已失效，请重新选择', '🚫'] });
        }
      } else if (PLAYER_KEYS.includes(m.key)) {
        /* 客人上报目标座位号；房主复核（存活/非本人/窃贼卡须有可偷库存/诬陷卡目标未在押） */
        const arg = m.arg;
        if (ui.propPlayerFilter && typeof arg === 'number' && Number.isInteger(arg) && arg >= 0 && arg < G.players.length && ui.propPlayerFilter(m.key, p, arg)) {
          useProp(gid, p, m.key, arg);
        } else {
          NET.toSeat(seat, { t: 'ui', fn: 'toast', args: ['目标玩家已失效，请重新选择', '🚫'] });
        }
      } else {
        ui.toast('未知道具指令', '🚫');
      }
    });
  }

  function showReconnect(text, { final = false } = {}) {
    let ov = document.getElementById('reconnect');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'reconnect';
      document.body.appendChild(ov);
    }
    ov.dataset.final = final ? '1' : '0';
    /* 遮罩始终给出「返回主菜单」出口；文案经 textContent 写入杜绝 XSS */
    ov.innerHTML = `<div class="rc-box">${final ? '' : '<div class="rc-spin"></div>'}<div class="rc-t">${final ? '🔌 连接已断开' : '⚠️ 连接中断'}</div><div class="rc-s"></div>` +
      `<div style="margin-top:16px"><button class="btn btn-ghost btn-mini" id="rc-menu">🏠 返回主菜单</button></div></div>`;
    const sub = ov.querySelector('.rc-s');
    if (sub) sub.textContent = String(text == null ? '' : text);
    ov.classList.add('show');
    const b = ov.querySelector('#rc-menu');
    if (b) b.onclick = () => { hideReconnect(); main.backToMenu(); };
  }
  function hideReconnect() {
    const ov = document.getElementById('reconnect');
    if (ov) ov.remove();
  }
  function hideTransientReconnect() {
    if (reconnecting) return;
    const ov = document.getElementById('reconnect');
    if (ov && ov.dataset.final !== '1') ov.remove();
  }

  function guestReconnectLoop() {
    if (reconnecting) return;
    const raw = sessionStorage.getItem('df_mp');
    if (!raw) { showReconnect('会话丢失，请返回主菜单重新加入', { final: true }); return; }
    let ses = null;
    try { ses = JSON.parse(raw); } catch (e) { ses = null; }
    if (!ses || typeof ses !== 'object' || !ses.code) {
      try { sessionStorage.removeItem('df_mp'); } catch (e) { /* */ }
      showReconnect('会话数据异常，请返回主菜单重新加入', { final: true });
      return;
    }
    ses.code = cleanName(ses.code, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    ses.name = cleanName(ses.name, '客人');
    if (ses.code.length < 4) {
      showReconnect('房间码无效，请返回主菜单重新加入', { final: true });
      return;
    }
    /* 刷新/被回收后 window.__mpToken 已丢：从会话存档回填，hello 才能带上重连凭证 */
    if (ses.token && !window.__mpToken) window.__mpToken = ses.token;
    reconnecting = true;
    const rgen = ++reconnectGen;
    let attempts = 0;
    const tryOnce = () => {
      if (rgen !== reconnectGen) return;
      attempts++;
      showReconnect(`正在重连 ${ses.code}（第 ${attempts} 次尝试）…`);
      registerGuestHandlers();
      NET.join(ses.code, ses.name, null, welcome => {
        if (rgen !== reconnectGen) return;
        reconnecting = false;
        window.__mpLastMsg = Date.now();
        if (welcome.seat >= 0) {
          try { sessionStorage.setItem('df_mp', JSON.stringify({ code: ses.code, name: ses.name, seat: welcome.seat, token: welcome.token || ses.token })); } catch (e) { /* */ }
          hideReconnect();
          /* 对局中的重连：房主随后会下发 start 快照重建棋盘（见 net.js hello 重连分支）；
           * 房主已在大厅（对局已结束）：按新客人身份留在大厅等下一局 */
          if (!welcome.rejoin) {
            showReconnect('房主当前不在对局中，已回到房间大厅等待下一局', { final: true });
          }
          NET.sendChat('我重新连接上了！');
        } else {
          showReconnect('房间已满或状态异常，请返回主菜单', { final: true });
        }
      }, () => {
        if (rgen !== reconnectGen) return;
        if (attempts < 8) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = 0;
            tryOnce();
          }, 2500);
        } else {
          reconnecting = false;
          showReconnect('多次重连失败：请检查网络后重试，或返回主菜单', { final: true });
        }
      }, null, () => {
        if (rgen === reconnectGen) showReconnect(`正在重连 ${ses.code}（第 ${attempts} 次尝试）…`);
      });
    };
    tryOnce();
  }

  function registerGuestHandlers() {
    if (netState.guestRegistered) return;
    netState.guestRegistered = true;
    const onHostAlive = () => {
      window.__mpLastMsg = Date.now();
      if (!reconnecting) hideTransientReconnect();
    };
    NET.on('start', m => guestStart(m));
    NET.on('chat', m => appendChat(m));
    NET.on('hb', onHostAlive);
    NET.on('sync', onHostAlive);
    NET.on('destroy', () => {
      stopGuestWatchdog();
      guestStarting = false;
      lastGuestStartId = '';
    });
    /* 与房主断开：走重连循环 */
    NET.on('kicked', () => {
      if (!G.started || G.over) {
        /* 房主离场前已广播终局名次 → 结算画面正在展示：不要把人立刻甩回主菜单，让他看完名次自己点「返回主菜单」 */
        if (G.over && window.__hostLeft) {
          try { NET.destroy(); } catch (e) { /* */ }
          ui.toast('🔌 房主已离开房间，本局结束', '🔌');
          return;
        }
        hideReconnect(); main.backToMenu(); return;
      }
      ui.toast('与房主的连接已断开，尝试重连…', '🔌');
      guestReconnectLoop();
    });
    /* 房主广播的终局名次：客人也能看到结算画面 */
    NET.on('over', m => {
      if (!m || !Array.isArray(m.order)) return;
      const ranking = m.order.map(i => G.players[i]).filter(Boolean);
      if (!ranking.length) return;
      G.over = true;
      window.__hostLeft = !!m.hostLeft;
      /* 生涯档案：客机不跑对局逻辑，用房主附带的单局统计折叠自己座位；房主离场 = 中止局，不计入 */
      if (Array.isArray(m.stats)) G.stats = m.stats;
      if (m.token) G.matchToken = m.token;
      G.demoMode = false;
      G.matchAborted = !!m.hostLeft;
      ui.abortTransient();   /* 房主离场时客人可能正停在某个等待弹窗 / 过场上 */
      const myIdx = (NET.mySeat >= 0) ? NET.mySeat : (typeof G.localIdx === 'number' ? G.localIdx : -1);
      const myWin = ranking[0].idx === myIdx;
      if (myWin) SFX.win(); else SFX.lose();
      if (m.hostLeft) ui.toast('🏠 房主已返回主菜单，本局到此结束', '🏠');
      ui.showGameOver(ranking, myWin);   /* 经 hookGameOver 包裹：再来一局/回菜单 → 客人统一回到大厅 */
    });
  }

  let guestInputWired = false;
  let guestStarting = false;
  let lastGuestStartId = '';
  async function guestStart(m) {
    if (!m || !m.snap) return;
    const sid = m.startId ? String(m.startId) : '';
    /* 防重放/并发重叠：忽略重复 startId 或正在执行中的非重连 start（重连始终放行） */
    if (!m.rejoin) {
      if (sid && sid === lastGuestStartId) return;
      if (guestStarting) return;
    }
    if (sid) lastGuestStartId = sid;
    guestStarting = true;
    cancelReconnect();
    /* 在异步加载主题与初始化 3D 场景之前先亮起遮罩，避免卡顿裸露 */
    if (window.showBoardBoot) window.showBoardBoot();
    await Promise.race([
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
      new Promise(r => setTimeout(r, 120)),
    ]);
    try {
      /* 房主主题与本机预载主题不一致时，先按清单动态补载该主题的模型（幂等） */
      const th = (m.cfg && m.cfg.theme) || 'classic';
      if (window.__loadBoardTheme && ((th === 'modern' && !window.__modernReady) || (th === 'classic' && !window.__classicReady))) {
        try { await window.__loadBoardTheme(th); } catch (e) { /* 补载失败：3D 走既有回退 */ }
      }
      if (typeof m.mySeat === 'number' && m.mySeat >= 0 && NET.setMySeat) {
        NET.setMySeat(m.mySeat);
      }
      try {
        const ses = JSON.parse(sessionStorage.getItem('df_mp') || 'null');
        if (ses) {
          if (ses.name) window.__myName = ses.name;
          if (NET.mySeat >= 0 && ses.seat !== NET.mySeat) {
            ses.seat = NET.mySeat;
            sessionStorage.setItem('df_mp', JSON.stringify(ses));
          }
        }
      } catch (e) { /* */ }

      const snap = m.snap;
      G.gameId++;                          /* 作废客人本地可能残留的异步 UI 流程 */
      G.maxRounds = m.cfg.maxRounds;
      G.players = snap.players.map(sp => ({
        idx: sp.idx, charId: sp.charId, name: null, ai: !!sp.ai,
        money: 0, pos: 0, alive: true, inJail: false, jailTurns: 0,
        skipNext: 0, detained: false, custody: false, honorTag: null,
        shield: false, insurance: false, bailiff: false, piggy: false,
        forcedDice: null, bailCards: 0, props: {},
      }));
      G.tiles = snap.tiles.map(t => ({ owner: t.owner, level: t.level }));
      if (NET.applySnapshot) NET.applySnapshot(snap);
      G.localIdx = NET.mySeat;
      G.demoMode = false;
      G.matchAborted = false;
      G.started = true; G.over = false;
      window.__mpLastMsg = Date.now();
      ui.abortTransient();
      ui.applySpeed(ui.loadSpeed(), { persist: false });
      window.__netGuest = true;
      window.__hostLeft = false;
      hideReconnect();
      $('#net-lobby').classList.add('hidden');
      $('#start-screen').classList.add('hidden');
      $('#game-screen').classList.remove('hidden');
      chatVisible(true);
      window.__boardTheme = (m.cfg && m.cfg.theme === 'modern') ? 'modern' : 'classic';   /* 客人场景跟房主主题 */
      ui.initGameScene();
      /* 还原已破产/在押/净化态棋子与当前回合阶段（解决重连后 #btn-roll 丢失或幽灵死棋） */
      G.players.forEach(p => {
        if (!p.alive) {
          if (NET.markTokenRemoved) NET.markTokenRemoved(p.idx);
          ui.removeToken(p);
        } else if (p.inJail || p.custody) {
          ui.setTokenHidden(p.idx, true);
        }
      });
      if (G.cur >= 0 && G.players[G.cur]) {
        ui.setActive(G.cur);
        const ph = snap.phase || (snap.rollPending ? 'preroll' : '');
        if (ph) ui.setPhase(ph, G.players[G.cur]);
      }
      SFX.unlock(); BGM.setMode('game');
      startGuestWatchdog();
      ui.toast(m.rejoin ? '✅ 已重连，对局恢复' : '🌐 联机对局开始！轮到谁由房主同步', '🌐');
      /* 客人的按钮掷骰转发房主（空格键由 uix.js 统一带完整弹窗/输入框/PSA/propBusy 守卫处理） */
      if (!guestInputWired) {
        guestInputWired = true;
        $('#btn-roll').addEventListener('click', () => {
          const rb = $('#btn-roll');
          if (window.__netGuest && rb && rb.classList.contains('show') && !rb.disabled && !G.propBusy) {
            NET.toHost({ t: 'roll' });
          }
        });
      }
      wireChatInput();
      /* 告知房主本端场景已就绪：房主据此补发最新 sync 并重放断线期间挂起的 ask 弹窗 */
      NET.toHost({ t: 'ready' });
    } finally {
      guestStarting = false;
      if (window.hideBoardBoot) window.hideBoardBoot();
    }
  }

  async function launchNetMatch() {
    if (netBusy.launch) return;
    const guests = netState.guests.slice(0, 3).sort((a, b) => a.seat - b.seat);
    if (!guests.length) {
      $('.net-hint', $('#net-host-box')).textContent = '还没有玩家加入，请先分享房间码';
      return;
    }
    netBusy.launch = true;
    const launchBtn = $('#net-launch');
    if (launchBtn) launchBtn.disabled = true;
    if (window.showBoardBoot) window.showBoardBoot();
    await Promise.race([
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
      new Promise(r => setTimeout(r, 120)),
    ]);
    try {
      /* 玩家中途切换棋盘风格后开局：该主题模型可能没预载，动态补齐再开 */
      if (window.__loadBoardTheme && ((boardTheme === 'modern' && !window.__modernReady) || (boardTheme === 'classic' && !window.__classicReady))) {
        try { await window.__loadBoardTheme(boardTheme); } catch (e) { /* 补载失败：3D 走既有回退 */ }
      }
      /* 座位紧凑重排到 1..guests.length，并同步刷新 net.js 内部所有座位表（消除退房/再来一局后的座位错位） */
      const remap = [];
      guests.forEach((g, k) => {
        const target = k + 1;
        if (g.seat !== target) {
          remap.push([g.seat, target]);
          g.seat = target;
        }
      });
      if (remap.length && NET.remapSeats) {
        NET.remapSeats(remap);
        renderGuests();
      }

      const hostNick = readLocalNickname();
      if (NET.setHostName) NET.setHostName(hostNick);
      window.__myName = hostNick || '房主';

      const chars = [selectedChar];
      const seatsCfg = [{ idx: 0, ai: false, name: hostNick || null }];
      guests.forEach(g => {
        chars.push(g.charId);
        seatsCfg.push({ idx: g.seat, ai: false, name: g.name });
      });
      const total = Math.min(4, Math.max(1 + guests.length, 1 + aiCount));
      const pool = CHARACTERS.map(c => c.id).filter(id => !chars.includes(id));
      while (chars.length < total && pool.length) {
        chars.push(pool.shift());
        seatsCfg.push({ idx: chars.length - 1, ai: true, name: null });
      }
      lastConfig = { net: true, seats: seatsCfg, chars, startMoney: +$('#opt-money').value, maxRounds: +$('#opt-rounds').value };
      $('#net-lobby').classList.add('hidden');
      $('#start-screen').classList.add('hidden');
      $('#game-screen').classList.remove('hidden');
      chatVisible(true);
      ui.applySpeed(ui.loadSpeed(), { persist: false });
      window.__boardTheme = boardTheme;   /* 棋盘风格随房主：本地场景 + 广播给客人 */
      window.__seatCheck = p => !NET.isRemoteSeat(p.idx);
      /* 在 newGame() 之前安装镜像并暂挂广播：捕获开局首回合 phase，同时不向尚未收到 start 的客人乱发早产消息 */
      NET.installMirror({ hold: true });
      newGame(chars, selectedChar, {
        startMoney: lastConfig.startMoney,
        maxRounds: lastConfig.maxRounds,
        nickname: hostNick || '',
        seats: seatsCfg,
      });
      if (window.SUPA_RTC) SUPA_RTC.setPlaying(true);   /* 房间状态 → playing（心跳上报） */
      NET.broadcastStart({ maxRounds: lastConfig.maxRounds, theme: boardTheme });
      NET.broadcast({ t: 'chat', from: '系统', seat: -1, text: '对局开始！祝各位发财！' });
      BGM.setMode('game');
      appendChat({ from: '系统', text: '对局开始！祝各位发财！' });
      wireChatInput();
    } finally {
      netBusy.launch = false;
      if (launchBtn) launchBtn.disabled = false;
      if (window.hideBoardBoot) window.hideBoardBoot();
    }
  }

  function wireChatInput() {
    const feed = $('#chat-emoji');
    if (!feed || feed.childElementCount) return;
    ['👍', '😂', '😭', '🎉', '😱', '🔨', '💰', '🙏'].forEach(em => {
      const b = document.createElement('button');
      b.textContent = em;
      b.onclick = () => NET.sendChat(em);
      feed.appendChild(b);
    });
    $('#chat-send').onclick = () => {
      const inp = $('#chat-input');
      const v = inp.value.trim();
      if (v) { NET.sendChat(v); inp.value = ''; }
    };
    $('#chat-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') { const v = $('#chat-input').value.trim(); if (v) { NET.sendChat(v); $('#chat-input').value = ''; } }
    });
  }

  function getLiveRoomCode() {
    const c = (NET.code || ($('#net-code') && $('#net-code').textContent) || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,5}$/.test(c) ? c : '';
  }

  function netLobbyInit() {
    $('#btn-net').addEventListener('click', () => {
      resetNetButtons();
      $('#net-lobby').classList.remove('hidden');
      $('#net-chooser').classList.remove('hidden');
      $('#net-host-box').classList.add('hidden');
      $('#net-join-box').classList.add('hidden');
    });
    $('#net-close').addEventListener('click', closeLobby);
    $('#net-cancel').addEventListener('click', closeLobby);
    $('#net-join-cancel').addEventListener('click', closeLobby);

    /* 复制房间码 / 邀请链接（index.html 可选按钮） */
    const copyCodeBtn = $('#net-copy-code');
    if (copyCodeBtn) {
      copyCodeBtn.addEventListener('click', async () => {
        const code = getLiveRoomCode();
        if (!code) { ui.toast('房间码尚未生成，请稍候', '⏳'); return; }
        const ok = await copyToClipboard(code);
        SFX.click();
        ui.toast(ok ? `📋 已复制房间码：${code}` : `房间码：${code}（请手动复制）`, '📋');
      });
    }
    const copyLinkBtn = $('#net-copy-link');
    if (copyLinkBtn) {
      copyLinkBtn.addEventListener('click', async () => {
        const code = getLiveRoomCode();
        if (!code) { ui.toast('房间码尚未生成，请稍候', '⏳'); return; }
        const url = location.origin + location.pathname + '?join=' + encodeURIComponent(code);
        const ok = await copyToClipboard(url);
        SFX.click();
        ui.toast(ok ? '🔗 已复制邀请链接，发给好友即可一键加入' : `邀请链接：${url}`, '🔗');
      });
    }

    $('#net-create').addEventListener('click', () => {
      if (netBusy.create) return;
      netBusy.create = true;
      const createBtn = $('#net-create');
      if (createBtn) createBtn.disabled = true;
      SFX.unlock();
      const hostNick = readLocalNickname();
      /* 房间配置（Supabase mp_rooms 表）：创建房间时随码写入 */
      window.__netCfg = { theme: boardTheme, maxRounds: +$('#opt-rounds').value, startMoney: +$('#opt-money').value, hostName: hostNick };
      $('#net-chooser').classList.add('hidden');
      $('#net-host-box').classList.remove('hidden');
      $('#net-code').textContent = '·····';
      netState.guests = [];
      renderGuests();
      registerHostHandlers();
      NET.host(code => {
        netBusy.create = false;
        if (createBtn) createBtn.disabled = false;
        $('#net-code').textContent = code;
        NET.startHeartbeat();
      }, errType => {
        netBusy.create = false;
        if (createBtn) createBtn.disabled = false;
        $('#net-code').textContent = '失败';
        $('.net-hint', $('#net-host-box')).textContent = '联机服务连接失败（' + errType + '），请检查网络后重试';
      });
    });
    $('#net-launch').addEventListener('click', () => {
      if (!NET.active || !NET.isHost || netBusy.launch) return;
      launchNetMatch();
    });
    $('#net-join-open').addEventListener('click', () => {
      resetNetButtons();
      $('#net-chooser').classList.add('hidden');
      $('#net-join-box').classList.remove('hidden');
      const nameInp = $('#net-join-name');
      if (nameInp && !nameInp.value) {
        const saved = readLocalNickname();
        if (saved) nameInp.value = saved;
      }
      $('#net-waiting').textContent = '加入后将自动分配角色';
    });
    $('#net-join-btn').addEventListener('click', () => {
      if (netBusy.join) return;
      const code = cleanName($('#net-join-code').value, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
      const name = cleanName($('#net-join-name').value, '客人');
      $('#net-join-code').value = code;
      if (code.length < 4) { $('#net-waiting').textContent = '请输入 5 位房间码'; return; }
      netBusy.join = true;
      const joinBtn = $('#net-join-btn');
      if (joinBtn) joinBtn.disabled = true;
      SFX.unlock();
      $('#net-waiting').textContent = '连接中…';
      registerGuestHandlers();
      window.__myName = name;
      NET.join(code, name, null, welcome => {
        if (welcome.seat < 0) {
          netBusy.join = false;
          if (joinBtn) joinBtn.disabled = false;
          $('#net-waiting').textContent = '房间已满（最多 3 位客人）';
          return;
        }
        window.__netGuest = true;
        try { sessionStorage.setItem('df_mp', JSON.stringify({ code, name, seat: welcome.seat, token: welcome.token || null })); } catch (e) { /* */ }
        const c = CHARACTERS.find(x => x.id === welcome.charId) || CHARACTERS[0];
        if (welcome.chatLog && welcome.chatLog.length) {
          welcome.chatLog.forEach(cm => appendChat(cm));
        }
        if (welcome.rejoin) {
          /* 对局中重连：房主紧随 welcome 下发 start 快照 → guestStart 重建棋盘并隐藏大厅 */
          $('#net-waiting').textContent = '✅ 重连成功，正在恢复对局…';
          setTimeout(() => {
            if (!(G.started && G.players.length)) {
              netBusy.join = false;
              if (joinBtn) joinBtn.disabled = false;
              $('#net-waiting').textContent = '⚠️ 未收到房主的对局快照，请让房主重新分享或重建房间';
            }
          }, 5000);
          return;
        }
        $('#net-waiting').innerHTML = `✅ 已加入！你的角色：<b style="color:${c.color}">${c.emoji} ${c.name}</b>，等待房主开始…`;
      }, errType => {
        netBusy.join = false;
        if (joinBtn) joinBtn.disabled = false;
        $('#net-waiting').textContent = '加入失败：' + errType + '（确认房间码与房主在线）';
      }, null, st => {
        $('#net-waiting').textContent = '连接中…（第 ' + st + ' 次尝试）';
      });
    });

    /* 支持 ?join=CODE 邀请链接直达加入界面 */
    try {
      const q = new URLSearchParams(location.search);
      if (q.get('auto') !== '1') {
        const jc = cleanName(q.get('join'), '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
        if (jc.length >= 4) {
          $('#net-lobby').classList.remove('hidden');
          $('#net-chooser').classList.add('hidden');
          $('#net-host-box').classList.add('hidden');
          $('#net-join-box').classList.remove('hidden');
          const codeInp = $('#net-join-code');
          if (codeInp) codeInp.value = jc;
          const nameInp = $('#net-join-name');
          if (nameInp && !nameInp.value) {
            const saved = readLocalNickname();
            if (saved) nameInp.value = saved;
          }
          $('#net-waiting').textContent = `已填入邀请房间码 ${jc}，输入昵称即可加入`;
        }
      }
    } catch (e) { /* */ }
  }

  /* ================= 移动端（纯表现层：不触碰对局逻辑） ================= */
  /* 1) 棋盘风格选中态回显：boardTheme 已从 df_theme 恢复，但 #opt-board 的 .on 仍停在页面默认（经典古风）。
   *    手机上无 hover 提示，选中态是玩家唯一能看到的持久化反馈，必须与实际生效值一致。 */
  function syncBoardThemeUI() {
    $$('#opt-board button').forEach(x => x.classList.toggle('on', x.dataset.bt === boardTheme));
  }
  /* 2) 横屏门禁与自适应缩放：
   *    - html.is-touch 标记触屏设备，供 CSS 保障触控热区与角色简介展示
   *    - html.stage-short 标记矮舞台（横屏后高度 ≤520px）供 CSS 压缩顶栏 / 快报条
   *    - --cr-modal-scale 专供生涯图鉴 .cr-modal（等比对齐桌面 830px）
   *    - --modal-scale 专供常规交互弹窗（下限 0.85，保证手机横屏文字与按钮清晰可点）
   *    - 不直接重复调用原始 V3D.resize()，交给 V3D 的 ResizeObserver 节流处理（若暴露 V3D.onResize 则安全触发） */
  function setupOrientationGate() {
    const body = document.body, rootEl = document.documentElement;
    const coarse = () => {
      try { return matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints || 0) > 0; } catch (e) { return false; }
    };
    const fitStage = () => {
      const w = window.innerWidth || 0, h = window.innerHeight || 0;
      const isTouch = coarse();
      rootEl.classList.toggle('is-touch', isTouch);
      const portrait = !!(w && h && h > w && isTouch);
      body.classList.toggle('portrait-gate', portrait);
      const gate = document.getElementById('rotate-gate');
      if (gate) gate.setAttribute('aria-hidden', portrait ? 'false' : 'true');
      rootEl.classList.toggle('stage-short', !portrait && h > 0 && h <= 520);
      const crModalScale = h > 0 ? Math.min(1, (h * 0.94) / 830) : 1;
      const modalScale = h > 0 ? Math.max(0.85, Math.min(1, (h * 0.94) / 520)) : 1;
      rootEl.style.setProperty('--cr-modal-scale', crModalScale.toFixed(3));
      rootEl.style.setProperty('--modal-scale', modalScale.toFixed(3));
      rootEl.style.setProperty('--m-scale', crModalScale.toFixed(3));
      window.__stage = { w, h, rotated: false };
      try { if (typeof V3D !== 'undefined' && V3D && typeof V3D.onResize === 'function') V3D.onResize(); } catch (e) { /* 3D 未就绪 */ }
    };
    let timer = 0;
    const schedule = () => { fitStage(); clearTimeout(timer); timer = setTimeout(fitStage, 120); };   /* 立即一次 + 旋转后尺寸稳定再一次 */
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    /* 回前台全量刷新：后台标签 rAF 冻结会让 tweenCash 停在中间值、面板滞后于引擎 */
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && typeof ui !== 'undefined' && G && G.started && !G.over) {
        try { ui.updatePlayers(); ui.updateHUD(); } catch (e) { /* */ }
      }
    });
    fitStage();
    let lockTried = false;
    window.addEventListener('pointerdown', () => {
      if (lockTried || !coarse()) return;
      lockTried = true;
      try {
        const so = window.screen && screen.orientation;
        if (so && typeof so.lock === 'function') { const p = so.lock('landscape'); if (p && p.catch) p.catch(() => {}); }
      } catch (e) { /* 不支持 / 非全屏拒绝：靠遮罩引导用户手动旋转 */ }
    }, { passive: true });
  }

  /* 每一步独立 try：任何一步抛错只记录、不连带跳过后续
   * （曾因 bgm.js 一个 ReferenceError 让 debugAutostart / 排行榜按钮 / 联机大厅全部被跳过） */
  function init() {
    const step = (name, fn) => {
      try { fn(); } catch (e) {
        window.__initErr = (window.__initErr ? window.__initErr + '\n' : '') + name + ': ' + String(e && e.stack || e);
        console.error('[init] ' + name + ' 失败', e);
      }
    };
    step('charCards', buildCharCards);
    step('bindStart', bindStart);
    step('boardThemeUI', syncBoardThemeUI);
    step('orientationGate', setupOrientationGate);
    step('chrome', () => ui.bindChrome());
    step('gameOver', hookGameOver);
    step('sfx', () => SFX.loadSamples());
    step('bgm', () => BGM.setMode('menu'));   // 主界面音乐（首次手势后自动起播）
    window.__initStage = 'before-auto';
    step('nickname', () => {
      const ne = document.getElementById('opt-name');
      if (ne) ne.value = localStorage.getItem('df_nickname') || '';
    });
    step('netLobby', netLobbyInit);
    step('records', () => {
      const rb = document.getElementById('btn-records');
      if (rb) rb.addEventListener('click', () => ui.showLeaderboard());
    });
    step('career', () => {
      const cb = document.getElementById('btn-career');
      if (cb) cb.addEventListener('click', () => ui.showCareer());
      if (ui.refreshCareerBadge) ui.refreshCareerBadge();
    });
    step('autostart', debugAutostart);
    window.__initStage = 'done';
  }

  /* 脚本由首屏加载器在 DOMContentLoaded 之后注入执行，此时事件已过，需直接启动 */
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  return { restart, startMatch, backToMenu };
})();
