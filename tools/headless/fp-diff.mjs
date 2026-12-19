#!/usr/bin/env node
// headed / headless 可观测面差分探针（docs/turnstile-investigation.md §20 的加强版）。
//
// 在同一个本地页面上分别用 headed（Xvfb）和 headless 跑一遍，采：
//   1. 页面**静态可读**的一切：身份、窗口/屏幕几何、BarInfo、滚动条占位、UA-CH、
//      WebGL/Canvas、字体、权限、编解码能力、WebGPU、音频……
//   2. **行为层**：rAF 节律、定时器、IntersectionObserver v2、Wake Lock、事件耗时
//   3. **输入事件时间线**（排查文档 §20.3 列出的第 1 个下一步）：CDP 派发一段拟人轨迹 + 点击，记录页面
//      实际收到的每个 pointer/mouse 事件的时间戳、坐标、合并数
//   4. 一个**跨域 iframe** 里同样的东西 —— Turnstile 的挑战代码就跑在这种 iframe 里，
//      它看到的世界才是真正算数的那一份
//   5. HTTP 层：本地服务器收到的原始请求头（顺序保留），含 iframe 自己发的请求
//
// 用法（WSL，headed 需要 Xvfb：DISPLAY=:99）：
//   DISPLAY=:99 node tools/headless/fp-diff.mjs --mode headed  --out .tmp/headless/fp-headed.json
//   node tools/headless/fp-diff.mjs --mode headless --out .tmp/headless/fp-headless.json
//   node tools/headless/fp-diff.mjs --mode headless --tells --no-hide-scrollbars --out ...
//   node tools/headless/fp-diff.mjs --compare .tmp/headless/fp-headed.json .tmp/headless/fp-headless.json
//
// 单变量开关：--tells（blink-settings）/--ua-patch（只改页面会话的 UA：
// Network.setUserAgentOverride + setDeviceMetricsOverride，对照「不改启动参数」够不够）/
// --no-hide-scrollbars/--no-mute-audio/--extra=<flag>。
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Chrome, sleep } from './cdp.mjs';

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const opt = { mode: 'headless', out: '', label: '', dropArgs: [], extraArgs: [], tells: false, uaPatch: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--compare') opt.compare = [argv[++i], argv[++i]];
  else if (a === '--mode') opt.mode = argv[++i];
  else if (a === '--out') opt.out = argv[++i];
  else if (a === '--label') opt.label = argv[++i];
  else if (a === '--tells') opt.tells = true;
  else if (a === '--ua-patch') opt.uaPatch = true;
  else if (a === '--no-hide-scrollbars') opt.dropArgs.push('--hide-scrollbars');
  else if (a === '--no-mute-audio') opt.dropArgs.push('--mute-audio');
  else if (a.startsWith('--extra=')) opt.extraArgs.push(a.slice(8));
  else if (a === '--help' || a === '-h') {
    console.log('see the comment at the top of this file');
    process.exit(0);
  } else {
    console.error(`unknown argument: ${a}`);
    process.exit(2);
  }
}

// ---------------------------------------------------------------- 比较
function flatten(value, prefix, into) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, into);
  } else {
    into[prefix] = Array.isArray(value) ? value.join(' ') : String(value);
  }
  return into;
}

function compare(fileA, fileB) {
  const a = flatten(JSON.parse(readFileSync(fileA, 'utf8')), '', {});
  const b = flatten(JSON.parse(readFileSync(fileB, 'utf8')), '', {});
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  let same = 0;
  const rows = [];
  for (const key of keys) {
    if (a[key] === b[key]) {
      same++;
      continue;
    }
    rows.push([key, a[key] ?? '(缺)', b[key] ?? '(缺)']);
  }
  if (rows.length === 0) {
    console.log(`A = ${fileA}\nB = ${fileB}\n${keys.length} 项全部相同`);
    return;
  }
  const width = Math.min(160, Math.max(...rows.map((r) => Math.max(r[0].length, 10))));
  console.log(`A = ${fileA}\nB = ${fileB}\n相同 ${same} 项，不同 ${rows.length} 项\n`);
  for (const [key, va, vb] of rows) {
    console.log(`${key}\n${' '.repeat(width)}  A: ${va}\n${' '.repeat(width)}  B: ${vb}`);
  }
}

if (opt.compare) {
  compare(...opt.compare);
  process.exit(0);
}

// ---------------------------------------------------------------- 探针 JS
// 注意：整段放在 String.raw 模板里，里面不能出现反引号和 ${ 。
const PROBE_JS = String.raw`
(async () => {
  const out = {};
  const nav = navigator;
  const J = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const safe = async (name, fn) => {
    try { out[name] = J(await fn()); } catch (e) { out[name] = 'ERR:' + (e && e.message ? e.message : String(e)); }
  };

  // ---- 身份 ----
  out.ua = nav.userAgent;
  out.appVersion = nav.appVersion;
  out.platform = nav.platform;
  out.vendor = nav.vendor;
  out.productSub = nav.productSub;
  out.webdriver = String(nav.webdriver);
  out.languages = (nav.languages || []).join(',');
  out.hardwareConcurrency = nav.hardwareConcurrency;
  out.deviceMemory = String(nav.deviceMemory);
  out.maxTouchPoints = nav.maxTouchPoints;
  out.plugins = Array.from(nav.plugins || []).map((p) => p.name).join('|');
  out.mimeTypes = (nav.mimeTypes || []).length;
  out.pdfViewerEnabled = String(nav.pdfViewerEnabled);
  out.doNotTrack = String(nav.doNotTrack);

  // ---- 窗口 / 屏幕几何 ----
  out.inner = innerWidth + 'x' + innerHeight;
  out.outer = outerWidth + 'x' + outerHeight;
  out.outerMinusInner = (outerWidth - innerWidth) + 'x' + (outerHeight - innerHeight);
  out.screen = [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.availLeft, screen.availTop,
    screen.colorDepth, screen.pixelDepth, screen.orientation ? screen.orientation.type + '@' + screen.orientation.angle : 'none',
    screen.isExtended ? 1 : 0].join('|');
  out.dpr = String(devicePixelRatio);
  out.windowPos = 'screenXY=' + screenX + ',' + screenY + ' leftTop=' + screenLeft + ',' + screenTop;
  out.visualViewport = window.visualViewport ? [Math.round(visualViewport.width * 100) / 100,
    Math.round(visualViewport.height * 100) / 100, visualViewport.scale, visualViewport.offsetLeft, visualViewport.offsetTop,
    visualViewport.pageLeft, visualViewport.pageTop].join('|') : 'none';
  // 页面故意比视口高：滚动条占不占布局宽度从这里看
  out.scrollGutter = 'innerW=' + innerWidth + ' docClientW=' + document.documentElement.clientWidth
    + ' bodyClientW=' + (document.body ? document.body.clientWidth : -1)
    + ' innerH=' + innerHeight + ' docClientH=' + document.documentElement.clientHeight;
  out.barInfo = 'menu=' + menubar.visible + ' toolbar=' + toolbar.visible + ' location=' + locationbar.visible
    + ' personal=' + personalbar.visible + ' scrollbars=' + scrollbars.visible + ' status=' + statusbar.visible;
  out.scroll = 'X=' + scrollX + ' maxScrollY=' + (document.documentElement.scrollHeight - innerHeight);

  // ---- UA-CH ----
  out.uad = nav.userAgentData ? J({ brands: nav.userAgentData.brands, mobile: nav.userAgentData.mobile, platform: nav.userAgentData.platform }) : 'none';
  await safe('uadHigh', () => nav.userAgentData.getHighEntropyValues([
    'architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64', 'formFactors']).then(J));

  // ---- chrome 对象（去掉绝对时间，只留结构）----
  out.chromeKeys = window.chrome ? Object.keys(window.chrome).sort().join('|') : 'none';
  out.chromeRuntime = String(!!(window.chrome && window.chrome.runtime));
  out.chromeLoadTimes = (window.chrome && window.chrome.loadTimes) ? (Object.keys(window.chrome.loadTimes()).sort().join('|') + ' conn=' + window.chrome.loadTimes().connectionInfo) : 'none';
  out.chromeCsiKeys = (window.chrome && window.chrome.csi) ? Object.keys(window.chrome.csi()).sort().join('|') : 'none';
  out.errorStackShape = String(new Error().stack).split('\n').length + ':' + (String(new Error().stack).split('\n')[1] || '').trim().slice(0, 90);
  out.webdriverGetter = String(Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get).slice(0, 60);

  // ---- 媒体查询 ----
  const mq = (q) => { try { return matchMedia(q).matches ? 1 : 0; } catch (e) { return 'E'; } };
  out.matchMedia = [
    'hover', 'any-hover', 'pointer:fine', 'any-pointer:fine', 'pointer:coarse', 'any-pointer:coarse', 'pointer:none',
    'prefers-reduced-motion', 'prefers-reduced-transparency', 'prefers-contrast', 'forced-colors', 'inverted-colors',
    'prefers-color-scheme:dark', 'prefers-color-scheme:light', 'color-gamut:srgb', 'color-gamut:p3', 'color-gamut:rec2020',
    'dynamic-range:high', 'video-dynamic-range:high', 'display-mode:browser', 'display-mode:standalone', 'scripting:enabled',
    'update:fast', 'update:slow', 'grid:0', 'monochrome', 'print', 'screen', 'orientation:landscape', 'prefers-reduced-data',
  ].map((q) => q + '=' + mq('(' + q + ')')).join(' ');
  out.dprQueries = [1, 1.25, 1.5, 2].map((r) => r + ':' + mq('(resolution: ' + r + 'dppx)')).join(' ');

  // ---- 字体（量宽度判断装没装）----
  out.fonts = (() => {
    const span = document.createElement('span');
    span.style.cssText = 'position:absolute;left:-9999px;top:-9999px;font-size:72px;white-space:nowrap';
    span.textContent = 'mmmmmmmmmmlliW@#09漢字';
    document.body.appendChild(span);
    const generic = ['serif', 'sans-serif', 'monospace'];
    const base = {};
    for (const g of generic) { span.style.fontFamily = '__nosuch__,' + g; base[g] = span.offsetWidth; }
    const fams = ['Arial', 'Arial Black', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas', 'Constantia',
      'Corbel', 'Courier', 'Courier New', 'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'Droid Sans', 'Liberation Sans',
      'Liberation Serif', 'Liberation Mono', 'Noto Sans', 'Noto Color Emoji', 'Noto Sans CJK SC', 'Noto Sans SC',
      'Open Sans', 'Roboto', 'Segoe UI', 'Tahoma', 'Times', 'Times New Roman', 'Trebuchet MS', 'Ubuntu', 'Verdana',
      'Wingdings', 'WenQuanYi', 'Microsoft YaHei', 'SimSun', 'Symbola', 'FreeSans', 'FreeSerif', 'Adwaita Sans', 'Cantarell'];
    const present = [];
    const order = ['monospace', 'serif', 'sans-serif'];
    for (const f of fams) {
      let ok = false;
      for (const g of order) { span.style.fontFamily = '"' + f + '",__nosuch__,' + g; if (span.offsetWidth !== base[g]) { ok = true; break; } }
      if (ok) present.push(f);
    }
    span.remove();
    return present.length + ':' + present.join('|');
  })();
  out.fontCount = document.fonts ? document.fonts.size : -1;

  // ---- WebGL ----
  const glInfo = (kind) => {
    const c = document.createElement('canvas');
    const gl = c.getContext(kind);
    if (!gl) return 'none';
    const d = gl.getExtension('WEBGL_debug_renderer_info');
    const ext = gl.getSupportedExtensions();
    return [gl.getParameter(gl.VERSION), gl.getParameter(gl.SHADING_LANGUAGE_VERSION), gl.getParameter(gl.VENDOR), gl.getParameter(gl.RENDERER),
      d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : '', d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : '',
      gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_VIEWPORT_DIMS).join('x'), gl.getParameter(gl.SAMPLES),
      [gl.RED_BITS, gl.GREEN_BITS, gl.BLUE_BITS, gl.ALPHA_BITS, gl.DEPTH_BITS, gl.STENCIL_BITS].join(','),
      gl.getParameter(gl.ALIASED_LINE_WIDTH_RANGE).join('x'), gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE).join('x'),
      gl.getParameter(gl.MAX_VERTEX_UNIFORM_VECTORS), gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS),
      gl.getParameter(gl.MAX_VARYING_VECTORS), gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS),
      gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS),
      ext.length, ext.slice(0, 60).join(',')].join(' | ');
  };
  out.webgl1 = glInfo('webgl');
  out.webgl2 = glInfo('webgl2');
  // 着色器里做一串浮点运算再读回：软件光栅（SwiftShader）和真 GPU 的舍入结果可能不同
  out.webglPrecision = (() => {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return 'none';
    const vs = 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }';
    const fs = 'precision highp float; void main(){ float a = 0.0; for (int i = 1; i < 40; i++) { a += sin(float(i) * 0.7137) * log(float(i) + 0.31); } gl_FragColor = vec4(fract(a), fract(a * 13.7), fract(a * 0.017), 1.0); }';
    const mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); return sh; };
    const pr = gl.createProgram();
    gl.attachShader(pr, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(pr);
    gl.useProgram(pr);
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const px = new Uint8Array(4);
    gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let h = 0;
    for (let i = 0; i < 4; i++) h = (h * 31 + px[i]) | 0;
    return px.join(',') + ' hash=' + h;
  })();
  out.webglMs = (() => {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const gl = c.getContext('webgl');
    if (!gl) return -1;
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) { gl.clearColor(i / 255, 0.5, 0.5, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return Math.round(performance.now() - t0);
  })();

  // ---- Canvas 2D ----
  const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return s.length + ':' + h; };
  out.canvas2dText = (() => {
    const c = document.createElement('canvas'); c.width = 220; c.height = 50;
    const x = c.getContext('2d');
    x.textBaseline = 'top'; x.font = '14px Arial'; x.fillStyle = '#f60'; x.fillRect(0, 0, 100, 20);
    x.fillStyle = '#069'; x.fillText('cf solver 测试 Cwm fjord', 2, 2);
    return hash(c.toDataURL());
  })();
  out.canvas2dAdvanced = (() => {
    const c = document.createElement('canvas'); c.width = 160; c.height = 80;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 160, 80);
    g.addColorStop(0, 'rgba(255,60,0,0.73)'); g.addColorStop(0.5, 'rgba(10,200,190,0.41)'); g.addColorStop(1, 'rgba(40,20,160,0.88)');
    x.fillStyle = g; x.fillRect(0, 0, 160, 80);
    x.shadowColor = 'rgba(0,0,0,0.6)'; x.shadowBlur = 8; x.shadowOffsetX = 3; x.shadowOffsetY = 3;
    x.font = 'italic 18px Liberation Serif'; x.fillStyle = '#fff'; x.fillText('Abc 汉字', 12, 40);
    x.globalCompositeOperation = 'multiply'; x.fillStyle = 'rgb(120,200,30)';
    x.beginPath(); x.arc(110, 30, 22, 0, Math.PI * 2); x.fill();
    x.globalCompositeOperation = 'source-over'; x.strokeStyle = 'rgba(0,0,0,0.5)'; x.lineWidth = 1.3;
    x.beginPath(); x.moveTo(2, 70); x.bezierCurveTo(40, 10, 110, 80, 156, 6); x.stroke();
    const px = x.getImageData(0, 0, 160, 80).data;
    let h = 0;
    for (let i = 0; i < px.length; i += 97) h = (h * 31 + px[i]) | 0;
    return 'pixels=' + h + ' url=' + hash(c.toDataURL());
  })();
  out.canvas2dMs = (() => {
    const c = document.createElement('canvas'); c.width = 800; c.height = 800;
    const x = c.getContext('2d');
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) { x.fillStyle = 'rgb(' + i + ',80,120)'; x.fillRect((i * 13) % 700, (i * 29) % 700, 200, 120); }
    const px = x.getImageData(0, 0, 800, 800).data[4000];
    return Math.round(performance.now() - t0) + '/' + px;
  })();
  out.offscreenCanvas = (() => {
    try { const c = new OffscreenCanvas(32, 32); const x = c.getContext('2d'); x.fillStyle = 'red'; x.fillRect(0, 0, 32, 32); return 'ok'; } catch (e) { return 'ERR:' + e.message; }
  })();

  // ---- 权限 / 能力 ----
  out.permissions = await (async () => {
    const names = ['geolocation', 'notifications', 'push', 'midi', 'camera', 'microphone', 'background-sync', 'bluetooth',
      'persistent-storage', 'accelerometer', 'gyroscope', 'magnetometer', 'screen-wake-lock', 'nfc', 'top-level-storage-access',
      'clipboard-read', 'clipboard-write', 'payment-handler', 'idle-detection', 'storage-access', 'window-management'];
    const parts = [];
    for (const n of names) {
      try { const s = await nav.permissions.query({ name: n }); parts.push(n + '=' + s.state + (s.onChange ? '' : '')); }
      catch (e) { parts.push(n + '=ERR:' + e.name); }
    }
    return parts.join(' ');
  })();
  out.mediaCapabilities = await (async () => {
    if (!nav.mediaCapabilities) return 'none';
    const types = [
      ['video/mp4; codecs="avc1.42E01E"', 'video'], ['video/mp4; codecs="vp9"', 'video'], ['video/webm; codecs="av01.0.05M.08"', 'video'],
      ['video/webm; codecs="vp8"', 'video'], ['video/mp4; codecs="hev1.1.6.L93.90"', 'video'], ['audio/mp4; codecs="mp4a.40.2"', 'audio'],
      ['audio/webm; codecs="opus"', 'audio'],
    ];
    const parts = [];
    for (const [ct, kind] of types) {
      try {
        const cfg = { type: 'file' };
        cfg[kind] = kind === 'video'
          ? { contentType: ct, width: 1280, height: 720, bitrate: 2000000, framerate: 30 }
          : { contentType: ct, channels: 2, bitrate: 128000, sampleRate: 48000 };
        const r = await nav.mediaCapabilities.decodingInfo(cfg);
        parts.push(ct.split(';')[0].split('/')[1] + ':' + ct.split('"')[1].split('.')[0] + '=' + (r.supported ? 1 : 0) + (r.smooth ? 1 : 0) + (r.powerEfficient ? 1 : 0));
      } catch (e) { parts.push('ERR:' + e.name); }
    }
    return parts.join(' ');
  })();
  out.canPlay = [['mp4avc', 'video/mp4; codecs="avc1.42E01E"'], ['vp9', 'video/webm; codecs="vp9"'], ['mpeg', 'audio/mpeg'], ['wav', 'audio/wav; codecs="1"'],
    ['ogg', 'video/ogg'], ['aac', 'audio/mp4; codecs="mp4a.40.2"']].map(([label, t]) => {
    const v = document.createElement(t.startsWith('audio') ? 'audio' : 'video');
    return label + '=' + (v.canPlayType(t) || 'no');
  }).join(' ');
  out.webgpu = await (async () => {
    if (!nav.gpu) return 'none';
    const a = await nav.gpu.requestAdapter();
    if (!a) return 'no-adapter';
    const info = a.info || (a.requestAdapterInfo ? await a.requestAdapterInfo() : {});
    return J({ vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description,
      subgroups: info.subgroupMinSize, maxTex: a.maxTextureDimension2D });
  })();
  out.audioOffline = await (async () => {
    const C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!C) return 'none';
    const ctx = new C(1, 5000, 44100);
    const osc = ctx.createOscillator();
    osc.type = 'triangle'; osc.frequency.value = 10000;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -50; comp.knee.value = 40; comp.ratio.value = 12; comp.attack.value = 0; comp.release.value = 0.25;
    osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
    const d = (await ctx.startRendering()).getChannelData(0);
    let sum = 0;
    for (let i = 4500; i < 5000; i++) sum += Math.abs(d[i]);
    return sum.toFixed(6);
  })();
  out.audioRealtime = await (async () => {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return 'none';
    const ctx = new C();
    await new Promise((r) => setTimeout(r, 300));
    const info = 'sampleRate=' + ctx.sampleRate + ' state=' + ctx.state + ' baseLatency=' + ctx.baseLatency
      + ' outputLatency=' + ctx.outputLatency + ' maxCh=' + ctx.destination.maxChannelCount + ' chMode=' + ctx.destination.channelCountMode
      + ' sinkId=' + ctx.destination.sinkId;
    try { await ctx.close(); } catch (e) {}
    return info;
  })();
  out.sinkCount = nav.mediaSession ? 'mediaSession' : 'none';
  out.mediaDevices = await (async () => {
    try { if (!nav.mediaDevices) return 'none'; const l = await nav.mediaDevices.enumerateDevices(); return l.length + ':' + l.map((d) => d.kind).join(','); }
    catch (e) { return 'ERR:' + e.name; }
  })();
  out.voices = window.speechSynthesis ? window.speechSynthesis.getVoices().length + ':' + (window.speechSynthesis.getVoices()[0] || {}).name : 'none';
  out.storage = await (async () => {
    try { if (!nav.storage || !nav.storage.estimate) return 'none'; const e = await nav.storage.estimate(); return 'quota=' + Math.round(e.quota / 1048576) + 'MB usage=' + e.usage; }
    catch (e) { return 'ERR:' + e.name; }
  })();
  out.wakeLock = await new Promise((resolve) => {
    if (!nav.wakeLock) return resolve('none');
    let done = false;
    nav.wakeLock.request('screen').then((s) => { if (done) return; done = true; try { s.release(); } catch (e) {} resolve('granted'); },
      (e) => { if (done) return; done = true; resolve('rejected:' + e.name); });
    setTimeout(() => { if (!done) { done = true; resolve('pending'); } }, 1500);
  });
  out.connection = nav.connection ? ['type=' + nav.connection.type, 'effectiveType=' + nav.connection.effectiveType, 'rtt=' + nav.connection.rtt,
    'downlink=' + nav.connection.downlink, 'saveData=' + nav.connection.saveData].join(' ') : 'none';
  out.battery = typeof nav.getBattery;
  out.apiPresence = ['bluetooth', 'usb', 'serial', 'hid', 'keyboard', 'presentation', 'credentials', 'ink', 'storageBuckets', 'windowControlsOverlay',
    'mediaSession', 'gpu', 'storage', 'locks', 'gpuAdapter', 'hidCollection', 'audioSession', 'deviceMemory', 'scheduling', 'virtualKeyboard',
    'managed', 'storageBuckets', 'xr', 'contacts', 'keyboard'].filter((k) => k in nav).join('|');
  out.featurePolicyCount = document.featurePolicy ? document.featurePolicy.features().length : -1;

  // ---- 文档状态 ----
  out.doc = 'hasFocus=' + document.hasFocus() + ' vis=' + document.visibilityState + ' hidden=' + document.hidden
    + ' secure=' + window.isSecureContext + ' coi=' + window.crossOriginIsolated + ' fullscreenEnabled=' + document.fullscreenEnabled
    + ' pipEnabled=' + document.pictureInPictureEnabled + ' historyLen=' + history.length + ' top=' + (window.top === window)
    + ' frameElementNull=' + (window.frameElement === null) + ' activeEl=' + (document.activeElement ? document.activeElement.tagName : 'none');
  out.userActivation = nav.userActivation ? 'active=' + nav.userActivation.isActive + ' ever=' + nav.userActivation.hasBeenActive : 'none';

  // ---- 行为 / 时序 ----
  out.raf = await new Promise((resolve) => {
    const deltas = [];
    let last = performance.now();
    let lagSum = 0;
    const t0 = last;
    const tick = (ts) => {
      const now = performance.now();
      deltas.push(+(now - last).toFixed(2));
      lagSum += now - ts;
      last = now;
      if (now - t0 < 1500 || deltas.length < 30) requestAnimationFrame(tick);
      else {
        const d = deltas.slice(1).sort((a, b) => a - b);
        const mean = d.reduce((s, v) => s + v, 0) / d.length;
        const sd = Math.sqrt(d.reduce((s, v) => s + (v - mean) * (v - mean), 0) / d.length);
        const distinct = new Set(d.map((v) => Math.round(v))).size;
        resolve('n=' + d.length + ' mean=' + mean.toFixed(2) + ' sd=' + sd.toFixed(2) + ' min=' + d[0] + ' p50=' + d[Math.floor(d.length / 2)]
          + ' max=' + d[d.length - 1] + ' distinctRoundMs=' + distinct + ' lag=' + (lagSum / deltas.length).toFixed(2));
      }
    };
    requestAnimationFrame(tick);
    setTimeout(() => resolve('stalled n=' + deltas.length), 4000);
  });
  out.timer0 = await (async () => {
    const ds = [];
    for (let i = 0; i < 10; i++) { const a = performance.now(); await new Promise((r) => setTimeout(r, 0)); ds.push(+(performance.now() - a).toFixed(1)); }
    return ds.join(',');
  })();
  out.perfResolution = (() => {
    let min = 1e9;
    let last = performance.now();
    for (let i = 0; i < 4000; i++) { const n = performance.now(); const d = n - last; if (d > 0 && d < min) min = d; last = n; }
    return 'minPositiveMs=' + min;
  })();
  out.idle = await new Promise((resolve) => {
    if (!window.requestIdleCallback) return resolve('none');
    let n = 0;
    const trs = [];
    const step = (dl) => { n++; trs.push(Math.round(dl.timeRemaining()) + (dl.didTimeout ? 'T' : '')); if (n < 8) requestIdleCallback(step); else resolve('n=' + n + ' tr=' + trs.join(',')); };
    requestIdleCallback(step);
    setTimeout(() => resolve('partial n=' + n + ' tr=' + trs.join(',')), 1500);
  });
  out.io = await new Promise((resolve) => {
    try {
      const el = document.getElementById('target') || document.body;
      let done = false;
      const io = new IntersectionObserver((entries) => {
        if (done) return;
        done = true; io.disconnect();
        const e = entries[entries.length - 1];
        resolve('isIntersecting=' + e.isIntersecting + ' ratio=' + (Math.round(e.intersectionRatio * 100) / 100) + ' isVisible=' + e.isVisible + ' tracking=' + e.isTrackingVisibility);
      }, { trackVisibility: true, delay: 100 });
      io.observe(el);
      setTimeout(() => { if (!done) { done = true; resolve('no-callback'); } }, 1500);
    } catch (e) { resolve('ERR:' + e.message); }
  });
  out.paintEntries = performance.getEntriesByType('paint').map((e) => e.name + '@' + Math.round(e.startTime)).join(',');
  out.navigationTiming = (() => {
    const n = performance.getEntriesByType('navigation')[0];
    return n ? ['type=' + n.type, 'proto=' + n.nextHopProtocol, 'transferSize=' + n.transferSize, 'redirect=' + n.redirectCount].join(' ') : 'none';
  })();
  out.jsHeap = performance.memory ? 'limit=' + performance.memory.jsHeapSizeLimit : 'none';

  return JSON.stringify(out);
})()
`;

// 输入事件记录器：顶层和 iframe 都装。只记事实，不下结论。
const INSTALL_JS = String.raw`
(() => {
  if (window.__evInstalled) return;
  window.__evInstalled = true;
  window.__ev = [];
  const TYPES = ['pointerrawupdate', 'pointermove', 'pointerover', 'pointerenter', 'pointerdown', 'pointerup', 'pointercancel', 'pointerout',
    'pointerleave', 'gotpointercapture', 'lostpointercapture', 'mousemove', 'mouseover', 'mouseenter', 'mousedown', 'mouseup', 'click',
    'contextmenu', 'focus', 'blur', 'focusin', 'focusout', 'wheel', 'keydown', 'keyup', 'scroll'];
  const rec = (e) => {
    let co = -1, pr = -1;
    try { co = e.getCoalescedEvents ? e.getCoalescedEvents().length : -1; } catch (_) {}
    try { pr = e.getPredictedEvents ? e.getPredictedEvents().length : -1; } catch (_) {}
    window.__ev.push({
      t: e.type, ts: +e.timeStamp.toFixed(2), now: +performance.now().toFixed(2),
      x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY, px: e.pageX, py: e.pageY,
      mx: e.movementX, my: e.movementY, ox: e.offsetX, oy: e.offsetY,
      buttons: e.buttons, button: e.button, detail: e.detail, which: e.which,
      pt: e.pointerType, ip: e.isPrimary, press: e.pressure, w: e.width, h: e.height,
      tilt: e.tiltX + '_' + e.tiltY, twist: e.twist, trusted: e.isTrusted,
      co, pr, ft: e.sourceCapabilities ? e.sourceCapabilities.firesTouchEvents : null,
      tgt: e.target && e.target.tagName, phase: e.eventPhase, cancel: e.cancelBubble,
    });
  };
  for (const t of TYPES) window.addEventListener(t, rec, { capture: true, passive: true });
})()
`;

const DUMP_JS = 'JSON.stringify(window.__ev.splice(0).map((e) => Object.values(e).map((v) => v === undefined ? "u" : v).join(",")))';

// 点击之后才有的状态（需要 user activation）
const PROBE_AFTER_INPUT_JS = String.raw`
(async () => {
  const out = {};
  const nav = navigator;
  const safe = async (name, fn) => {
    try { const v = await fn(); out[name] = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { out[name] = 'ERR:' + (e && e.name); }
  };
  out.doc = 'hasFocus=' + document.hasFocus() + ' vis=' + document.visibilityState + ' activeEl=' + (document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id : 'none');
  out.userActivation = nav.userActivation ? 'active=' + nav.userActivation.isActive + ' ever=' + nav.userActivation.hasBeenActive : 'none';
  out.hoverApplied = (() => { const el = document.getElementById('target'); return el ? el.matches(':hover') + ':' + getComputedStyle(el).cursor : 'no-el'; })();
  await safe('keyboardLayout', () => nav.keyboard.getLayoutMap().then((m) => ['KeyA', 'KeyZ', 'Digit1', 'Space', 'Semicolon'].map((c) => c + '=' + m.get(c)).join('|')));
  await safe('eventTiming', () => new Promise((resolve) => {
    try {
      const entries = [];
      const po = new PerformanceObserver((l) => entries.push(...l.getEntries()));
      po.observe({ type: 'event', buffered: true, durationThreshold: 16 });
      setTimeout(() => { po.disconnect(); resolve(entries.slice(0, 10).map((e) => e.name + ':' + Math.round(e.duration) + '/' + Math.round(e.processingStart - e.startTime)
        + '/' + Math.round(e.processingEnd - e.processingStart) + (e.interactionId ? '/id' + e.interactionId : '')).join(' ') || 'none'); }, 400);
    } catch (e) { resolve('ERR:' + e.name); }
  }));
  await safe('loaf', () => new Promise((resolve) => {
    try {
      const entries = [];
      const po = new PerformanceObserver((l) => entries.push(...l.getEntries()));
      po.observe({ type: 'long-animation-frame', buffered: true });
      setTimeout(() => { po.disconnect(); resolve(entries.length + ':' + entries.slice(0, 4).map((e) => Math.round(e.duration)).join(',')); }, 400);
    } catch (e) { resolve('ERR:' + e.name); }
  }));
  await safe('layoutShift', () => new Promise((resolve) => {
    try {
      const entries = [];
      const po = new PerformanceObserver((l) => entries.push(...l.getEntries()));
      po.observe({ type: 'layout-shift', buffered: true });
      setTimeout(() => { po.disconnect(); resolve('n=' + entries.length + ' value=' + entries.reduce((s, e) => s + e.value, 0).toFixed(4)); }, 400);
    } catch (e) { resolve('ERR:' + e.name); }
  }));
  return JSON.stringify(out);
})()
`;

// 读出页面自己的 UA-CH 高熵值，作为 setUserAgentOverride 的 userAgentMetadata（--ua-patch 用）
const UA_METADATA_JS = String.raw`
(async () => {
  const u = navigator.userAgentData;
  if (!u) return 'null';
  const hi = await u.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64']);
  return JSON.stringify({
    brands: u.brands, fullVersionList: hi.fullVersionList || u.brands, mobile: u.mobile, platform: u.platform,
    platformVersion: hi.platformVersion || '', architecture: hi.architecture || '', model: hi.model || '',
    bitness: hi.bitness || '', wow64: !!hi.wow64,
  });
})()
`;

// ---------------------------------------------------------------- 本地站点
// 顶层在 127.0.0.1，iframe 在 localhost —— 跨域。页面比视口高，让滚动条真的出现。
function startServer() {
  const hits = [];
  const page = () => `<!doctype html><html><head><meta charset="utf-8"><title>fp</title><style>
html,body{margin:0;padding:0;background:#eee;font-family:sans-serif}
#tall{height:3200px;width:100%}
#target{position:fixed;left:300px;top:300px;width:200px;height:100px;background:#4a9;cursor:pointer}
#frame{position:fixed;left:640px;top:200px;width:300px;height:200px;border:0;background:#fff}
</style></head><body>
<div id="target" tabindex="0">target</div>
<iframe id="frame" src="http://localhost:PORT/frame.html"></iframe>
<div id="tall">tall</div>
</body></html>`;
  const frame = () => `<!doctype html><html><head><meta charset="utf-8"><title>frame</title><style>
html,body{margin:0;background:#fff;font:14px sans-serif}#inner{width:100%;height:190px}
</style></head><body><div id="inner" tabindex="0">frame</div></body></html>`;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const port = server.address().port;
      const path = req.url.split('?')[0];
      hits.push({ path, method: req.method, body: Buffer.concat(chunks).toString(), raw: req.rawHeaders });
      if (path === '/echo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      } else if (path === '/frame.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(frame());
      } else if (path === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page().replace('PORT', String(port)));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;
      resolve({
        server,
        hits,
        topUrl: `${base}/`,
        frameUrl: `http://localhost:${port}/frame.html`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// 把 rawHeaders 压成 "name:value" 串；cookie 之类每次都不同的只留长度
const headerLine = (raw) => {
  const parts = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const value = name.toLowerCase() === 'cookie' ? `(${raw[i + 1].length} bytes)` : raw[i + 1];
    parts.push(`${name}:${value}`);
  }
  return parts.join('\n  ');
};

// 事件时间线摘要：每种类型的条数 + pointermove 的逐条细节（时间戳 / 派发延迟 / 坐标 / 合并数）
function summarizeEvents(list) {
  if (!Array.isArray(list)) return String(list);
  const counts = {};
  for (const e of list) counts[e.t] = (counts[e.t] || 0) + 1;
  const moves = list.filter((e) => e.t === 'pointermove' || e.t === 'pointerrawupdate' || e.t === 'mousemove');
  const lines = moves.slice(0, 70).map((e) => `${e.t.slice(0, 7)} ts=${e.ts} lag=${(e.now - e.ts).toFixed(1)} xy=${e.x},${e.y} sxy=${e.sx},${e.sy} mv=${e.mx},${e.my} co=${e.co} pr=${e.pr} pt=${e.pt} press=${e.press} wh=${e.w}x${e.h} tilt=${e.tilt}`);
  const others = list.filter((e) => e.t !== 'pointermove' && e.t !== 'pointerrawupdate' && e.t !== 'mousemove').map((e) => `${e.t} ts=${e.ts} xy=${e.x},${e.y} sxy=${e.sx},${e.sy} btn=${e.button}/${e.buttons} detail=${e.detail} co=${e.co} tgt=${e.tgt} trusted=${e.trusted}`);
  return { counts: Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' '), moves: lines.join('\n'), others: others.join('\n') };
}

// ---------------------------------------------------------------- 主流程
async function run() {
  const site = await startServer();
  const chrome = await Chrome.launch({
    headless: opt.mode === 'headless',
    tells: opt.tells,
    dropArgs: opt.dropArgs,
    extraArgs: opt.extraArgs,
  });
  const report = { label: opt.label || opt.mode, mode: opt.mode, tells: opt.tells, uaPatch: opt.uaPatch, dropped: opt.dropArgs, extra: opt.extraArgs };
  try {
    const version = await chrome.send('Browser.getVersion');
    report.browser = `product=${version.product} ua=${version.userAgent} js=${version.jsVersion}`;
    const page = await chrome.newPage();

    const contexts = [];
    const oopifSessions = new Map(); // targetId -> sessionId
    chrome.on('Runtime.executionContextCreated', (p, sessionId) => contexts.push({ sessionId, ...p.context }));
    chrome.on('Target.attachedToTarget', async (p) => {
      if (p.targetInfo.type !== 'iframe') return;
      oopifSessions.set(p.targetInfo.targetId, p.sessionId);
      try { await chrome.send('Runtime.enable', {}, p.sessionId); } catch { /* 目标可能已经没了 */ }
    });
    await chrome.solverSetup(page.sessionId);
    await chrome.send('Runtime.enable', {}, page.sessionId);
    await chrome.send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, page.sessionId);

    const loaded = chrome.waitEvent('Page.loadEventFired', (_p, sid) => sid === page.sessionId);
    await chrome.send('Page.navigate', { url: site.topUrl }, page.sessionId);
    await loaded;
    await sleep(600);

    // 定位顶层与 iframe 的主世界上下文。since 之后创建的才算（reload 前的旧上下文已失效）
    let since = 0;
    const locate = async () => {
      const tree = (await chrome.send('Page.getFrameTree', {}, page.sessionId)).frameTree;
      const mainId = tree.frame.id;
      const child = tree.childFrames || [];
      const childId = child.length ? child[0].frame.id : null;
      const fresh = contexts.slice(since);
      // 同一个 frame 会有多个上下文（最初的 about:blank、之后的真实文档）：取最新的那个
      const pick = (frameId) => fresh.filter((c) => c.auxData && c.auxData.isDefault && c.auxData.type === 'default' && c.auxData.frameId === frameId).at(-1);
      const top = pick(mainId);
      const frame = pick(childId);
      if (top && frame) return { top, frame, oopif: false };
      // iframe 在另一个进程（OOPIF）：它的上下文在自己的子会话里
      for (const sid of oopifSessions.values()) {
        const c = fresh.filter((x) => x.sessionId === sid && x.auxData && x.auxData.isDefault).at(-1);
        if (top && c) return { top, frame: c, oopif: true };
      }
      return null;
    };
    let ctx = await locate();
    for (let i = 0; i < 20 && !ctx; i++) { await sleep(200); ctx = await locate(); }
    if (!ctx) {
      const tree = (await chrome.send('Page.getFrameTree', {}, page.sessionId)).frameTree;
      const detail = contexts.map((c) => `ctx id=${c.id} origin=${c.origin} name=${c.name} aux=${JSON.stringify(c.auxData)} sid=${c.sessionId}`).join('\n  ');
      throw new Error(`没找到 iframe 的执行上下文（main=${tree.frame.id} child=${(tree.childFrames || []).map((f) => f.frame.id + '@' + f.frame.url).join(',')} oopif=${oopifSessions.size}）\n  ${detail}`);
    }
    report.iframeIsOopif = ctx.oopif;
    const targets = [['top', ctx.top], ['frame', ctx.frame]];
    report.frameTree = (await chrome.send('Page.getFrameTree', {}, page.sessionId)).frameTree.childFrames?.map((f) => f.frame.url).join(' ');

    // --ua-patch：页面会话级的 UA 覆盖。它到不了跨域 OOPIF 里的 iframe，
    // 所以单靠它不够；solver 的正式修法是启动参数 --user-agent（docs/turnstile-investigation.md §22.3）
    if (opt.uaPatch) {
      const ua = await chrome.evaluate(ctx.top.sessionId, 'navigator.userAgent', ctx.top.id);
      const meta = await chrome.evaluate(ctx.top.sessionId, UA_METADATA_JS, ctx.top.id);
      if (/HeadlessChrome/.test(ua)) {
        const fixed = ua.replace('HeadlessChrome', 'Chrome');
        await chrome.send('Network.setUserAgentOverride', { userAgent: fixed, userAgentMetadata: JSON.parse(meta) }, page.sessionId);
        report.uaPatchedTo = fixed;
      }
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 1366, screenHeight: 900, positionX: 20, positionY: 20 }, page.sessionId);
      since = contexts.length;
      const reloaded = chrome.waitEvent('Page.loadEventFired', (_p, sid) => sid === page.sessionId);
      await chrome.send('Page.reload', {}, page.sessionId);
      await reloaded;
      await sleep(600);
      ctx = null;
      for (let i = 0; i < 25 && !ctx; i++) { await sleep(200); ctx = await locate(); }
      if (!ctx) throw new Error('reload 之后没找回执行上下文');
      targets[0][1] = ctx.top;
      targets[1][1] = ctx.frame;
    }

    // 1) 静态 + 行为探针（顶层、iframe 各一份）
    report.probe = {};
    for (const [name, c] of targets) {
      report.probe[name] = JSON.parse(await chrome.evaluate(c.sessionId, PROBE_JS, c.id));
    }

    // 2) 输入事件时间线
    for (const [, c] of targets) await chrome.evaluate(c.sessionId, INSTALL_JS, c.id);
    await sleep(250);
    const mouse = (params) => chrome.send('Input.dispatchMouseEvent', params, page.sessionId);
    const path = async (x0, y0, x1, y1, steps, stepMs) => {
      for (let i = 1; i <= steps; i++) {
        const r = i / steps;
        await mouse({ type: 'mouseMoved', modifiers: 0, buttons: 0, button: 'none', x: x0 + (x1 - x0) * r, y: y0 + (y1 - y0) * r });
        await sleep(stepMs);
      }
    };
    const click = async (x, y, holdMs) => {
      await mouse({ type: 'mousePressed', modifiers: 0, clickCount: 1, buttons: 1, button: 'left', x, y });
      await sleep(holdMs);
      await mouse({ type: 'mouseReleased', modifiers: 0, clickCount: 1, buttons: 0, button: 'left', x, y });
    };
    // A：20 步轨迹 → 悬停 → 点顶层按钮
    await path(150, 620, 400, 350, 20, 16);
    await sleep(150);
    await click(400, 350, 80);
    // B：20 步轨迹 → 点进 iframe
    await sleep(300);
    await path(400, 350, 790, 300, 20, 16);
    await sleep(120);
    await click(790, 300, 70);
    // C：solver 桩模式的「单步跳变」点法（browser.rs::click）
    await sleep(300);
    await mouse({ type: 'mouseMoved', modifiers: 0, buttons: 0, button: 'none', x: 350, y: 360 });
    await click(350, 360, 60);
    await sleep(500);
    report.events = {};
    report.afterInput = {};
    for (const [name, c] of targets) {
      const list = JSON.parse(await chrome.evaluate(c.sessionId, DUMP_JS, c.id));
      const parsed = list.map((line) => {
        const [t, ts, now, x, y, sx, sy, px, py, mx, my, ox, oy, buttons, button, detail, which, pt, ip, press, w, h, tilt, twist, trusted, co, pr, ft, tgt, phase, cancel] = line.split(',');
        return { t, ts: +ts, now: +now, x: +x, y: +y, sx: +sx, sy: +sy, px: +px, py: +py, mx: +mx, my: +my, ox: +ox, oy: +oy, buttons: +buttons, button: +button, detail: +detail, which: +which, pt, ip, press: +press, w, h, tilt, twist, trusted, co: +co, pr: +pr, ft, tgt, phase, cancel };
      });
      report.events[name] = summarizeEvents(parsed);
      report.afterInput[name] = JSON.parse(await chrome.evaluate(c.sessionId, PROBE_AFTER_INPUT_JS, c.id));
    }

    // 3) HTTP 层：顶层和 iframe 各发一个 POST；文档请求本身也留在 hits 里
    //    （不提前清空），所以这里能看到 (re)load 之后文档请求带的是什么 UA
    await chrome.evaluate(ctx.top.sessionId, `fetch('http://127.0.0.1:${site.topUrl.split(':')[2].split('/')[0]}/echo', {method:'POST', body:'{"from":"top"}'})`, ctx.top.id);
    await chrome.evaluate(ctx.frame.sessionId, `fetch('${site.frameUrl.replace('frame.html', 'echo')}', {method:'POST', body:'{"from":"frame"}'})`, ctx.frame.id);
    await sleep(400);
    report.http = {};
    for (const hit of site.hits) {
      const who = hit.body.includes('frame') ? 'frameFetch' : hit.path === '/frame.html' ? 'frameDoc' : hit.path === '/echo' ? 'topFetch' : 'topDoc';
      report.http[who] = `${hit.method} ${hit.path}\n  ${headerLine(hit.raw)}`;
    }
  } finally {
    await chrome.close();
    await site.close();
  }
  return report;
}

run()
  .then((report) => {
    if (opt.out) {
      mkdirSync(dirname(opt.out), { recursive: true });
      writeFileSync(opt.out, JSON.stringify(report, null, 2));
      console.log(`已写入 ${opt.out}（iframe OOPIF=${report.iframeIsOopif}，浏览器 ${report.browser}）`);
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
  })
  .catch((error) => {
    console.error('探针失败：', error.message);
    process.exit(1);
  });
