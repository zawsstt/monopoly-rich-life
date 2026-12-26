/* ============================================================
 * NET —— 多人联机（Supabase Realtime 信令 + WebRTC P2P · 房主权威）
 * 拓扑：房主运行完整游戏引擎；客人镜像渲染 + 发送操作
 * 信令：自家 Supabase 项目（supa-rtc.js，Broadcast 频道 room:CODE）
 * 数据：WebRTC DataChannel（reliable/ordered），与原 PeerJS 方案等价
 * ============================================================ */
'use strict';

const NET = (() => {
  let isHost = false;
  let active = false;
  let roomCode = '';
  let mySeat = -1;                  // 客人自己的座位
  const conns = new Map();          // seat -> 连接适配对象（房主用）
  const seats = new Map();          // 对端信令id -> seat（房主用）
  const seatNames = new Map();      // seat -> 已登记的消毒昵称（房主用）
  const seatChars = new Map();      // seat -> 已分配的角色 id（房主用：幂等重发 welcome）
  let hostConn = null;              // 客人用
  let myName = '玩家';
  let hostNickname = '';            // 房主本机名号（sendChat 用）
  const handlers = {};              // user_* 用户回调（NET.on 注册）
  let GH = null;                    // 客人内置处理器表
  const seatTokens = new Map();     // token -> seat（房主：重连凭证）
  const disconnected = new Set();   // 房主：断线宽限中的座位
  const dropTimers = new Map();     // 房主：seat -> 宽限到期定时器（到期交 AI）
  const GRACE_MS = 90000;           // 断线宽限 90s（与房主端提示文案一致）
  const DISC_DEBOUNCE_MS = 4500;    // WebRTC disconnected 抖动宽限，避免瞬时切网误杀
  const pendingBySeat = new Map();  // seat -> [{t:'ask',reqId,...}]（房主：所有未决请求，含在线与离线）
  const awaitingReady = new Set();  // 房主：已下发 start 正在等客人 guestStart 完成回执 ready 的座位
  let chatLog = [];                 // 房主：聊天历史（最近 50 条）
  let hbTimer = null;
  const pendingAsks = new Map();    // reqId -> { res, timer, seat }（房主等待客人决策）
  let askSeq = 1;
  let startSeq = 1;
  let syncTimer = null;
  let lastPhase = '';               // 房主最近一次 ui.setPhase 的阶段名（snapshot 恢复用）
  let mirrorHold = false;           // 开局 newGame() 期间暂挂镜像广播，待 broadcastStart 后放行

  /* 客人侧 join 重试状态（模块级：welcome / destroy 统一清理，防 10s 后误杀已连上的对局） */
  let joinCtx = null;               // { name, charId }：DataChannel 打开后补发 hello 用
  let joinTimer = 0;
  let joinRetryTimer = 0;
  let joinGen = 0;

  /* 客人侧棋子动画/出局状态：避免 sync 截断正在逐格移动的棋子，并保证破产棋子被清理 */
  const steppingSeq = new Map();    // idx -> 自增序号
  const steppingPos = new Map();    // idx -> 正在移动的目标格
  const removedTokens = new Set();  // 已执行过 removeToken 的座位

  function clearJoinTimers() {
    if (joinTimer) { clearTimeout(joinTimer); joinTimer = 0; }
    if (joinRetryTimer) { clearTimeout(joinRetryTimer); joinRetryTimer = 0; }
  }

  /* ---------- 文本与 HTML 消毒（防 P2P 跨端 XSS） ---------- */
  function escText(s) {
    if (typeof escHtml === 'function') return escHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function cleanLabel(s, maxLen) {
    if (s == null) return null;
    const v = String(s).replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, maxLen || 12);
    return v || null;
  }
  function cleanChatText(s) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
  }
  function sanitizeHtml(html) {
    const str = String(html == null ? '' : html);
    if (typeof document === 'undefined') return escText(str);
    const tpl = document.createElement('template');
    tpl.innerHTML = str;
    const ALLOWED = new Set(['B', 'I', 'SPAN', 'BR', 'SMALL', 'STRONG', 'EM', 'IMG']);
    const walk = node => {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        const ch = node.childNodes[i];
        if (ch.nodeType === 1) {
          if (!ALLOWED.has(ch.tagName)) {
            ch.replaceWith(document.createTextNode(ch.textContent || ''));
            continue;
          }
          for (const attr of Array.from(ch.attributes)) {
            const k = attr.name.toLowerCase();
            const v = attr.value || '';
            if (k === 'class') continue;
            if (k === 'style' && /^color\s*:\s*#[0-9a-fA-F]{3,8}\s*;?$/.test(v.trim())) continue;
            if (ch.tagName === 'IMG' && (k === 'alt' || (k === 'src' && /^(assets\/|https?:\/\/[^"'\s]+\/storage\/v1\/object\/public\/game-assets\/)/.test(v)))) continue;
            ch.removeAttribute(attr.name);
          }
          walk(ch);
        }
      }
    };
    walk(tpl.content);
    return tpl.innerHTML;
  }

  /* ---------- WebRTC 连接适配（原 PeerJS DataConnection 形状） ---------- */
  const peers = new Map();          // 对端信令id -> { pc, dc, conn, pendingIce, discTimer }
  function makeConn(peerId, dc, pc) {
    let closed = false;
    const conn = {
      peer: peerId, open: dc.readyState === 'open',
      send(s) { try { if (dc.readyState === 'open') dc.send(s); } catch (e) { /* */ } },
      close() { try { dc.close(); } catch (e) { /* */ } try { pc.close(); } catch (e) { /* */ } },
      ondata: null, onclose: null,
      _fireClose() {
        if (closed) return;
        closed = true;
        conn.open = false;
        if (conn.onclose) conn.onclose();
      },
    };
    dc.onopen = () => { conn.open = true; };
    dc.onmessage = ev => { if (conn.ondata) conn.ondata(ev.data); };
    dc.onclose = () => { conn._fireClose(); };
    dc.onerror = () => { /* onclose 随后必到，不重复触发 */ };
    return conn;
  }
  function dropPeer(peerId) {
    const st = peers.get(peerId);
    if (!st) return;
    peers.delete(peerId);
    if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
    try { st.pc.close(); } catch (e) { /* */ }
  }
  async function applyIce(st, cand) {
    try {
      if (st.pc.remoteDescription) await st.pc.addIceCandidate(cand);
      else (st.pendingIce = st.pendingIce || []).push(cand);
    } catch (e) { /* */ }
  }
  async function flushIce(st) {
    const q = st.pendingIce || []; st.pendingIce = [];
    for (const c of q) { try { await st.pc.addIceCandidate(c); } catch (e) { /* */ } }
  }

  function stage(t) { try { window.__netStage = t; } catch (e) { /* */ } }

  /* 房主视角：对局是否进行中（G 由 game.js 提供；net.js 单独加载时安全退化） */
  function inGame() {
    try { return typeof G !== 'undefined' && !!G && G.started && !G.over; } catch (e) { return false; }
  }

  /* ---------- 房主 ---------- */
  function host(onReady, onFail) {
    isHost = true; active = true;
    const nc = window.__netCfg || {};
    if (nc.hostName) hostNickname = cleanLabel(nc.hostName, 10) || '';
    SUPA_RTC.on('sig', (m, from) => { hostSignal(m, from); });
    SUPA_RTC.on('disconnect', () => { stage('ws-drop'); });
    SUPA_RTC.on('reconnect', () => { stage('ws-reconnected'); });
    SUPA_RTC.hostRoom(nc.theme || window.__boardTheme || 'classic', nc.maxRounds || 0, nc.startMoney || 30000, code => {
      if (!active || !isHost) return;
      roomCode = code;
      onReady(code);
    }, e => {
      active = false; isHost = false;
      stage('host-fail:' + (e && e.message));
      onFail && onFail(String(e && e.message || e));
    });
  }

  /* 房主侧信令处理：hello → 建连；answer/ice → 补全 */
  function hostSignal(m, from) {
    if (!active || !isHost) return;
    if (m.t === 'hello') {
      /* 同一信令 id 的旧连接（重连）先作废 */
      if (peers.has(from)) dropPeer(from);
      const pc = SUPA_RTC.makePeer();
      const st = { pc, dc: null, conn: null, pendingIce: [], discTimer: 0 };
      peers.set(from, st);
      const dc = pc.createDataChannel('g', { ordered: true });
      st.dc = dc;
      st.conn = makeConn(from, dc, pc);
      onGuestConnection(st.conn);
      pc.onicecandidate = e => { if (e.candidate) SUPA_RTC.send({ to: from, t: 'ice', cand: e.candidate }); };
      /* 保留 makeConn 注册的 conn.open = true，防止覆盖或遗漏同步已开的 DataChannel */
      if (dc.readyState === 'open') st.conn.open = true;
      pc.onconnectionstatechange = () => {
        if (peers.get(from) !== st) return;
        const cs = pc.connectionState;
        if (cs === 'connected') {
          if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
        } else if (cs === 'failed' || cs === 'closed') {
          if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
          if (st.conn) st.conn._fireClose();
          dropPeer(from);
        } else if (cs === 'disconnected') {
          if (!st.discTimer) {
            st.discTimer = setTimeout(() => {
              st.discTimer = 0;
              if (peers.get(from) !== st) return;
              const cur = pc.connectionState;
              if (cur === 'disconnected' || cur === 'failed' || cur === 'closed') {
                if (st.conn) st.conn._fireClose();
                dropPeer(from);
              }
            }, DISC_DEBOUNCE_MS);
          }
        }
      };
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).then(() => {
        if (peers.get(from) !== st) return;
        SUPA_RTC.send({ to: from, t: 'offer', sdp: pc.localDescription });
      }).catch(() => { stage('offer-fail'); dropPeer(from); });
      return;
    }
    const st = peers.get(from);
    if (!st) return;
    if (m.t === 'answer') {
      st.pc.setRemoteDescription(m.sdp).then(() => flushIce(st)).catch(() => { /* */ });
    } else if (m.t === 'ice') {
      applyIce(st, m.cand);
    }
  }

  /* 客人 DataChannel 打开 → 业务消息分发 */
  function onGuestConnection(conn) {
    conn.ondata = raw => {
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      m.seat = seats.get(conn.peer);
      if (m.t === 'hello') {
        /* 同一条活跃连接上重复收到 hello → 幂等回发已有 welcome，绝不重复分配第二个座位 */
        const existingSeat = seats.get(conn.peer);
        if (existingSeat != null && conns.get(existingSeat) === conn) {
          let existingToken = null;
          for (const [tk, s] of seatTokens) { if (s === existingSeat) { existingToken = tk; break; } }
          const existingChar = (typeof G !== 'undefined' && G && G.players && G.players[existingSeat] && G.players[existingSeat].charId)
            || seatChars.get(existingSeat) || null;
          send(conn, { t: 'welcome', seat: existingSeat, token: existingToken, rejoin: false, charId: existingChar, chatLog: chatLog.slice(-40) });
          return;
        }
        let seat = -1, token = null, rejoin = false, charId = null;
        /* 令牌重连只在对局进行中生效（座位仍属于该玩家）；大厅阶段令牌作废，按新客人重新入座，
         * 避免旧令牌把「已离开又回来的人」塞回一个大厅列表里不存在的座位（开局时会被当成 AI） */
        if (m.token && seatTokens.has(m.token)) {
          if (inGame()) {
            seat = seatTokens.get(m.token);
            token = m.token;
            rejoin = true;
            disconnected.delete(seat);
            if (dropTimers.has(seat)) { clearTimeout(dropTimers.get(seat)); dropTimers.delete(seat); }
            const old = conns.get(seat);
            if (old && old !== conn) { try { seats.delete(old.peer); old.close(); } catch (e) { /* */ } }
            conns.set(seat, conn);
            seats.set(conn.peer, seat);
            if (typeof G !== 'undefined' && G.players && G.players[seat]) {
              charId = G.players[seat].charId;
              seatChars.set(seat, charId);
              if (G.players[seat].name) seatNames.set(seat, cleanLabel(G.players[seat].name, 10) || ('玩家' + (seat + 1)));
            }
          } else {
            seatTokens.delete(m.token);
          }
        }
        if (seat < 0) {
          const info = handlers.user_hello ? (handlers.user_hello(m, conn) || {}) : {};
          seat = (typeof info === 'object') ? info.seat : info;
          charId = (typeof info === 'object') ? info.charId : null;
          if (typeof seat !== 'number' || seat < 1 || seat > 3) seat = -1;   // 满员/非法座位硬拒：绝不让幽灵座位进房
          if (seat >= 1) {
            conns.set(seat, conn);
            seats.set(conn.peer, seat);
            if (charId) seatChars.set(seat, charId);
            const regName = cleanLabel((typeof info === 'object' && info.name) || m.name, 10) || ('玩家' + (seat + 1));
            seatNames.set(seat, regName);
            /* 同座位旧令牌作废，只保留最新一枚 */
            for (const [tk, s] of seatTokens) { if (s === seat) seatTokens.delete(tk); }
            token = 'tk' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            seatTokens.set(token, seat);
          }
        }
        if (seat >= 1) {
          send(conn, { t: 'welcome', seat, token, rejoin, charId, chatLog: chatLog.slice(-40) });
          if (rejoin) {
            /* 标记该座位正在执行异步 guestStart：等客人回执 ready 后再补发 sync 与 pendingBySeat，
             * 避免重放的决策弹窗被 guestStart 里的 ui.abortTransient() 清空 */
            awaitingReady.add(seat);
            const h = handlers.user_rejoin;
            if (h) h(seat);
            send(conn, {
              t: 'start',
              startId: 's' + (startSeq++),
              cfg: { maxRounds: G.maxRounds, theme: window.__boardTheme || 'classic' },
              mySeat: seat,
              snap: snapshot(seat),
              rejoin: true,
            });
          }
        }
        return;
      }
      if (m.seat == null || m.seat < 1 || m.seat > 3) return;
      if (m.t === 'ready') {
        const seat = m.seat;
        const wasAwaiting = awaitingReady.delete(seat);
        if (inGame()) {
          toSeat(seat, { t: 'sync', snap: snapshot(seat) });
        }
        if (wasAwaiting) {
          const pend = pendingBySeat.get(seat);
          if (pend && pend.length) {
            for (const pm of pend.slice()) toSeat(seat, pm);
          }
        }
        return;
      }
      if (m.t === 'reply') { resolveAsk(m.reqId, m.v, m.seat); return; }
      if (m.t === 'chat') {
        const text = cleanChatText(m.text);
        if (!text) return;
        const regName = (typeof G !== 'undefined' && G && G.players && G.players[m.seat] && G.players[m.seat].name)
          || seatNames.get(m.seat)
          || ('玩家' + (m.seat + 1));
        const cleanMsg = { t: 'chat', from: cleanLabel(regName, 10) || ('玩家' + (m.seat + 1)), seat: m.seat, text };
        chatLog.push(cleanMsg);
        if (chatLog.length > 50) chatLog.shift();
        const h = handlers.user_chat;
        if (h) h(cleanMsg);
        relay(cleanMsg);
        return;
      }
      const h = handlers['user_' + m.t];
      if (h) h(m);
    };
    conn.onclose = () => {
      const seat = seats.get(conn.peer);
      seats.delete(conn.peer);
      if (seat == null) return;
      if (conns.get(seat) !== conn) return;   /* 该座位已被同一玩家的新连接接管（重连），旧连接关闭不作数 */
      conns.delete(seat);
      awaitingReady.delete(seat);
      if (inGame() && G.players[seat] && G.players[seat].alive && !G.players[seat].ai) {
        /* 对局中的人类座位：进入断线宽限（不立刻交给 AI），所有在途及新发决策都留在 pendingBySeat 等其重连；
         * 宽限到期仍未回来 → 交 AI 接管并立即放行所有挂起决策（否则整桌卡等 120s 超时） */
        disconnected.add(seat);
        const h = handlers.user_drop;
        if (h) h(seat);
        if (dropTimers.has(seat)) clearTimeout(dropTimers.get(seat));
        dropTimers.set(seat, setTimeout(() => {
          dropTimers.delete(seat);
          if (!disconnected.has(seat)) return;
          disconnected.delete(seat);
          const pend = (pendingBySeat.get(seat) || []).slice();
          pendingBySeat.delete(seat);
          pend.forEach(pm => resolveAsk(pm.reqId, null));
          const hl = handlers.user_leave;
          if (hl) hl(seat);
        }, GRACE_MS));
      } else {
        const pend = (pendingBySeat.get(seat) || []).slice();
        pendingBySeat.delete(seat);
        pend.forEach(pm => resolveAsk(pm.reqId, null));
        seatNames.delete(seat);
        seatChars.delete(seat);
        const hl = handlers.user_leave;
        if (hl) hl(seat);
      }
    };
  }

  /* ---------- 客人 ---------- */
  function join(code, name, charId, onReady, onFail, onLobby, onStage) {
    /* 新一轮 join：递增代次、清旧定时与旧连接（置空 hostConn 防止旧 onclose 递归触发 user_kicked） */
    const gen = ++joinGen;
    clearJoinTimers();
    hostConn = null;
    peers.forEach(st => {
      if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
      try { st.pc.close(); } catch (e) { /* */ }
    });
    peers.clear();

    isHost = false; active = true;
    roomCode = String(code || '').toUpperCase().trim();
    myName = cleanLabel(name, 10) || '客人';
    joinCtx = { name: myName, charId };
    let attempt = 0;

    const tryOnce = () => {
      if (!active || isHost || gen !== joinGen) return;
      attempt++;
      stage('create#' + attempt);
      if (onStage) try { onStage(attempt); } catch (e) { /* */ }
      GH = guestHandlers();
      /* 房间表入座 + 信令频道 join */
      SUPA_RTC.joinRoom(roomCode, myName, charId, () => {
        if (!active || isHost || gen !== joinGen) return;
        stage('room-joined#' + attempt);
        SUPA_RTC.on('sig', (m, from) => guestSignal(m, from, onReady, onFail, gen));
        clearJoinTimers();
        /* 递增超时 10s/16s/28s/28s：弱网（移动 NAT/VPN）与慢 ICE 下短超时会误杀即将建立的连接 */
        joinTimer = setTimeout(() => {
          joinTimer = 0;
          if (!active || isHost || gen !== joinGen) return;
          stage('conn-timeout#' + attempt);
          if (attempt < 4) {
            SUPA_RTC.close();
            joinRetryTimer = setTimeout(() => {
              joinRetryTimer = 0;
              if (!active || isHost || gen !== joinGen) return;
              tryOnce();
            }, 600);
          } else {
            active = false;
            onFail && onFail('timeout');
          }
        }, attempt === 1 ? 10000 : attempt === 2 ? 16000 : 28000);
        /* 广播 hello：房主收到后定向回 offer */
        SUPA_RTC.send({ t: 'hello', name: myName, charId, token: (typeof window !== 'undefined' && window.__mpToken) || null });
      }, e => {
        if (!active || isHost || gen !== joinGen) return;
        stage('join-fail#' + attempt + ':' + (e && e.message));
        const msg = String(e && e.message || e);
        if (attempt < 3 && msg !== 'room-full-or-missing') {
          joinRetryTimer = setTimeout(() => {
            joinRetryTimer = 0;
            if (!active || isHost || gen !== joinGen) return;
            tryOnce();
          }, 1000);
        } else {
          active = false;
          onFail && onFail(msg === 'room-full-or-missing' ? 'no-room' : msg);
        }
      });
    };
    tryOnce();
  }

  /* 客人侧信令处理：offer → 应答；ice → 补全 */
  function guestSignal(m, hostId, onReady, onFail, gen) {
    if (!active || isHost || gen !== joinGen) return;
    if (m.t === 'offer') {
      /* 重连场景：旧连接先作废 */
      if (peers.has(hostId)) dropPeer(hostId);
      const pc = SUPA_RTC.makePeer();
      const st = { pc, dc: null, conn: null, pendingIce: [], discTimer: 0 };
      peers.set(hostId, st);
      pc.onicecandidate = e => {
        if (e.candidate && active && !isHost && gen === joinGen) {
          SUPA_RTC.send({ to: hostId, t: 'ice', cand: e.candidate });
        }
      };
      pc.ondatachannel = ev => {
        if (!active || isHost || gen !== joinGen || peers.get(hostId) !== st) return;
        st.dc = ev.channel;
        st.conn = makeConn(hostId, st.dc, pc);
        hostConn = st.conn;
        let welcomed = false;
        let helloSent = false;
        st.conn.ondata = raw => {
          if (!active || isHost || gen !== joinGen || hostConn !== st.conn) return;
          let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
          if (!msg || typeof msg !== 'object') return;
          try { window.__mpLastMsg = Date.now(); } catch (e2) { /* */ }
          if (msg.t === 'welcome') {
            if (welcomed) return;
            welcomed = true;
            clearJoinTimers();   /* 关键：收到 welcome 立即取消连接超时，不再 10s 后误杀对局 */
            mySeat = msg.seat;
            try { window.__mpToken = msg.token || window.__mpToken || null; } catch (e2) { /* */ }
            onReady(msg);
            return;
          }
          if (msg.t === 'ask') { handleAsk(msg); return; }
          const gh = GH && GH[msg.t];
          if (gh) { gh(msg); return; }
          const h = handlers['user_' + msg.t];
          if (h) h(msg);
        };
        st.conn.onclose = () => {
          if (!active || isHost || gen !== joinGen || hostConn !== st.conn) return;
          hostConn = null;
          stage('conn-close');
          if (welcomed) handlers.user_kicked && handlers.user_kicked({});
        };
        /* Chromium 的 incoming DataChannel 在 ondatachannel 内常已是 'open' 且随后仍异步派发 onopen：
         * 用 helloSent 单次守卫确保每条 DataChannel 最多发送一次 hello */
        const sendHello = () => {
          if (helloSent) return;
          helloSent = true;
          try {
            st.conn.send(JSON.stringify({
              t: 'hello',
              name: joinCtx && joinCtx.name,
              charId: joinCtx && joinCtx.charId,
              token: (typeof window !== 'undefined' && window.__mpToken) || null,
            }));
          } catch (e) { /* */ }
        };
        const origOpen = st.dc.onopen;
        st.dc.onopen = () => {
          if (origOpen) origOpen();
          sendHello();
        };
        if (st.dc.readyState === 'open') {
          st.conn.open = true;
          sendHello();
        }
      };
      pc.onconnectionstatechange = () => {
        if (peers.get(hostId) !== st) return;
        const cs = pc.connectionState;
        if (cs === 'connected') {
          if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
        } else if (cs === 'failed' || cs === 'closed') {
          if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
          stage('ice-failed');
          if (st.conn) st.conn._fireClose();
          dropPeer(hostId);
        } else if (cs === 'disconnected') {
          if (!st.discTimer) {
            st.discTimer = setTimeout(() => {
              st.discTimer = 0;
              if (peers.get(hostId) !== st) return;
              const cur = pc.connectionState;
              if (cur === 'disconnected' || cur === 'failed' || cur === 'closed') {
                stage('ice-disconnected');
                if (st.conn) st.conn._fireClose();
                dropPeer(hostId);
              }
            }, DISC_DEBOUNCE_MS);
          }
        }
      };
      pc.setRemoteDescription(m.sdp)
        .then(() => pc.createAnswer())
        .then(ans => pc.setLocalDescription(ans))
        .then(() => {
          if (!active || isHost || gen !== joinGen || peers.get(hostId) !== st) return;
          stage('answered');
          SUPA_RTC.send({ to: hostId, t: 'answer', sdp: pc.localDescription });
          return flushIce(st);
        })
        .catch(() => {
          if (active && !isHost && gen === joinGen) {
            stage('answer-fail');
            onFail && onFail('conn');
          }
        });
      return;
    }
    const st = peers.get(hostId);
    if (!st) return;
    if (m.t === 'ice') applyIce(st, m.cand);
  }

  /* ---------- 收发 ---------- */
  function send(conn, m) { try { conn.send(JSON.stringify(m)); } catch (e) { /* 忽略 */ } }
  function toSeat(seat, m) { const c = conns.get(seat); if (c) send(c, m); }
  function broadcast(m) { for (const [, c] of conns) send(c, m); }
  /* 仅向已完成 guestStart（非 awaitingReady）的客人广播对局表现消息；开局 hold 期间静默 */
  function broadcastGame(m) {
    if (mirrorHold) return;
    for (const [seat, c] of conns) {
      if (!awaitingReady.has(seat)) send(c, m);
    }
  }
  function toHost(m) { if (hostConn) send(hostConn, m); }
  function relay(m) { for (const [, c] of conns) send(c, m); }

  /* ---------- 座位紧凑重排（大厅有人离开或再来一局时同步所有内部映射） ---------- */
  function remapSeats(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return;
    const map = new Map();
    for (const [o, n] of pairs) { if (o !== n) map.set(o, n); }
    if (!map.size) return;
    const tr = s => (map.has(s) ? map.get(s) : s);

    const nextConns = new Map();
    for (const [s, c] of conns) nextConns.set(tr(s), c);
    conns.clear(); for (const [s, c] of nextConns) conns.set(s, c);

    for (const [pid, s] of seats) seats.set(pid, tr(s));
    for (const [tk, s] of seatTokens) seatTokens.set(tk, tr(s));

    const nextNames = new Map();
    for (const [s, nm] of seatNames) nextNames.set(tr(s), nm);
    seatNames.clear(); for (const [s, nm] of nextNames) seatNames.set(s, nm);

    const nextChars = new Map();
    for (const [s, cid] of seatChars) nextChars.set(tr(s), cid);
    seatChars.clear(); for (const [s, cid] of nextChars) seatChars.set(s, cid);

    const nextDisc = new Set();
    for (const s of disconnected) nextDisc.add(tr(s));
    disconnected.clear(); for (const s of nextDisc) disconnected.add(s);

    const nextDrop = new Map();
    for (const [s, t] of dropTimers) nextDrop.set(tr(s), t);
    dropTimers.clear(); for (const [s, t] of nextDrop) dropTimers.set(s, t);

    const nextPend = new Map();
    for (const [s, arr] of pendingBySeat) nextPend.set(tr(s), arr);
    pendingBySeat.clear(); for (const [s, arr] of nextPend) pendingBySeat.set(s, arr);

    const nextAwait = new Set();
    for (const s of awaitingReady) nextAwait.add(tr(s));
    awaitingReady.clear(); for (const s of nextAwait) awaitingReady.add(s);

    for (const [, entry] of pendingAsks) {
      if (entry && entry.seat != null) entry.seat = tr(entry.seat);
    }
  }

  /* 房主统一开局广播：解除 hold、标记等待 ready，并按座位附带各自 mySeat + 完整快照 */
  function broadcastStart(cfg) {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    mirrorHold = false;
    const base = snapshot();
    const startId = 's' + (startSeq++);
    for (const [seat, conn] of conns) {
      awaitingReady.add(seat);
      send(conn, {
        t: 'start',
        startId,
        cfg,
        mySeat: seat,
        snap: Object.assign({}, base, { mySeat: seat }),
      });
    }
  }

  /* ---------- 房主：镜像 ui 调用到客人 ---------- */
  /* updatePlayers 不进 MIRROR_FNS：每次 moneyFloat 都触发它，双通道（即时 ui 广播 + 节流 sync）
   * 会把客人端消息量放大数倍——面板状态统一走下方节流全量 sync */
  const MIRROR_FNS = [
    'log', 'toast', 'news', 'splash', 'moneyFloat', 'floatAt', 'flashTile',
    'tileFx', 'fireworkAtTile', 'removeToken', 'arrestCutscene',
    'setActive', 'setPhase', 'updateHUD', 'renderBlocks',
    'rideStart', 'rideEnd', 'propFanfare', 'setTokenHidden',
  ];
  let mirrorOrig = null;   // 原始引用表：destroy 时还原，避免包装层跨局残留
  function installMirror(opts) {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    lastPhase = '';
    mirrorHold = !!(opts && opts.hold);
    if (ui.__netMirror === true) return;   /* 房主「再来一局」会再次开局：防止二次包裹造成每条消息双发 */
    ui.__netMirror = true;
    mirrorOrig = {};
    MIRROR_FNS.forEach(fn => {
      const orig = ui[fn];
      if (typeof orig !== 'function') return;
      mirrorOrig[fn] = orig;
      ui[fn] = function (...args) {
        if (fn === 'setPhase') lastPhase = args[0] || '';
        const r = orig.apply(ui, args);
        broadcastGame({ t: 'ui', fn, args: serializeArgs(fn, args) });
        return r;
      };
    });
    // 格子状态
    const origUpdateTile = ui.updateTile;
    mirrorOrig.updateTile = origUpdateTile;
    ui.updateTile = function (i) {
      origUpdateTile.call(ui, i);
      if (G.tiles && G.tiles[i]) {
        broadcastGame({ t: 'tile', idx: i, owner: G.tiles[i].owner, level: G.tiles[i].level });
      }
    };
    // 棋子逐格移动（保留 opts.fast，同步专机/警车快节奏）
    const origMove = ui.moveToken;
    mirrorOrig.moveToken = origMove;
    ui.moveToken = async function (p, animate, moveOpts) {
      broadcastGame({ t: 'step', idx: p.idx, pos: p.pos, animate: !!animate, fast: !!(moveOpts && moveOpts.fast) });
      return origMove.call(ui, p, animate, moveOpts);
    };
    // 骰子
    const origDice = ui.rollDice;
    mirrorOrig.rollDice = origDice;
    ui.rollDice = async function (value) {
      broadcastGame({ t: 'dice', value });
      return origDice.call(ui, value);
    };
    // 卡牌过场（客人本地播放；客人自己的卡可确认）
    const origCard = ui.showCard;
    mirrorOrig.showCard = origCard;
    ui.showCard = function (card, kind, player) {
      broadcastGame({ t: 'ui', fn: 'showCard', args: [card, kind, pIdx(player)] });
      return origCard.call(ui, card, kind, player);
    };
    // 全量状态同步（节流）
    const origUpdPlayers = ui.updatePlayers;
    mirrorOrig.updatePlayers = origUpdPlayers;
    ui.updatePlayers = function () {
      origUpdPlayers.call(ui);
      if (!mirrorHold && !syncTimer) syncTimer = setTimeout(() => { syncTimer = null; sendSync(); }, 120);
    };
  }
  function uninstallMirror() {
    mirrorHold = false;
    lastPhase = '';
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    if (!mirrorOrig || !ui.__netMirror) return;
    for (const fn in mirrorOrig) ui[fn] = mirrorOrig[fn];
    ui.__netMirror = false;
    mirrorOrig = null;
  }

  function pIdx(p) { return (p && typeof p === 'object' && p.idx != null) ? p.idx : p; }
  function serializeArgs(fn, args) {
    // 所有携带 player 对象的 UI 镜像统一降维为 idx，客人侧从 G.players[idx] 还原（避免未消毒对象直传）
    if (fn === 'showCard') return [args[0], args[1], pIdx(args[2])];
    if (fn === 'propFanfare') return [pIdx(args[0]), args[1]];
    if (fn === 'moneyFloat') return [pIdx(args[0]), args[1]];
    if (fn === 'removeToken') return [pIdx(args[0])];
    if (fn === 'rideStart') return [pIdx(args[0]), args[1]];
    if (fn === 'rideEnd') return [pIdx(args[0])];
    if (fn === 'arrestCutscene') return [pIdx(args[0]), args[1]];
    if (fn === 'setPhase') return [args[0], args[1] != null ? pIdx(args[1]) : null];
    return args;
  }

  function snapshot(forSeat) {
    const rollPend = !!(typeof ui !== 'undefined' && ui && typeof ui.rollPending === 'function' && ui.rollPending());
    const snap = {
      players: G.players.map(p => ({
        idx: p.idx, charId: p.charId, name: p.name || null, ai: p.ai,
        money: p.money, pos: p.pos, alive: p.alive, inJail: p.inJail,
        jailTurns: p.jailTurns, skipNext: p.skipNext, detained: !!p.detained,
        custody: !!p.custody, honorTag: p.honorTag || null,
        shield: p.shield,
        insurance: !!p.insurance, bailiff: !!p.bailiff, piggy: !!p.piggy,
        forcedDice: p.forcedDice, bailCards: p.bailCards, props: p.props,
      })),
      tiles: G.tiles.map(t => ({ owner: t.owner, level: t.level })),
      cur: G.cur, round: G.round, maxRounds: G.maxRounds, pot: G.pot,
      luckyTile: G.luckyTile, blocks: G.blocks, season: G.season,
      lastRoll: G.lastRoll != null ? G.lastRoll : 1,
      phase: lastPhase || (rollPend ? 'preroll' : ''),
      rollPending: rollPend,
      mySeat: (typeof forSeat === 'number' && forSeat >= 0) ? forSeat : null,
    };
    return snap;
  }
  function sendSync() {
    if (mirrorHold) return;
    const base = snapshot();
    for (const [seat, conn] of conns) {
      if (!awaitingReady.has(seat)) {
        send(conn, { t: 'sync', snap: Object.assign({}, base, { mySeat: seat }) });
      }
    }
  }

  /* ---------- 房主：向客人座位发起决策 ---------- */
  function isRemoteSeat(idx) {
    if (!active || !isHost) return false;
    if (conns.has(idx)) return true;
    return disconnected.has(idx);
  }
  function isRemoteSeatOnline(idx) { return conns.has(idx); }

  function removePendingMsg(seat, reqId) {
    const arr = pendingBySeat.get(seat);
    if (!arr) return;
    const k = arr.findIndex(x => x.reqId === reqId);
    if (k >= 0) arr.splice(k, 1);
    if (!arr.length) pendingBySeat.delete(seat);
  }

  function askSeat(seat, payload, timeoutMs) {
    return new Promise(res => {
      const reqId = 'h' + (askSeq++);
      const msg = Object.assign({ t: 'ask', reqId }, payload);
      /* 无论在线或断线，所有活跃 ask 一律登记在 pendingBySeat，直到 resolve/超时/宽限到期清理，
       * 保证「发完弹窗后断线再重连」也能重放弹窗、宽限到期也能立刻放行不卡死 120s */
      if (!pendingBySeat.has(seat)) pendingBySeat.set(seat, []);
      pendingBySeat.get(seat).push(msg);

      const timer = setTimeout(() => {
        if (pendingAsks.has(reqId)) {
          pendingAsks.delete(reqId);
          removePendingMsg(seat, reqId);
          res(null);
        }
      }, Math.max(1000, timeoutMs || 120000));   /* 净化管控类请求（客人要看完整片）需更长的窗口 */

      pendingAsks.set(reqId, { res, timer, seat });

      if (conns.has(seat) && !awaitingReady.has(seat)) {
        toSeat(seat, msg);
      } else if (!conns.has(seat)) {
        const h = handlers.user_waiting;
        if (h) h(seat);
      }
    });
  }
  function resolveAsk(reqId, v, fromSeat) {
    const entry = pendingAsks.get(reqId);
    if (!entry) return false;
    if (fromSeat != null && entry.seat !== fromSeat) return false;   // 防止其它座位伪造答复
    pendingAsks.delete(reqId);
    clearTimeout(entry.timer);
    removePendingMsg(entry.seat, reqId);
    entry.res(v);
    return true;
  }

  /* ---------- 客人：处理主机的决策请求 ---------- */
  function handleAsk(m) {
    const p = G.players[mySeat] || { idx: mySeat, charId: 'boss', name: myName };
    const fake = Object.assign({}, p, { ai: false });
    if (m.kind === 'shop') {
      /* 每次商店 ask 只消费一次 reqId：点击购买后锁定等待房主下一轮 shop ask 接管，防连点复用到期 reqId */
      let replied = false;
      const prShop = ui.shopModal(fake, key => {
        if (replied) return Promise.resolve(false);
        replied = true;
        toHost({ t: 'reply', reqId: m.reqId, v: { type: 'buy', key } });
        return new Promise(() => { /* 等房主回推下一次 shop ask 刷新并接管 */ });
      });
      if (prShop && prShop.then) {
        prShop.then(() => {
          if (!replied) {
            replied = true;
            toHost({ t: 'reply', reqId: m.reqId, v: { type: 'close' } });
          }
        });
      }
      return;
    }
    let pr = null;
    if (m.kind === 'choice') pr = ui.choice(m.payload);
    else if (m.kind === 'auction') pr = ui.auctionPrompt(fake, m.payload);
    else if (m.kind === 'sell') pr = ui.sellModal(fake, m.need, m.list);
    else if (m.kind === 'number') pr = ui.numberPicker ? ui.numberPicker() : (ui._numberPicker ? ui._numberPicker() : Promise.resolve(null));
    else if (m.kind === 'custody') pr = (window.PSA && PSA.remoteCustody) ? PSA.remoteCustody().then(() => null) : Promise.resolve(null);   // 联机净化心灵：客人本地锁屏
    if (!pr) { toHost({ t: 'reply', reqId: m.reqId, v: null }); return; }
    pr.then(v => { toHost({ t: 'reply', reqId: m.reqId, v }); });
  }

  /* ---------- 客人：应用主机消息 ---------- */
  function applySnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    if (typeof snap.mySeat === 'number' && snap.mySeat >= 0) {
      mySeat = snap.mySeat;
      G.localIdx = mySeat;
    }
    if (Array.isArray(snap.players)) {
      snap.players.forEach(sp => {
        if (!sp || typeof sp.idx !== 'number') return;
        const p = G.players[sp.idx];
        if (!p) return;
        p.charId = typeof sp.charId === 'string' ? sp.charId : p.charId;
        p.name = cleanLabel(sp.name, 10);
        p.ai = !!sp.ai;
        p.money = Number.isFinite(+sp.money) ? +sp.money : p.money;
        p.pos = Number.isInteger(sp.pos) ? sp.pos : p.pos;
        p.alive = !!sp.alive;
        p.inJail = !!sp.inJail;
        p.jailTurns = sp.jailTurns | 0;
        p.skipNext = sp.skipNext | 0;
        p.detained = !!sp.detained;
        p.custody = !!sp.custody;
        p.honorTag = cleanLabel(sp.honorTag, 16);
        p.shield = !!sp.shield;
        p.insurance = !!sp.insurance;
        p.bailiff = !!sp.bailiff;
        p.piggy = !!sp.piggy;
        p.forcedDice = (Number.isInteger(sp.forcedDice) && sp.forcedDice >= 1 && sp.forcedDice <= 6) ? sp.forcedDice : null;
        p.bailCards = Math.max(0, sp.bailCards | 0);
        p.props = (sp.props && typeof sp.props === 'object') ? Object.assign({}, sp.props) : {};
      });
    }
    if (Array.isArray(snap.tiles)) {
      snap.tiles.forEach((t, i) => {
        if (G.tiles[i] && t) { G.tiles[i].owner = t.owner; G.tiles[i].level = t.level; }
      });
    }
    G.cur = snap.cur;
    G.round = snap.round;
    G.maxRounds = snap.maxRounds;
    G.pot = snap.pot;
    G.luckyTile = snap.luckyTile;
    G.blocks = snap.blocks || {};
    G.season = snap.season;
    if (snap.lastRoll != null) G.lastRoll = snap.lastRoll;
  }

  function syncPhaseFromSnap(snap, prevCur) {
    if (typeof document === 'undefined' || !snap || !G.players.length) return;
    const btn = document.getElementById('btn-roll');
    const showing = !!(btn && btn.classList.contains('show'));
    const curPlayer = G.cur >= 0 ? G.players[G.cur] : null;
    if (curPlayer && prevCur !== G.cur) ui.setActive(G.cur);
    if (snap.rollPending && curPlayer && !curPlayer.ai) {
      if (!showing || prevCur !== G.cur) {
        ui.setActive(G.cur);
        ui.setPhase('preroll', curPlayer);
      }
    } else if (snap.phase && snap.phase !== 'preroll' && showing) {
      ui.setPhase(snap.phase, curPlayer);
    }
  }

  function applyUi(fn, args) {
    if (!Array.isArray(args)) return;
    switch (fn) {
      case 'log':
        ui.log(sanitizeHtml(args[0]), typeof args[1] === 'string' ? args[1].replace(/[^a-z0-9_-]/gi, '') : 'info');
        break;
      case 'splash':
        ui.splash(sanitizeHtml(args[0]));
        break;
      case 'toast':
        ui.toast(escText(args[0]), args[1] != null ? escText(args[1]) : '💬');
        break;
      case 'news':
        ui.news(escText(args[0]));
        break;
      case 'floatAt':
        ui.floatAt(args[0], String(args[1] == null ? '' : args[1]), args[2]);
        break;
      case 'setActive':
      case 'updateHUD':
      case 'updatePlayers':
      case 'renderBlocks':
      case 'flashTile':
      case 'setTokenHidden':
        ui[fn].apply(ui, args);
        break;
      case 'setPhase': {
        const idx = args[1] != null && typeof args[1] === 'object' ? args[1].idx : args[1];
        const sp = (typeof idx === 'number' && G.players[idx]) ? G.players[idx] : null;
        ui.setPhase(args[0], sp);
        break;
      }
      case 'rideStart': {
        const rp = G.players[pIdx(args[0])];
        if (rp) ui.rideStart(rp, args[1]);
        break;
      }
      case 'rideEnd': {
        const rp = G.players[pIdx(args[0])];
        if (rp) ui.rideEnd(rp);
        break;
      }
      case 'removeToken': {
        const rp = G.players[pIdx(args[0])];
        if (rp) {
          removedTokens.add(rp.idx);
          ui.removeToken(rp);
        }
        break;
      }
      case 'arrestCutscene': {
        const ap = G.players[pIdx(args[0])];
        if (ap && ui.arrestCutscene) {
          const reason = typeof args[1] === 'string' ? escText(args[1].slice(0, 80)) : undefined;
          ui.arrestCutscene(ap, reason);
        }
        break;
      }
      case 'fireworkAtTile':
        if (ui.fireworkAtTile) ui.fireworkAtTile(args[0]);
        break;
      case 'moneyFloat': {
        const p = G.players[pIdx(args[0])];
        if (p) ui.moneyFloat(p, args[1]);
        break;
      }
      case 'tileFx':
        ui.tileFx(args[0], args[1]);
        break;
      case 'propFanfare': {
        const fp = G.players[pIdx(args[0])];
        if (fp) ui.propFanfare(fp, args[1]);
        break;
      }
      case 'showCard': {
        const [rawCard, kind, idx] = args;
        if (!rawCard || typeof rawCard !== 'object') break;
        const safeCard = Object.assign({}, rawCard, {
          icon: escText(rawCard.icon || ''),
          title: escText(rawCard.title || ''),
          desc: escText(rawCard.desc || ''),
          cut: rawCard.cut ? Object.assign({}, rawCard.cut, {
            fx: String(rawCard.cut.fx || 'pulse').replace(/[^a-z0-9_-]/gi, ''),
            bg: String(rawCard.cut.bg || 'gold').replace(/[^a-z0-9_-]/gi, ''),
            sprite: rawCard.cut.sprite != null ? escText(rawCard.cut.sprite) : undefined,
            rain: rawCard.cut.rain != null ? escText(rawCard.cut.rain) : undefined,
          }) : undefined,
        });
        const p = G.players[idx] || { ai: true, charId: 'boss', name: null };
        ui.showCard(safeCard, kind === 'destiny' ? 'destiny' : 'chance', {
          idx: typeof idx === 'number' ? idx : 0,
          ai: idx !== mySeat,
          charId: p.charId,
          name: cleanLabel(p.name, 10),
        });
        break;
      }
    }
  }

  /* ---------- 客人侧消息注册 ---------- */
  function guestHandlers() {
    return {
      start: m => {
        if (m && typeof m.mySeat === 'number' && m.mySeat >= 0) mySeat = m.mySeat;
        else if (m && m.snap && typeof m.snap.mySeat === 'number' && m.snap.mySeat >= 0) mySeat = m.snap.mySeat;
        steppingSeq.clear();
        steppingPos.clear();
        removedTokens.clear();
        const h = handlers.user_start;
        if (h) h(m);
      },
      sync: m => {
        if (!m || !m.snap || !G.started || !G.players.length) return;
        const prevCur = G.cur;
        applySnapshot(m.snap);
        ui.updatePlayers(); ui.updateHUD(); ui.updateTileAll(); ui.renderBlocks();
        G.players.forEach(p => {
          if (!p.alive) {
            if (!removedTokens.has(p.idx)) {
              removedTokens.add(p.idx);
              ui.removeToken(p);
            }
          } else {
            removedTokens.delete(p.idx);
            /* 正在逐格播放移动动画且目标格一致的棋子不瞬移截断 */
            if (!(steppingSeq.has(p.idx) && steppingPos.get(p.idx) === p.pos)) {
              ui.moveToken(p, false);
            }
          }
        });
        syncPhaseFromSnap(m.snap, prevCur);
        const h = handlers.user_sync;
        if (h) h(m);
      },
      tile: m => {
        if (!G.started || !G.tiles.length) return;
        if (G.tiles[m.idx]) { G.tiles[m.idx].owner = m.owner; G.tiles[m.idx].level = m.level; }
        ui.updateTile(m.idx);
      },
      step: m => {
        if (!G.started || !G.players.length) return;
        const p = G.players[m.idx];
        if (!p) return;
        p.pos = m.pos;
        const moveOpts = m.fast ? { fast: true } : undefined;
        if (m.animate) {
          const seq = (steppingSeq.get(p.idx) || 0) + 1;
          steppingSeq.set(p.idx, seq);
          steppingPos.set(p.idx, m.pos);
          Promise.resolve(ui.moveToken(p, true, moveOpts)).finally(() => {
            if (steppingSeq.get(p.idx) === seq) {
              steppingSeq.delete(p.idx);
              steppingPos.delete(p.idx);
            }
          });
        } else {
          steppingSeq.delete(p.idx);
          steppingPos.delete(p.idx);
          ui.moveToken(p, false, moveOpts);
        }
      },
      dice: m => {
        if (!G.started) return;
        ui.rollDice(m.value);
      },
      ui: m => {
        if (!G.started || !G.players.length) return;
        applyUi(m.fn, m.args);
      },
      chat: m => { const h = handlers.user_chat; if (h) h(m); },
      over: m => { const h = handlers.user_over; if (h) h(m); },
      kicked: m => { const h = handlers.user_kicked; if (h) h(m); },
    };
  }

  /* ---------- 聊天 ---------- */
  function sendChat(text) {
    const clean = cleanChatText(text);
    if (!clean) return;
    if (isHost) {
      const hostName = (typeof G !== 'undefined' && G && G.players && G.players[0] && G.players[0].name)
        || hostNickname
        || '房主';
      const m = { t: 'chat', from: cleanLabel(hostName, 10) || '房主', seat: 0, text: clean };
      chatLog.push(m);
      if (chatLog.length > 50) chatLog.shift();
      const h = handlers.user_chat;
      if (h) h(m);
      relay(m);
    } else {
      toHost({ t: 'chat', from: myName, seat: mySeat, text: clean });
    }
  }

  function startHeartbeat() {
    if (hbTimer) return;
    hbTimer = setInterval(() => { if (active && isHost) broadcast({ t: 'hb' }); }, 4000);
  }

  function destroy() {
    joinGen++;
    clearJoinTimers();
    joinCtx = null;
    try { uninstallMirror(); } catch (e) { /* */ }
    try { if (typeof SUPA_RTC !== 'undefined') SUPA_RTC.close(); } catch (e) { /* */ }
    hostConn = null;
    peers.forEach(st => {
      if (st.discTimer) { clearTimeout(st.discTimer); st.discTimer = 0; }
      try { st.pc.close(); } catch (e) { /* */ }
    });
    peers.clear();
    active = false; isHost = false; roomCode = ''; mySeat = -1;
    conns.clear(); seats.clear(); seatNames.clear(); seatChars.clear();
    /* 房主重建房间 / 回菜单：清掉上局的重连凭证、宽限状态、聊天记录与未决决策，避免跨局残留 */
    seatTokens.clear(); disconnected.clear(); awaitingReady.clear();
    dropTimers.forEach(t => clearTimeout(t)); dropTimers.clear();
    pendingBySeat.clear();
    for (const [, entry] of pendingAsks) {
      clearTimeout(entry.timer);
      try { entry.res(null); } catch (e) { /* */ }
    }
    pendingAsks.clear();
    chatLog = [];
    steppingSeq.clear(); steppingPos.clear(); removedTokens.clear();
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    const hd = handlers.user_destroy;
    if (hd) { try { hd(); } catch (e) { /* */ } }
  }

  return {
    host, join, destroy, startHeartbeat,
    toSeat, broadcast, toHost, sendChat,
    installMirror, sendSync, snapshot, applySnapshot,
    broadcastStart, remapSeats,
    isRemoteSeat, isRemoteSeatOnline, askSeat, resolveAsk,
    guestHandlers,
    isGuest() { return active && !isHost; },
    setHostName(name) { hostNickname = cleanLabel(name, 10) || ''; },
    setMySeat(seat) { if (typeof seat === 'number' && seat >= 0) mySeat = seat; },
    markTokenRemoved(idx) { if (typeof idx === 'number') removedTokens.add(idx); },
    on(t, fn) { handlers['user_' + t] = fn; },
    get active() { return active; },
    get isHost() { return isHost; },
    get mySeat() { return mySeat; },
    get code() { return roomCode; },
    get guestCount() { return conns.size; },
    guestInfo() {
      const out = [];
      for (const [seat, c] of conns) out.push({ seat, id: c.peer });
      return out;
    },
  };
})();

if (typeof window !== 'undefined') window.NET = NET;
