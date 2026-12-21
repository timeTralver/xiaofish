/* 主世界辅助脚本（chrome.scripting 注入，world:'MAIN'）。只做三件事：
   1) 伪装“可见+聚焦”，抖音不会因为后台标签页自己暂停；
   2) 补动画帧：后台标签页 rAF 被浏览器停掉，抖音滑动动画走不完；
   3) 读状态 / 播放暂停 / 判断“换没换条”——真正的切换按键由 background 通过调试通道发真实按键。
   页面里的合成事件一律被抖音忽略（校验 isTrusted），所以这里不发任何假事件。 */
(function () {
  try { Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: function () { return false; } }); } catch (e) { }
  try { Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: function () { return 'visible'; } }); } catch (e) { }
  try { Object.defineProperty(Document.prototype, 'webkitHidden', { configurable: true, get: function () { return false; } }); } catch (e) { }
  try { Object.defineProperty(Document.prototype, 'webkitVisibilityState', { configurable: true, get: function () { return 'visible'; } }); } catch (e) { }
  try { Document.prototype.hasFocus = function () { return true; }; } catch (e) { }
  try { window.addEventListener('visibilitychange', function (e) { e.stopImmediatePropagation(); }, true); } catch (e) { }

  // 动画帧兜底
  if (!window.__MR_RAF) {
    window.__MR_RAF = true;
    var rafReal = window.requestAnimationFrame.bind(window);
    var cafReal = window.cancelAnimationFrame.bind(window);
    var pending = {};
    window.requestAnimationFrame = function (cb) {
      var id = rafReal(function (t) {
        if (pending[id] !== undefined) { clearTimeout(pending[id]); delete pending[id]; }
        try { cb(t); } catch (e) { }
      });
      pending[id] = setTimeout(function () {
        delete pending[id];
        try { cafReal(id); } catch (e) { }
        try { cb(performance.now()); } catch (e) { }
      }, 50);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      if (pending[id] !== undefined) { clearTimeout(pending[id]); delete pending[id]; }
      try { cafReal(id); } catch (e) { }
    };
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function areaOf(v) {
    var r = v.getBoundingClientRect();
    var w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
    var h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
    return w * h;
  }

  function videos() {
    return Array.prototype.slice.call(document.querySelectorAll('video')).filter(function (v) { return v.isConnected; });
  }

  // 自愈：之前把滑动层推到超出已加载范围时，屏幕会变空白。
  // 每次注入顺手检查一次，发现视口里没有任何视频就把位移清掉、滚回顶部。
  (function healIfBlank() {
    try {
      var list = videos();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      for (var i = 0; i < list.length; i++) {
        var r = list[i].getBoundingClientRect();
        var w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        var h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        if (w * h > vw * vh * 0.15) return;
      }
      var nodes = document.querySelectorAll('[style*="translate3d"]');
      for (var j = 0; j < nodes.length; j++) {
        var t = String(nodes[j].style.transform || '');
        if (t.indexOf('translate3d(0px,') === 0) nodes[j].style.transform = '';
      }
      var host = document.querySelector('div[class*="uLD680jl"]');
      if (host) { try { host.scrollTop = 0; } catch (e) { } }
      try { window.scrollTo(0, 0); } catch (e) { }
    } catch (e) { }
  })();

  // 最靠近屏幕中心、且占据画面的那条才算“当前”
  function pick() {
    var list = videos();
    if (!list.length) return null;
    var vw = window.innerWidth, vh = window.innerHeight;
    var cy = vh / 2;
    var best = null;
    var bestD = Infinity;
    var bestAny = null;
    var bestAnyA = 0;
    for (var i = 0; i < list.length; i++) {
      var a = areaOf(list[i]);
      if (a < vw * vh * 0.15) continue;
      if (a > bestAnyA) { bestAnyA = a; bestAny = list[i]; }
      // 优先 duration 已知的那条；duration 为 Infinity/NaN 的是直播或还没装载完的流
      if (!isFinite(list[i].duration) || list[i].duration <= 0) continue;
      var r = list[i].getBoundingClientRect();
      var d = Math.abs((r.top + r.height / 2) - cy);
      if (d < bestD) { bestD = d; best = list[i]; }
    }
    if (best) return best;
    // 全都还没拿到时长：退回占屏最大的那个，总比判定“没有视频”强
    if (bestAny) return bestAny;
    return null;
  }

  // 当前视频所在的 swiper 页序号：抖音的 feed 是 .dySwiperSlide 轮播，
  // 每切一条这个序号就变。video 元素只有 4 个、会被复用，光看元素和 src 会漏判。
  function slideOf(v) {
    var n = v, d = 0;
    while (n && d < 10) {
      if (n.classList && n.classList.contains('dySwiperSlide')) return n;
      n = n.parentElement; d++;
    }
    return null;
  }

  function slideIdx(v) {
    var s = slideOf(v);
    if (!s) return -1;
    // 用父节点的 children 序号，别每次 document.querySelectorAll('.dySwiperSlide')
    // ——切换动画期间每 50ms 全文档扫一遍会强制重排，正是“卡一下”的来源之一。
    var p = s.parentElement;
    if (!p) return -1;
    return Array.prototype.indexOf.call(p.children, s);
  }

  // 指纹：抖音每张卡片外层类名带 video_<作品id>
  function idOf(v) {
    if (!v) return 'none';
    var n = v;
    var d = 0;
    while (n && d < 8) {
      var m = String(n.className || '').match(/video_(\d{8,})/);
      if (m) return 'id' + m[1];
      n = n.parentElement;
      d++;
    }
    var src = String(v.currentSrc || v.src || '');
    if (src) return 'src' + src.slice(-32);
    return 's' + slideIdx(v) + 'x' + videos().indexOf(v);
  }

  // 切换信号：抖音的 video 是流式的，src 经常为空、位置又固定，
  // 光靠这些判断“换没换”必然误判。改成监听视频加载事件计数——
  // 换了一条就一定会有一个 video 触发 loadstart/loadedmetadata/emptied。
  if (!window.__MR_SEQ_HOOK) {
    window.__MR_SEQ_HOOK = true;
    window.__MR_SEQ = 0;
    var bump = function (e) {
      var t = e && e.target;
      if (t && t.tagName === 'VIDEO') window.__MR_SEQ++;
    };
    document.addEventListener('loadstart', bump, true);
    document.addEventListener('loadedmetadata', bump, true);
    document.addEventListener('emptied', bump, true);
  }

  function elIdx(v) {
    if (!window.__MR_ELS) window.__MR_ELS = [];
    var i = window.__MR_ELS.indexOf(v);
    if (i < 0) { window.__MR_ELS.push(v); i = window.__MR_ELS.length - 1; }
    return i;
  }

  function sig() {
    var v = pick();
    if (!v) return 'none';
    // 只认“真实内容变化”：swiper 页序号、视频元素、源、时长。
    // 不能用加载事件计数（预加载会让它涨）也不能用 currentTime（正常播放就会涨）。
    var dur = isFinite(v.duration) ? Math.round(v.duration * 10) : -1;
    return 's' + slideIdx(v) + 'e' + elIdx(v) +
      '#' + String(v.currentSrc || v.src || '').slice(-18) +
      '#' + dur;
  }

  // 身份指纹（不含时长）：同一条视频加载完成后 duration 才变成真值，
  // 只用 sig 判定会把“加载完成”误当成“切换成功”。
  function esig() {
    var v = pick();
    if (!v) return 'none';
    return 's' + slideIdx(v) + 'e' + elIdx(v) + '#' + String(v.currentSrc || v.src || '').slice(-18);
  }

  function quietOthers(cur) {
    var list = videos();
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (o === cur) continue;
      if (o.paused) continue;
      // 抖音会提前静音预加载下一条。别去 pause 它——
      // pause 一下它就得重新起播，用户听到的就是“卡一下才切过去”。
      if (o.muted) continue;
      try { o.pause(); } catch (e) { }
    }
  }

  if (!window.__MR_TIMER) {
    window.__MR_TIMER = setInterval(function () {
      try {
        // 切换过程中绝不能插手：这时 pick() 还指着上一条，
        // quietOthers 会把刚加载好的下一条 pause 掉、再把上一条 play 起来，
        // 两条视频互相抢，用户看到的就是“卡一会儿”。
        if (window.__MR_BUSY) return;
        if (window.__MR_WANT !== 'play') return;
        if (Date.now() > (window.__MR_UNTIL || 0)) { window.__MR_WANT = 'idle'; return; }
        var v = pick();
        if (!v || v.ended) return;
        quietOthers(v);
        if (v.paused) v.play().catch(function () { });
      } catch (e) { }
    }, 400);
  }

  function setWant(mode, ms) {
    window.__MR_WANT = mode;
    window.__MR_UNTIL = Date.now() + (ms || 0);
  }

  async function doToggle() {
    var v = pick();
    if (!v) {
      // 兜底：取占屏最大的那个，宁可操作它也别报 NO_VIDEO
      var list = videos(), bestA = 0;
      for (var i = 0; i < list.length; i++) {
        var a = areaOf(list[i]);
        if (a > bestA) { bestA = a; v = list[i]; }
      }
    }
    if (!v) return { ok: false, reason: 'NO_VIDEO' };
    if (!v.paused) {
      setWant('pause', 0);
      try { v.pause(); } catch (e) { }
      await sleep(80);
      if (!v.paused) { try { v.pause(); } catch (e) { } }
      return { ok: true, playing: !v.paused };
    }
    setWant('play', 25000);
    quietOthers(v);
    try {
      await v.play();
    } catch (e1) {
      var m = v.muted;
      try { v.muted = true; await v.play(); v.muted = m; }
      catch (e2) { return { ok: false, reason: 'PLAY_BLOCKED:' + String((e2 && e2.name) || e2) }; }
    }
    await sleep(60);
    return { ok: true, playing: !v.paused };
  }

  // 等“换了一条”。判据只看视频元素身份/源，不看 duration
  // （同一条视频加载完成后 duration 会从 NaN 变成真值，那不算切换）。
  async function waitChange(a) {
    var fromE = a.fromE || a.from || 'none';
    var ms = a.ms || 1500;
    var t0 = Date.now();
    // 整个等待窗口里挂上 busy：看门狗和任何自动播放都不要插手
    window.__MR_BUSY = true;
    try {
      while (Date.now() - t0 < ms) {
        var cur = esig();
        if (cur !== 'none' && cur !== fromE) {
          // 连续 3 次（约 300ms）都稳定才算真的换了，避开过渡帧
          var n = 0;
          var t1 = Date.now();
          while (n < 2 && Date.now() - t1 < 900) {
            await sleep(100);
            if (esig() === cur) n++; else { n = -1; break; }
          }
          if (n >= 2) {
            var nv = pick();
            return {
              ok: true, changed: true, sig: sig(), esig: cur, id: idOf(nv),
              rs: nv ? nv.readyState : -1, playing: nv ? !nv.paused : false
            };
          }
        }
        // 100ms 一次就够：50ms 一轮高频读布局会在切换动画期间拖帧
        await sleep(100);
      }
      return { ok: true, changed: false, sig: sig(), esig: esig(), id: idOf(pick()) };
    } finally {
      window.__MR_BUSY = false;
    }
  }

  function center() {
    var v = pick();
    if (!v) return { ok: false };
    var r = v.getBoundingClientRect();
    return {
      ok: true,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height)
    };
  }

  function describe(el) {
    if (!el) return 'none';
    var st = getComputedStyle(el);
    var cls = String(el.className || '').split(' ').filter(Boolean).slice(0, 3).join('.');
    return el.tagName.toLowerCase() + (cls ? '.' + cls : '') + ' ov=' + st.overflowY + ' h=' + el.clientHeight;
  }

  function probe() {
    var v = pick();
    var out = {
      ok: true,
      id: idOf(v),
      videos: videos().length,
      url: location.href.slice(0, 80),
      hidden: document.hidden,
      slides: document.querySelectorAll('.dySwiperSlide').length,
      vw: window.innerWidth,
      vh: window.innerHeight,
      rects: [],
      chain: []
    };
    videos().forEach(function (x) {
      var r = x.getBoundingClientRect();
      out.rects.push({
        t: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width),
        a: Math.round(areaOf(x)), paused: !!x.paused,
        rt: String(x.readyState), src: String(x.currentSrc || x.src || '').slice(-22)
      });
    });
    var n = v;
    var d = 0;
    while (n && d < 8) { out.chain.push(describe(n)); n = n.parentElement; d++; }
    return out;
  }

  async function run(a) {
    a = a || {};
    if (a.action === 'probe') return probe();
    if (a.action === 'id') return { ok: true, id: idOf(pick()), sig: sig() };
    if (a.action === 'state') {
      var v = pick();
      return { ok: true, playing: v ? !v.paused : false, hasVideo: !!v, id: idOf(v) };
    }
    if (a.action === 'want') {
      var mode = a.mode || 'play';
      setWant(mode, 25000);
      // 立刻补一脚 play：只看门狗的 400ms 轮询的话，新视频会白停最多 0.4 秒，
      // 那就是切过去之后“先是静的、过一会儿才出声”。
      if (mode === 'play') {
        var w = pick();
        if (w && w.paused && !w.ended) { try { w.play().catch(function () { }); } catch (e) { } }
      }
      return { ok: true };
    }
    if (a.action === 'reset') {
      // 归位：清掉所有被改过的位移，再让页面自己滚回第一条
      try {
        var all = document.querySelectorAll('*');
        for (var i = 0; i < all.length; i++) {
          var el = all[i];
          if (el && el.style && el.style.transform && el.style.transform.indexOf('translate3d(0px,') === 0) {
            el.style.transform = '';
          }
        }
      } catch (e) { }
      var host = document.querySelector('div[class*="uLD680jl"]') || document.scrollingElement;
      try { if (host) host.scrollTop = 0; } catch (e) { }
      try { window.scrollTo(0, 0); } catch (e) { }
      await sleep(200);
      return { ok: true, id: idOf(pick()), videos: videos().length, slides: document.querySelectorAll('.dySwiperSlide').length };
    }
    if (a.action === 'center') return center();
    if (a.action === 'waitChange') return await waitChange(a);
    if (a.action === 'sig') return { ok: true, sig: sig(), esig: esig(), id: idOf(pick()) };
    if (a.action === 'toggle') return await doToggle();
    return { ok: false, reason: 'UNKNOWN' };
  }

  window.__MR = { v: 21, run: run };
})();
