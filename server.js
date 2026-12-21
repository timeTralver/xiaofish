'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8787);
const HOST = '127.0.0.1';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const LOG_PATH = process.env.LOG_PATH || path.join(__dirname, 'server.log');

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  // 服务由 CreateNoWindow 拉起，没有控制台，日志直接写文件
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch (e) { /* ignore */ }
  // 无控制台时不要写 stdout：管道写失败会抛 EPIPE 把 node 直接干掉
  try {
    if (process.stdout && process.stdout.isTTY) process.stdout.write(line + '\n');
  } catch (e) { /* ignore */ }
}

const clients = new Set();
let seq = 0;
const pending = new Map();
let lastState = { playing: null, hasVideo: null, ts: 0 };

function liveClient() {
  let last = null;
  for (const c of clients) if (c.ready) last = c;
  return last;
}

function sendAction(action) {
  const client = liveClient();
  if (!client) return Promise.reject(new Error('EXTENSION_NOT_CONNECTED'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('TIMEOUT'));
    }, 32000);
    pending.set(id, { resolve, reject, timer });
    try {
      client.send(JSON.stringify({ id, action }));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
}

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function drainFrames(buf, onText, onPing) {
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;

    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }

    let mask = null;
    if (masked) {
      if (buf.length - p < 4) break;
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;

    const payload = Buffer.from(buf.subarray(p, p + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    off = p + len;

    if (opcode === 0x1) onText(payload.toString('utf8'));
    else if (opcode === 0x9) onPing();
  }
  return buf.subarray(off);
}

function attachSocket(socket, head) {
  const client = {
    ready: true,
    send(text) {
      if (!socket.destroyed) socket.write(encodeFrame(text));
    },
    close() {
      try { socket.destroy(); } catch (e) { /* ignore */ }
    }
  };
  // 扩展重载会在服务端留下僵尸连接，新连接进来时把旧的统统踢掉，
  // 保证后续指令只发到活着的那个实例
  for (const old of Array.from(clients)) {
    try { old.close(); } catch (e) { /* ignore */ }
    clients.delete(old);
  }
  clients.add(client);
  log('extension connected, total=' + clients.size);

  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    buf = drainFrames(
      buf,
      (text) => {
        let msg;
        try { msg = JSON.parse(text); } catch (e) { return; }
        if (msg.type === 'hello') { log('extension hello'); return; }
        if (msg.type === 'log') { log('ext:', String(msg.line || '')); return; }
        if (msg.type === 'status') {
          lastState = { playing: !!msg.playing, hasVideo: !!msg.hasVideo, ts: Date.now() };
          return;
        }
        if (msg.type === 'pong' || msg.type === 'ping') return;
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg);
          else {
            const detail = [
              msg.error || 'EXT_ERROR',
              msg.result ? 'result=' + msg.result : '',
              msg.steps ? 'steps=' + JSON.stringify(msg.steps) : '',
              msg.debug ? 'debug=' + JSON.stringify(msg.debug) : ''
            ].filter(Boolean).join(' | ');
            p.reject(new Error(detail));
          }
        }
      },
      () => {
        if (!socket.destroyed) socket.write(Buffer.from([0x8a, 0x00]));
      }
    );
  });

  socket.on('close', () => {
    clients.delete(client);
    log('extension disconnected, total=' + clients.size);
  });
  socket.on('error', () => {
    clients.delete(client);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/health') {
    json(res, 200, { ok: true, extension: !!liveClient() });
    return;
  }

  if (url.pathname === '/state') {
    const fresh = Date.now() - lastState.ts < 8000;
    json(res, 200, {
      ok: true,
      playing: fresh ? lastState.playing : null,
      hasVideo: fresh ? lastState.hasVideo : null,
      extension: !!liveClient()
    });
    return;
  }

  if (url.pathname === '/action' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      let action = null;
      try { action = JSON.parse(body || '{}').action; } catch (e) { /* ignore */ }
      if (!action) { json(res, 400, { ok: false, error: 'BAD_REQUEST' }); return; }
      log('action ->', action);
      // 先回包再去执行，避免小窗 UI 同步等网络
      json(res, 200, { ok: true, accepted: true, extension: !!liveClient() });
      sendAction(action).then(
        (r) => log('action ok', action, r.result,
          r.steps ? 'steps=' + JSON.stringify(r.steps) : '',
          r.debug ? 'debug=' + JSON.stringify(r.debug) : ''),
        (err) => log('action failed', action, err.message)
      );
    });
    return;
  }

  if (url.pathname === '/shutdown' && req.method === 'POST') {
    json(res, 200, { ok: true });
    log('shutdown requested');
    setTimeout(() => process.exit(0), 150);
    return;
  }

  json(res, 404, { ok: false, error: 'NOT_FOUND' });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  attachSocket(socket, null);
});

server.on('error', (err) => {
  log('server error', err.message);
  setTimeout(() => process.exit(1), 100);
});

server.listen(PORT, HOST, () => {
  log('bridge listening on http://' + HOST + ':' + PORT);
});

setInterval(() => {
  for (const c of clients) {
    try { c.send(JSON.stringify({ type: 'ping' })); } catch (e) { /* ignore */ }
  }
}, 25000);
