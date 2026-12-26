#!/usr/bin/env node
/* 本地 Supabase mock（零第三方依赖）：Phoenix Realtime 信令转发（自研 RFC 6455 WS）+ 联机 RPC
 * 用途：无外网（或 supabase 被阻断）时对联机链路做端到端验证。
 * 浏览器侧：?sb=http://127.0.0.1:8124 即可全链路接入。
 * 用法：node tools/mock-supabase.mjs [port]  （默认 8124，也可通过 MOCK_SUPABASE_PORT 指定） */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';

const PORT = Number(process.env.MOCK_SUPABASE_PORT || process.argv[2] || 8124);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ---------- 零依赖 RFC 6455 WebSocket 封装 ---------- */
function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = 1; // OPEN
    this._buf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];

    socket.on('data', chunk => this._onData(chunk));
    socket.on('close', () => this._finish());
    socket.on('error', () => this._finish());
  }

  send(data) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    try { this.socket.write(encodeFrame(0x1, payload)); } catch { this._finish(); }
  }

  close(code = 1000) {
    if (this.readyState !== 1) return;
    this.readyState = 2;
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code, 0);
    try { this.socket.end(encodeFrame(0x8, b)); } catch { /* ignore */ }
    this._finish();
  }

  _finish() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) { this.close(1009); return; }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this._buf.subarray(offset, offset + payloadLen));
      this._buf = this._buf.subarray(offset + payloadLen);

      if (masked) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      // Control frames (Close / Ping / Pong)
      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (this.readyState === 1 && !this.socket.destroyed) {
          try { this.socket.write(encodeFrame(0xA, payload)); } catch { /* ignore */ }
        }
        continue;
      }
      if (opcode === 0xA) continue;

      // Data frames (text / binary / continuation)
      if (opcode !== 0x0) {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
      } else {
        this._fragChunks.push(payload);
      }

      if (fin) {
        const full = this._fragChunks.length === 1 ? this._fragChunks[0] : Buffer.concat(this._fragChunks);
        const op = this._fragOpcode;
        this._fragOpcode = 0;
        this._fragChunks = [];
        if (op === 0x1) this.emit('message', full.toString('utf8'));
        else if (op === 0x2) this.emit('message', full);
      }
    }
  }
}

/* ---------- 内存状态（与 supabase/migrations/20261003000001_init.sql 保持一致） ---------- */
const rooms = new Map();     // code -> { host, status, theme, maxRounds, startMoney, members: Map<clientId, {seat, nickname, charId, heartbeat}>, updatedAt }
const players = new Map();   // clientId -> row

function genCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}

const clampInt = (v, min, max) => {
  const n = Math.trunc(Number(v) || 0);
  return Math.max(min, Math.min(max, n));
};

/* ---------- HTTP: REST RPC & Health ---------- */
const http = createServer((req, res) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...cors });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && urlPath === '/__health') {
    json(200, { ok: true, port: http.address()?.port || PORT, rooms: rooms.size });
    return;
  }
  if (req.method === 'GET' && urlPath === '/rest/v1/players') {
    const rows = Array.from(players.values()).sort((a, b) => (b.best_money - a.best_money) || (b.wins - a.wins));
    json(200, rows.slice(0, 50));
    return;
  }

  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    let args = {};
    try { args = JSON.parse(body || '{}'); } catch { /* ignore malformed body */ }
    const rpc = urlPath.match(/\/rest\/v1\/rpc\/(\w+)/);
    if (!rpc) {
      json(404, { error: 'not found' });
      return;
    }

    const name = rpc[1];
    const now = Date.now();
    if (name === 'mp_room_create') {
      const code = genCode();
      rooms.set(code, {
        host: String(args.p_host || ''),
        status: 'lobby',
        theme: String(args.p_theme || 'classic'),
        maxRounds: clampInt(args.p_max_rounds, 0, 999),
        startMoney: clampInt(args.p_start_money || 30000, 1000, 1000000),
        members: new Map(),
        updatedAt: now,
      });
      json(200, code);
      return;
    }

    if (name === 'mp_room_join') {
      const code = String(args.p_code || '').toUpperCase();
      const r = rooms.get(code);
      if (!r || r.status === 'closed') { json(200, -1); return; }

      const clientId = String(args.p_client || ('anon_' + Math.random().toString(36).slice(2)));
      const nickname = String(args.p_nickname || '玩家').trim().slice(0, 10) || '玩家';
      const charId = String(args.p_char_id || 'boss');

      const existing = r.members.get(clientId);
      if (existing && existing.seat >= 1 && existing.seat <= 3) {
        existing.nickname = nickname;
        existing.charId = charId;
        existing.heartbeat = now;
        json(200, existing.seat);
        return;
      }

      const taken = new Set();
      for (const m of r.members.values()) {
        if (m.seat >= 1 && m.seat <= 3 && (now - m.heartbeat) <= 45000) taken.add(m.seat);
      }
      let assigned = -1;
      for (let s = 1; s <= 3; s++) {
        if (!taken.has(s)) { assigned = s; break; }
      }
      r.members.set(clientId, { seat: assigned, nickname, charId, heartbeat: now });
      json(200, assigned);
      return;
    }

    if (name === 'mp_heartbeat') {
      const code = String(args.p_code || '').toUpperCase();
      const r = rooms.get(code);
      if (r && r.status !== 'closed') {
        const clientId = String(args.p_client || '');
        const m = r.members.get(clientId);
        if (m) m.heartbeat = now;
        if (clientId && clientId === r.host) {
          r.updatedAt = now;
          if (typeof args.p_playing === 'boolean') {
            r.status = args.p_playing ? 'playing' : 'lobby';
          }
        }
      }
      json(200, null);
      return;
    }

    if (name === 'mp_room_close') {
      const code = String(args.p_code || '').toUpperCase();
      const r = rooms.get(code);
      if (r && (!args.p_host || r.host === String(args.p_host))) {
        r.status = 'closed';
        r.updatedAt = now;
      }
      json(200, null);
      return;
    }

    if (name === 'report_round') {
      const cid = String(args.p_client_id || '');
      if (cid) {
        const nick = String(args.p_nickname || '玩家').trim().slice(0, 10) || '玩家';
        const prev = players.get(cid) || {
          client_id: cid, nickname: nick, char_id: 'boss',
          wins: 0, rounds: 0, rent_total: 0, jail_times: 0, best_money: 0,
        };
        prev.nickname = nick;
        prev.char_id = String(args.p_char_id || prev.char_id || 'boss');
        prev.wins += args.p_won ? 1 : 0;
        prev.rounds += 1;
        prev.rent_total += clampInt(args.p_rent, 0, 100000000);
        prev.jail_times += clampInt(args.p_jail, 0, 1000);
        prev.best_money = Math.max(prev.best_money, clampInt(args.p_money, 0, 100000000));
        prev.updated_at = new Date().toISOString();
        players.set(cid, prev);
      }
      json(200, null);
      return;
    }

    if (name === 'mp_room_gc') {
      for (const r of rooms.values()) {
        if (r.status !== 'closed' && (now - r.updatedAt) > 180000) {
          r.status = 'closed';
          r.updatedAt = now;
        }
      }
      json(200, null);
      return;
    }

    json(200, null);
  });
});

/* ---------- WS: Phoenix Realtime Broadcast 转发 ---------- */
const topics = new Map();   // topic -> Set<WsClient>

http.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const ws = new WsClient(socket);
  if (head && head.length) ws._onData(head);

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.event === 'phx_join') {
      if (!topics.has(m.topic)) topics.set(m.topic, new Set());
      topics.get(m.topic).add(ws);
      ws.send(JSON.stringify({ topic: m.topic, event: 'phx_reply', ref: m.ref, payload: { status: 'ok', response: {} } }));
      return;
    }
    if (m.event === 'phx_leave') {
      const set = topics.get(m.topic);
      if (set) set.delete(ws);
      ws.send(JSON.stringify({ topic: m.topic, event: 'phx_reply', ref: m.ref, payload: { status: 'ok', response: {} } }));
      return;
    }
    if (m.event === 'heartbeat') {
      ws.send(JSON.stringify({ topic: 'phoenix', event: 'phx_reply', ref: m.ref, payload: { status: 'ok', response: {} } }));
      return;
    }
    if (m.event === 'broadcast' && m.payload && m.payload.type === 'broadcast') {
      /* 还原成到达端期待的形态：event=sig, payload=自定义消息 */
      const out = JSON.stringify({ topic: m.topic, event: m.payload.event, payload: m.payload.payload, ref: null });
      const set = topics.get(m.topic);
      if (set) {
        for (const peer of set) {
          if (peer !== ws && peer.readyState === 1) peer.send(out);
        }
      }
    }
  });

  ws.on('close', () => {
    for (const [topic, set] of topics) {
      set.delete(ws);
      if (set.size === 0) topics.delete(topic);
    }
  });
});

http.listen(PORT, '127.0.0.1', () => {
  const addr = http.address();
  console.log(`mock supabase on :${addr.port}`);
});
