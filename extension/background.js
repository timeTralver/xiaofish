'use strict';

/* 抖音遥控桥。
   - 暂停/继续：主世界直接操作 video 元素（页面内脚本 page.js）。
   - 切换视频：通过调试通道发“真实”按键/滚轮。抖音会校验 isTrusted，
     页面里 dispatch 的合成事件一律被忽略，只有这条通道有效。
   - 状态上报用 tab.audible，不打扰页面。 */

const WS_URL = 'ws://127.0.0.1:8787';
let socket = null;
let retryTimer = null;
let chain = Promise.resolve();
let dbgTab = null;
let dbgTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 步骤日志：写到服务端日志里，便于事后核对每一步真实结果
function step(msg) {
  try {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'log', line: String(msg) }));
  } catch (err) { /* ignore */ }
}

function scheduleReconnect() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, 2500);
}

function connect() {
  if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;
  try {
    socket = new WebSocket(WS_URL);
  } catch (err) {
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    try { socket.send(JSON.stringify({ type: 'hello' })); } catch (err) { /* ignore */ }
    pushStatus();
  };

  socket.onmessage = async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch (err) { return; }
    if (msg.type === 'ping') {
      try { socket.send(JSON.stringify({ type: 'pong' })); } catch (err) { /* ignore */ }
      return;
    }
    if (msg.id === undefined || !msg.action) return;

    // 串行化：一次只处理一个动作。并发会让两个请求抢同一个调试会话，互相踢掉。
    const task = async () => {
      let reply;
      try {
        const result = await handleAction(msg.action);
        reply = Object.assign({ id: msg.id }, result);
      } catch (err) {
        reply = { id: msg.id, ok: false, error: String((err && err.message) || err) };
      }
      try { socket.send(JSON.stringify(reply)); } catch (err) { /* ignore */ }
    };
    chain = chain.then(task, task);
  };

  socket.onclose = () => {
    socket = null;
    scheduleReconnect();
  };

  socket.onerror = () => { /* onclose follows */ };
}

// ------------------------------------------------------------- 找抖音标签页
async function findTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['*://*.douyin.com/*', '*://*.iesdouyin.com/*'] });
  } catch (err) { tabs = []; }

  if (!tabs.length) {
    try {
      const wins = await chrome.windows.getAll({ populate: true });
      for (const w of wins) {
        for (const t of (w.tabs || [])) {
          if (t.url && t.url.indexOf('douyin.com') >= 0) tabs.push(t);
        }
      }
    } catch (err) { /* ignore */ }
  }

  if (!tabs.length) return null;
  const audible = tabs.filter((t) => t.audible);
  if (audible.length) return audible[0];
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0];
}

// ----------------------------------------------------------- 页面内执行
async function ensurePage(tabId) {
  let has = false;
  try {
    const r = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: tabId }, world: 'MAIN',
      func: function () { return !!(window.__MR && window.__MR.run); }
    }), 2500, 'probe-page');
    has = !!(r && r[0] && r[0].result);
  } catch (err) { has = false; }
  if (!has) {
    await withTimeout(
      chrome.scripting.executeScript({ target: { tabId: tabId }, world: 'MAIN', files: ['page.js'] }),
      3000, 'inject'
    );
  }
}

// 后台标签页会被浏览器节流甚至冻结，冻结状态下页面脚本完全不执行（注入会一直挂着）。
// 用调试通道把它显式唤回 active 生命周期，这是不切前台、不刷新页面的唯一办法。
async function wakeTab(tabId) {
  try {
    await withTimeout(dbgAttach(tabId), 5000, 'attach');
  } catch (err) {
    step('wake attach fail: ' + String((err && err.message) || err));
    return false;
  }
  try { await withTimeout(dbgSend(tabId, 'Page.enable'), 2000, 'page-enable'); } catch (err) { /* ignore */ }
  try {
    await withTimeout(dbgSend(tabId, 'Page.setWebLifecycleState', { state: 'active' }), 2000, 'lifecycle');
  } catch (err) { /* ignore */ }
  // 关键：让页面“认为”自己是聚焦的。后台标签页默认 !hasFocus，
  // 抖音会因此忽略键盘/滚轮输入。
  try {
    await withTimeout(dbgSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }), 2000, 'focus');
    step('wake ok (focus emulated)');
  } catch (err) {
    step('wake focus fail: ' + String((err && err.message) || err));
  }
  await sleep(150);
  return true;
}

// 注入用的函数只能引用 window
function callFn(payload) {
  window.__MR_LAST = null;
  try {
    window.__MR.run(payload).then(
      function (r) { window.__MR_LAST = r || { ok: false, reason: 'EMPTY' }; },
      function (e) { window.__MR_LAST = { ok: false, reason: 'THROW:' + String((e && e.message) || e) }; }
    );
  } catch (e) {
    window.__MR_LAST = { ok: false, reason: 'THROW:' + String((e && e.message) || e) };
  }
  return true;
}

function readLast() {
  return window.__MR_LAST || null;
}

async function runPage(tabId, payload) {
  await chrome.scripting.executeScript({ target: { tabId: tabId }, world: 'MAIN', func: callFn, args: [payload] });
  const t0 = Date.now();
  while (Date.now() - t0 < 2600) {
    await sleep(55);
    const res = await chrome.scripting.executeScript({ target: { tabId: tabId }, world: 'MAIN', func: readLast });
    const v = res && res[0] ? res[0].result : null;
    if (v) return v;
  }
  return { ok: false, reason: 'PAGE_TIMEOUT' };
}

function withTimeout(promise, ms, tag) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT:' + tag)), ms))
  ]);
}

// 精确版：发起一次、等指定时间、读一次。不轮询，避免在后台标签页里堆几十次注入。
async function ask(tabId, payload, waitMs) {
  await withTimeout(
    chrome.scripting.executeScript({ target: { tabId: tabId }, world: 'MAIN', func: callFn, args: [payload] }),
    3000, 'call'
  );
  await sleep(waitMs === undefined ? 120 : waitMs);
  const res = await withTimeout(
    chrome.scripting.executeScript({ target: { tabId: tabId }, world: 'MAIN', func: readLast }),
    3000, 'read'
  );
  return (res && res[0] && res[0].result) || { ok: false, reason: 'NO_RESULT' };
}

// ----------------------------------------------------------- 调试通道（真实输入）
async function dbgAttach(tabId) {
  if (dbgTab === tabId) return;
  if (dbgTab !== null) {
    try { await chrome.debugger.detach({ tabId: dbgTab }); } catch (err) { /* ignore */ }
    dbgTab = null;
  }
  try {
    await chrome.debugger.attach({ tabId: tabId }, '1.3');
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (msg.indexOf('Another debugger') >= 0 || msg.indexOf('already attached') >= 0) {
      try { await chrome.debugger.detach({ tabId: tabId }); } catch (err2) { /* ignore */ }
      await sleep(150);
      await chrome.debugger.attach({ tabId: tabId }, '1.3');
    } else {
      throw err;
    }
  }
  dbgTab = tabId;
}

function scheduleDetach(ms) {
  if (dbgTimer) clearTimeout(dbgTimer);
  dbgTimer = setTimeout(async () => {
    if (dbgTab === null) return;
    const id = dbgTab;
    dbgTab = null;
    try { await chrome.debugger.detach({ tabId: id }); } catch (err) { /* ignore */ }
  }, ms || 20000);
}

function dbgSend(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId: tabId }, method, params);
}

// 全程走调试通道，不用 chrome.scripting（后台标签页上它会挂住不返回）
async function evalIn(tabId, expression, awaitPromise, timeoutMs) {
  const r = await withTimeout(dbgSend(tabId, 'Runtime.evaluate', {
    expression: expression,
    returnByValue: true,
    awaitPromise: !!awaitPromise,
    timeout: timeoutMs || 5000
  }), (timeoutMs || 5000) + 2000, 'eval');
  if (r && r.exceptionDetails) {
    return { __err: String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'EXCEPTION') };
  }
  return r && r.result ? r.result.value : undefined;
}

let PAGE_SRC = null;
async function pageSrc() {
  if (!PAGE_SRC) {
    const res = await fetch(chrome.runtime.getURL('page.js'));
    PAGE_SRC = await res.text();
  }
  return PAGE_SRC;
}

async function ensurePageCDP(tabId) {
  const alive = await evalIn(tabId, '!!(window.__MR && window.__MR.run && window.__MR.v===21)', false);
  if (alive === true) return true;
  const src = await pageSrc();
  await evalIn(tabId, src, false);
  const ok = await evalIn(tabId, '!!(window.__MR && window.__MR.run && window.__MR.v===21)', false);
  return ok === true;
}

async function pageRun(tabId, payload, waitMs) {
  const t0 = Date.now();
  const expr = 'window.__MR_LAST=null;window.__MR.run(' + JSON.stringify(payload) + ').then(' +
    'function(r){window.__MR_LAST=r||{ok:false,reason:"EMPTY"}},' +
    'function(e){window.__MR_LAST={ok:false,reason:"THROW:"+String((e&&e.message)||e)}}),1';
  try {
    await evalIn(tabId, expr, false);
    await sleep(waitMs === undefined ? 150 : waitMs);
    const v = await evalIn(tabId, 'window.__MR_LAST', false);
    step('run ' + (payload.action || '?') + ' ' + (Date.now() - t0) + 'ms ' + JSON.stringify(v || null).slice(0, 90));
    return v || { ok: false, reason: 'NO_RESULT' };
  } catch (err) {
    step('run ' + (payload.action || '?') + ' FAIL ' + (Date.now() - t0) + 'ms ' + String((err && err.message) || err));
    throw err;
  }
}

// 一次往返把整个异步动作跑完（页面内自己轮询），比"发一次+睡+读一次"少两次往返，
// 而且切换一发生就立刻返回，不用傻等到超时。
async function pageWalk(tabId, payload, ms) {
  const t0 = Date.now();
  try {
    const v = await evalIn(tabId, 'window.__MR.run(' + JSON.stringify(payload) + ')', true, (ms || 3000) + 3000);
    if (v && typeof v === 'object' && !v.__err) {
      step('walk ' + (payload.action || '?') + ' ' + (Date.now() - t0) + 'ms ' + JSON.stringify(v).slice(0, 170));
      return v;
    }
    step('walk ' + (payload.action || '?') + ' no-result ' + String(v && v.__err || ''));
  } catch (err) {
    step('walk ' + (payload.action || '?') + ' FAIL ' + String((err && err.message) || err));
  }
  return pageRun(tabId, payload, ms || 300);
}

// 注意：这里曾经有一个“刷到底就整页重载”的自愈逻辑，必须保留这条注释。
// 实测重载后抖音会跳到 /jingxuan（精选网格页），那里没有上下滑的视频流，
// 指纹变 none，之后连暂停/继续都彻底失灵——比“切不动”严重得多。
// 所以现在任何情况下都不许 reload 抖音标签页，切不动就如实返回失败。

async function pressKey(tabId, isNext) {
  const key = isNext ? 'ArrowDown' : 'ArrowUp';
  const vk = isNext ? 40 : 38;
  const base = { key: key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0 };
  await withTimeout(dbgSend(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base)), 2000, 'kd');
  await sleep(30);
  await withTimeout(dbgSend(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base)), 2000, 'ku');
}

async function wheelOnce(tabId, isNext) {
  const c = await pageRun(tabId, { action: 'center' }, 130);
  if (!c || !c.ok || !c.x) return 'no-center';
  const dir = isNext ? 1 : -1;
  try {
    await withTimeout(dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'none', buttons: 0 }), 1500, 'mv');
    // 只滚一次。发两次会被抖音当成两次独立操作或整段吞掉，是"一次跳两条 / 随机弹"的来源。
    // 滚轮事件 Chrome 不回执，等它只会白等 2 秒——投递后立刻往下走。
    dbgSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY: dir * 600, modifiers: 0
    }).catch(function () { });
    await sleep(150);
  } catch (err) {
    return 'wheel-err:' + String((err && err.message) || err).slice(0, 30);
  }
  return 'wheel@' + c.x + ',' + c.y;
}

// 抖音一条视频真实切换耗时实测 1.2~2.6 秒。以前只等 0.9 秒就判失败，
// 于是补按键、补滚轮，最后还整页重载——页面被搞坏，用户看到的就是“卡住然后连暂停都失灵”。
// 现在：一次滚轮 + 等满 3.6 秒；还不够再补一次方向键 + 等 2.6 秒；仍不成如实返回失败。
// 全程不发第二次以上输入、不 reload。
const SWITCH_WAIT = 3600;

async function switchOne(tabId, isNext) {
  const steps = [];
  const b = await pageWalk(tabId, { action: 'sig' }, 600);
  const from = (b && b.sig) || 'none';
  const fromE = (b && b.esig) || from;
  steps.push('from:' + from);

  // 暂停状态下抖音对滚轮不响应，先确保当前这条在播
  await pageWalk(tabId, { action: 'want', mode: 'play' }, 250);

  // 首选方向键：这是抖音原生的“上一条/下一条”，比滚轮确定得多
  await pressKey(tabId, isNext);
  steps.push('key:' + (isNext ? 'Down' : 'Up'));
  let r = await pageWalk(tabId, { action: 'waitChange', from: from, fromE: fromE, ms: SWITCH_WAIT }, SWITCH_WAIT + 2500);
  if (r && r.changed) { steps.push('key ok'); return { changed: true, from: from, now: r.sig, steps: steps }; }
  steps.push('key no');

  // 方向键没反应再补一次滚轮（同一次点击只补这一下）
  steps.push(await wheelOnce(tabId, isNext));
  r = await pageWalk(tabId, { action: 'waitChange', from: from, fromE: fromE, ms: 2600 }, 5200);
  if (r && r.changed) { steps.push('wheel ok'); return { changed: true, from: from, now: r.sig, steps: steps }; }
  steps.push('wheel no');

  // 最后再静等几秒：有时候输入早就生效了，只是新视频还在加载、swiper 没到位。
  // 不补任何输入，只等，避免"点了不动 → 再点一下 → 跳两条"。
  r = await pageWalk(tabId, { action: 'waitChange', from: from, fromE: fromE, ms: 4000 }, 7500);
  if (r && r.changed) { steps.push('late ok'); return { changed: true, from: from, now: r.sig, steps: steps }; }
  steps.push('late no');

  return { changed: false, from: from, now: (r && r.sig) || '?', steps: steps };
}

// ------------------------------------------------------------------ 状态
async function pushStatus() {
  try {
    const tab = await findTab();
    const playing = !!(tab && tab.audible);
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'status', playing: playing, hasVideo: !!tab }));
    }
  } catch (err) { /* ignore */ }
}

// ------------------------------------------------------------------ 动作
async function handleAction(action) {
  if (action === 'reload') {
    setTimeout(() => { try { chrome.runtime.reload(); } catch (err) { /* ignore */ } }, 300);
    return { ok: true, result: 'RELOADING' };
  }

  const tab = await findTab();
  if (!tab) return { ok: false, result: 'NO_TAB', error: 'NO_DOUYIN_TAB' };
  const tabId = tab.id;
  step('act ' + action + ' tab=' + tabId + ' audible=' + !!tab.audible + ' discarded=' + !!tab.discarded + ' frozen=' + !!tab.frozen);

  // 先把页面从后台冻结里唤醒；所有页面操作都走调试通道
  if (action === 'probe' || action === 'toggle' || action === 'next' || action === 'prev' || action === 'reset') {
    const woke = await wakeTab(tabId);
    if (!woke) return { ok: false, result: 'WAKE_FAILED' };
    let ready = false;
    try { ready = await ensurePageCDP(tabId); } catch (err) {
      step('ensurePageCDP err: ' + String((err && err.message) || err));
    }
    step('page ready=' + ready);
    if (!ready) return { ok: false, result: 'PAGE_NOT_READY' };
  }

  if (action === 'diag') {
    await wakeTab(tabId);
    await ensurePageCDP(tabId);
    const txt = await evalIn(tabId, 'String(document.body.innerText||"").replace(/[\\r\\n\\t ]+/g," ").slice(0,320)', false);
    const links = await evalIn(tabId, 'JSON.stringify(Array.prototype.slice.call(document.querySelectorAll("a,[role=tab],li,span")).map(function(e){return String(e.innerText||"").trim().slice(0,6)}).filter(function(s){return s && s.length<8}).slice(0,50))', false);
    return { ok: true, result: 'DIAG', debug: { txt: txt, links: links } };
  }

  if (action === 'probe') {
    const r = await pageRun(tabId, { action: 'probe' }, 200);
    return { ok: true, result: 'PROBE', debug: r };
  }

  if (action === 'reset') {
    const r = await pageRun(tabId, { action: 'reset' }, 500);
    return { ok: true, result: 'RESET', debug: r };
  }

  if (action === 'hardreload') {
    await wakeTab(tabId);
    await withTimeout(dbgSend(tabId, 'Page.reload', { ignoreCache: false }), 6000, 'reload');
    await sleep(9000);
    await wakeTab(tabId);
    await ensurePageCDP(tabId);
    const u = await evalIn(tabId, 'location.href', false);
    let fixed = 'no';
    if (String(u || '').indexOf('jingxuan') >= 0) {
      const expr = '(function(){var all=document.querySelectorAll("a,li,[role=tab],span,div");' +
        'for(var i=0;i<all.length;i++){var t=String(all[i].innerText||"").trim();' +
        'if(t==="推荐"){var r=all[i].getBoundingClientRect();' +
        'if(r.width>2&&r.height>2&&r.top>=0&&r.top<window.innerHeight)return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};}}' +
        'return null;})()';
      const pos = await evalIn(tabId, expr, false);
      if (pos && pos.x) {
        await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, button: 'none', buttons: 0 }).catch(function () { });
        await sleep(60);
        await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', buttons: 1, clickCount: 1 }).catch(function () { });
        await sleep(70);
        await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', buttons: 0, clickCount: 1 }).catch(function () { });
        fixed = 'clicked@' + pos.x + ',' + pos.y;
        await sleep(6000);
      }
    }
    return { ok: true, result: 'HARD_RELOADED', debug: { url: u, fixed: fixed } };
  }

  if (action === 'reloadpage') {
    await wakeTab(tabId);
    await ensurePageCDP(tabId);
    const expr = '(function(){var all=document.querySelectorAll("a,li,[role=tab],span,div");' +
      'for(var i=0;i<all.length;i++){var t=String(all[i].innerText||"").trim();' +
      'if(t==="推荐"){var r=all[i].getBoundingClientRect();' +
      'if(r.width>2&&r.height>2&&r.top>=0&&r.top<window.innerHeight)return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};}}' +
      'return null;})()';
    const pos = await evalIn(tabId, expr, false);
    if (!pos || !pos.x) return { ok: false, result: 'NO_RECOMMEND_BTN', debug: { pos: pos } };
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, button: 'none', buttons: 0 });
    await sleep(50);
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(70);
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(6000);
    return { ok: true, result: 'CLICKED_RECOMMEND', debug: { pos: pos } };
  }

  if (action === 'toggle') {
    const r = await pageRun(tabId, { action: 'toggle' }, 300);
    await sleep(120);
    pushStatus();
    if (!r || !r.ok) return { ok: false, result: (r && r.reason) || 'TOGGLE_FAILED' };
    return { ok: true, result: r.playing ? 'PLAYING' : 'PAUSED' };
  }

  if (action === 'next' || action === 'prev') {
    const isNext = action === 'next';
    let out = { changed: false, from: '?', now: '?', steps: ['not-run'] };
    try {
      out = await switchOne(tabId, isNext);
    } catch (err) {
      out.steps.push('err:' + String((err && err.message) || err).slice(0, 50));
      step('switch err: ' + String((err && err.message) || err));
    } finally {
      scheduleDetach(30000);
    }

    if (out.changed) await pageWalk(tabId, { action: 'want', mode: 'play' }, 150);
    pushStatus();
    step('switch ' + action + ' ' + (out.changed ? 'OK' : 'FAIL') + ' ' + out.from + ' -> ' + out.now + ' [' + out.steps.join('|') + ']');
    return {
      ok: out.changed,
      result: out.changed ? 'SWITCHED' : 'UNCHANGED',
      steps: out.steps,
      debug: { from: out.from, now: out.now }
    };
  }

  return { ok: false, result: 'UNKNOWN_ACTION' };
}

// ------------------------------------------------------------------ 启动
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.debugger.onDetach.addListener((source) => {
  if (dbgTab !== null && source && source.tabId === dbgTab) dbgTab = null;
});
chrome.alarms.create('keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  if (!socket || socket.readyState !== 1) connect();
  else { try { socket.send(JSON.stringify({ type: 'ping' })); } catch (err) { /* ignore */ } }
  pushStatus();
});
setInterval(pushStatus, 3000);

connect();
