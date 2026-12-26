/* ============================================================
 * SUPA-RTC —— 联机信令层（Supabase Realtime Broadcast + WebRTC）
 * ------------------------------------------------------------
 * 为什么：原方案 PeerJS 免费云信令（0.peerjs.com）在国内不稳、限流、
 * 无法自管。本层把「信令」搬进自家 Supabase 项目（WebSocket），
 * 「数据」仍走 WebRTC DataChannel P2P 直连（net.js 房主权威逻辑不变）。
 *
 * 拓扑：同一房间码 = 同一 Realtime topic（room:CODE）。
 *  - 房主：rpc mp_room_create 领码 → 监听 sig 广播
 *  - 客人：rpc mp_room_join 领座位 → 广播 hello → 房主定向回 offer
 *  - offer / answer / ice 全部经 sig 广播（带 to 字段定向，非目标端丢弃）
 *  - DataChannel 建立后信令静默；断线重连重新走一遍握手
 *
 * 依赖：window.SB（index.html [SB] 引导段）；无第三方库。
 * ============================================================ */
'use strict';

const SUPA_RTC = (() => {
  /* CN 可达 STUN 优先，Google STUN 兜底；可通过 window.SB.iceServers 覆盖（如接入 TURN） */
  const DEFAULT_ICE = [
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: 'stun:stun.qq.com:3478' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  function getIceServers() {
    try {
      const custom = typeof window !== 'undefined' && window.SB && window.SB.iceServers;
      if (Array.isArray(custom) && custom.length) return custom;
    } catch (e) { /* */ }
    return DEFAULT_ICE;
  }

  let ws = null;            // Phoenix WebSocket
  let wsJoined = false;     // phx_join 收到 status:'ok' 后才为 true
  let topic = '';
  let myId = '';            // 本端信令 id（client_id）
  let refSeq = 1;
  let hbTimer = 0;
  let onSig = null;         // (msg, from) => void：业务层回调（net.js 注册）
  let roomTimer = 0;        // mp_heartbeat 定时
  let wsReconnectTimer = 0; // 房主信令 WS 断线自动重连定时
  let wsReconnectTries = 0;
  let curCode = '';
  let amHost = false;
  let playing = false;
  let closing = false;
  let sessionGen = 0;
  const handlers = {};      // disconnect / reconnect（NET 层桥接）

  function clearReconnectTimer() {
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = 0; }
  }

  function scheduleHostReconnect() {
    if (!amHost || !curCode || closing) return;
    clearReconnectTimer();
    const delay = Math.min(15000, 1500 * Math.pow(2, Math.min(wsReconnectTries, 4)));
    wsReconnectTries++;
    const code = curCode;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = 0;
      if (!amHost || curCode !== code || closing) return;
      wsConnect(code, err => {
        if (err) {
          scheduleHostReconnect();
        } else {
          wsReconnectTries = 0;
          const h = handlers.reconnect; if (h) { try { h(); } catch (e) { /* */ } }
        }
      }, true);
    }, delay);
  }

  /* ---------- Phoenix WebSocket ---------- */
  function wsConnect(code, cb, isReconnect) {
    wsClose(!!isReconnect);
    closing = false;
    topic = 'room:' + code;
    curCode = code;
    myId = SB.clientId();
    if (!isReconnect) wsReconnectTries = 0;

    let sock;
    try {
      sock = new WebSocket(SB.url.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + SB.key + '&vsn=1.0.0');
    } catch (e) { cb && cb(e); return; }
    ws = sock;

    let settled = false;
    let joinRef = '';
    const done = err => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      cb && cb(err || null);
    };
    const failTimer = setTimeout(() => {
      if (settled) return;
      if (ws === sock) {
        ws = null; wsJoined = false;
        if (hbTimer) { clearInterval(hbTimer); hbTimer = 0; }
      }
      sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
      try { sock.close(); } catch (e) { /* */ }
      done(new Error('ws-timeout'));
    }, 10000);

    sock.onopen = () => {
      if (ws !== sock) return;
      joinRef = String(refSeq++);
      try {
        sock.send(JSON.stringify({
          topic, event: 'phx_join', ref: joinRef,
          payload: {
            access_token: SB.key,
            config: { broadcast: { self: false, ack: false }, presence: { key: myId }, private: false },
          },
        }));
      } catch (e) { done(e); return; }
      if (hbTimer) clearInterval(hbTimer);
      hbTimer = setInterval(() => {
        if (ws !== sock || sock.readyState !== 1) return;
        try { sock.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(refSeq++) })); } catch (e) { /* */ }
      }, 25000);
    };

    sock.onmessage = ev => {
      if (ws !== sock) return;
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      /* 等待匹配 phx_join 的 phx_reply（status:'ok'）后再放行 cb(null)，避免首条 hello 广播被丢弃 */
      if (!wsJoined && d.event === 'phx_reply' && String(d.ref) === joinRef) {
        const st = d.payload && d.payload.status;
        if (st === 'ok') {
          wsJoined = true;
          done(null);
        } else {
          wsClose(!!isReconnect);
          done(new Error('phx-join-' + (st || 'error')));
        }
        return;
      }
      /* broadcast 到达的两种形态都兼容：event=sig 或 event=broadcast&&payload.event=sig */
      let sig = null;
      if (d.event === 'sig' && d.payload) sig = d.payload;
      else if (d.event === 'broadcast' && d.payload && d.payload.event === 'sig') sig = d.payload.payload;
      if (sig && onSig && sig.from !== myId && (!sig.to || sig.to === myId)) {
        try { onSig(sig, sig.from); } catch (e) { /* */ }
      }
    };

    sock.onclose = () => {
      clearTimeout(failTimer);
      if (ws !== sock) return;
      const wasJoined = wsJoined;
      ws = null; wsJoined = false;
      if (hbTimer) { clearInterval(hbTimer); hbTimer = 0; }
      if (!settled) {
        done(new Error('ws-closed'));
        return;
      }
      if (wasJoined && !closing) {
        const h = handlers.disconnect; if (h) { try { h(); } catch (e) { /* */ } }
        if (amHost && curCode) scheduleHostReconnect();
      }
    };

    sock.onerror = () => {
      if (ws !== sock) return;
      if (!settled) {
        ws = null; wsJoined = false;
        if (hbTimer) { clearInterval(hbTimer); hbTimer = 0; }
        sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
        try { sock.close(); } catch (e) { /* */ }
        done(new Error('ws-error'));
      }
    };
  }

  function wsClose(keepRoomHb) {
    if (!keepRoomHb) clearReconnectTimer();
    if (hbTimer) { clearInterval(hbTimer); hbTimer = 0; }
    if (!keepRoomHb) stopRoomHeartbeat();
    if (ws) {
      const w = ws; ws = null;
      w.onopen = w.onclose = w.onmessage = w.onerror = null;
      try { w.close(); } catch (e) { /* */ }
    }
    wsJoined = false;
    if (!keepRoomHb) topic = '';
  }

  function bcast(msg) {
    if (!ws || ws.readyState !== 1 || !wsJoined) return false;
    try {
      ws.send(JSON.stringify({
        topic, event: 'broadcast', ref: String(refSeq++),
        payload: { type: 'broadcast', event: 'sig', payload: Object.assign({ from: myId }, msg) },
      }));
      return true;
    } catch (e) { return false; }
  }

  /* ---------- 房间表心跳 ---------- */
  function sendRoomHeartbeat() {
    if (!curCode) { stopRoomHeartbeat(); return; }
    SB.rpc('mp_heartbeat', { p_code: curCode, p_client: SB.clientId(), p_playing: amHost ? !!playing : null })
      .catch(() => { /* 断网容忍 */ });
  }
  function startRoomHeartbeat() {
    stopRoomHeartbeat();
    roomTimer = setInterval(sendRoomHeartbeat, 20000);
  }
  function stopRoomHeartbeat() { if (roomTimer) { clearInterval(roomTimer); roomTimer = 0; } }

  /* ---------- WebRTC 端 ---------- */
  /* makePeer() → RTCPeerConnection；channel 由调用方创建或由 ondatachannel 接收 */
  function makePeer() {
    return new RTCPeerConnection({ iceServers: getIceServers(), iceCandidatePoolSize: 2 });
  }

  /* ---------- 对外 API ---------- */
  return {
    /* 房主：创建房间（rpc + ws join），cb(code) / errcb(e) */
    hostRoom(theme, maxRounds, startMoney, cb, errcb) {
      const gen = ++sessionGen;
      closing = false;
      amHost = true; playing = false;
      SB.rpc('mp_room_create', { p_host: SB.clientId(), p_theme: theme, p_max_rounds: maxRounds, p_start_money: startMoney })
        .then(code => {
          if (gen !== sessionGen || closing) {
            if (code) try { SB.rpc('mp_room_close', { p_code: code, p_host: SB.clientId() }).catch(() => {}); } catch (e) { /* */ }
            return;
          }
          wsConnect(code, e => {
            if (gen !== sessionGen || closing) return;
            if (e) { errcb && errcb(e); return; }
            startRoomHeartbeat();
            cb && cb(code);
          }, false);
        })
        .catch(e => { if (gen === sessionGen && !closing) errcb && errcb(e); });
    },
    /* 客人：加入房间（rpc 校验 + ws join），cb(seat) / errcb */
    joinRoom(code, nickname, charId, cb, errcb) {
      const gen = ++sessionGen;
      closing = false;
      amHost = false; playing = false;
      SB.rpc('mp_room_join', { p_code: code, p_client: SB.clientId(), p_nickname: nickname, p_char_id: charId })
        .then(seat => {
          if (gen !== sessionGen || closing) return;
          if (seat == null || seat < 0) { errcb && errcb(new Error('room-full-or-missing')); return; }
          wsConnect(code, e => {
            if (gen !== sessionGen || closing) return;
            if (e) { errcb && errcb(e); return; }
            startRoomHeartbeat();
            cb && cb(seat);
          }, false);
        })
        .catch(e => { if (gen === sessionGen && !closing) errcb && errcb(e); });
    },
    setPlaying(v) {
      playing = !!v;
      if (amHost && curCode) sendRoomHeartbeat();
    },
    send: bcast,
    makePeer,
    get myId() { return myId; },
    get code() { return curCode; },
    get connected() { return !!(ws && ws.readyState === 1 && wsJoined); },
    on(t, fn) { if (t === 'sig') onSig = fn; else handlers[t] = fn; },
    close() {
      sessionGen++;
      closing = true;
      const prevCode = curCode;
      const wasHost = amHost;
      curCode = '';
      amHost = false;
      playing = false;
      clearReconnectTimer();
      wsClose(false);
      onSig = null;
      for (const k in handlers) delete handlers[k];
      if (prevCode && wasHost) {
        try { SB.rpc('mp_room_close', { p_code: prevCode, p_host: SB.clientId() }).catch(() => {}); } catch (e) { /* */ }
      }
    },
  };
})();

if (typeof window !== 'undefined') window.SUPA_RTC = SUPA_RTC;
