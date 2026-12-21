'use strict';

// 在独立端口模拟扩展，验证桥接服务的连接、状态和指令转发。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-test-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), LOG_PATH: path.join(temp, 'server.log') },
    stdio: 'ignore'
  });
  let socket;
  try {
    let health;
    for (let i = 0; i < 50; i++) {
      try { health = await (await fetch(base + '/health')).json(); break; } catch { await sleep(100); }
    }
    assert.deepEqual(health, { ok: true, extension: false });
    socket = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.send(JSON.stringify({ type: 'status', playing: true, hasVideo: true }));
    for (let i = 0; i < 50; i++) {
      const state = await (await fetch(base + '/state')).json();
      if (state.extension && state.playing === true && state.hasVideo === true) break;
      if (i === 49) throw new Error('extension status was not received');
      await sleep(50);
    }
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('action timeout')), 3000);
      socket.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (!msg.action) return;
        clearTimeout(timer);
        socket.send(JSON.stringify({ id: msg.id, ok: true, result: 'OK' }));
        resolve(msg.action);
      };
    });
    const response = await fetch(base + '/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'next' })
    });
    assert.equal((await response.json()).accepted, true);
    assert.equal(await received, 'next');
    console.log('Server bridge smoke test passed');
  } finally {
    if (socket) socket.close();
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
