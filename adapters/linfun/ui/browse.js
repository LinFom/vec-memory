// 记忆库浏览页 —— 把 vec-memory 服务**自带的**管理页套进插件面板。
//
// 思路照搬洛版 `plugins/memory-vec/memory-page.js`（nav.page 页签）：不重写 UI，
// 只开一个 iframe 指向服务的 `manage.html`。理由在那边也成立 ——
//   · 页面本体（manage.html + manage.js + manage.css）已经在 vec-memory 仓 `web/` 下，
//     它 fetch 的 `/api/vec/*` 与页面**同源**（都由数据面服务提供）⇒ 天然无 CORS；
//   · 两端各自演进：vec-memory 改页面不需要动这个文件，反之亦然。
//
// 与洛版的三处差异（新库面板契约决定的，改回去会静默失效）：
//   ① **不能 fetch 服务做探活**。面板 CSP 是 `connect-src 'self'`，跨端口就是跨源；
//      新库只放开了 `frame-src`（iframe 导航），没放开 fetch（读内容）。所以
//      "服务在不在"只能看插件自己写进 `api.storage` 的快照（`status.reachable`）。
//   ② **iframe 高度靠 flex 撑满**，不是 `calc(100vh - 88px)`：新库面板弹层是
//      min(1180px,96vw) × min(860px,88vh)，外层给了确定高度，用 100vh 会溢出。
//   ③ **协议 v1 能不能嵌，看 `managementOrigins`**。standalone 服务（8091）的
//      `frame-ancestors` 就是照插件设置 `managementOrigins` 生成的那份名单：
//      名单里有本控制台地址 ⇒ 能嵌；没有 ⇒ 硬嵌只会得到一片空白且**浏览器不报错**
//      （frame-ancestors 拦截是静默的，页面侧读不到任何信号）。所以这一条不能写死，
//      必须按设置判断 —— 2026-11-16 之前这里是「v1 一律不嵌」，服务端早已放行
//      `127.0.0.1:3300` 却永远看不到页面，就是这条写死的规则造成的。
//
// 已知限制（如实写在页面上，不假装健康）：
//   服务没起来时 iframe 是浏览器的连接错误页，面板无法分辨（跨源读不到 DOM，
//   而 `load` 事件在错误页同样会触发）。状态条的真实作用是**显示上一次探测结果**，
//   不是实时探活。

const $ = (sel) => document.querySelector(sel);

/** 面板 URL 形如 `/plugin-panel/<id>/ui/browse.html`，第二段就是插件 id。 */
const PLUGIN_ID = (() => {
  const seg = location.pathname.split('/').filter(Boolean);
  return seg[0] === 'plugin-panel' ? decodeURIComponent(seg[1] || '') : '';
})();

const FALLBACK_BASE = 'http://127.0.0.1:8088';

/** 只接受 http(s) + 无内嵌凭据的地址；其余一律不出链接（避免把 token 拼进 URL）。 */
function safeOrigin(raw) {
  try {
    const url = new URL(String(raw || ''));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return url.origin;
  } catch { return ''; }
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtAgo(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 1e12) return '';
  const diff = Date.now() - n;
  if (diff < 0) return '';
  const s = Math.round(diff / 1000);
  if (s < 60) return `${s} 秒前`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  return `${Math.round(m / 60)} 小时前`;
}

function setStat(html, kind) {
  const dot = $('#dot');
  dot.className = `dot${kind ? ' ' + kind : ''}`;
  $('#stat').innerHTML = html;
}

/**
 * 服务的 `frame-ancestors` 名单里有没有本控制台地址。
 *
 * 名单来源是插件设置 `managementOrigins`（服务拿它生成响应头），所以这里问接口
 * 拿到的就是**服务端真正在用的那份**，不需要额外探测、也不需要跨源读头
 * （面板 CSP 是 `connect-src 'self'`，跨源 fetch 本来就被挡）。
 * 比较用 `safeOrigin()` 归一化：`http://127.0.0.1:3300/` 与 `http://127.0.0.1:3300`
 * 必须算同一个，末尾斜杠/大小写造成的假阴性会让人白白重装一遍服务。
 */
function originAllowed(cfg, want) {
  const list = Array.isArray(cfg?.managementOrigins) ? cfg.managementOrigins : [];
  return list.some((raw) => safeOrigin(raw) === want);
}

/** 一条细提示条，插在 iframe 上面。重复点「重试」会再跑一遍 boot()，先清同类旧的再插。 */
function noteBar(text, kind) {
  const key = kind || 'info';
  document.querySelectorAll(`[data-mem-note="${key}"]`).forEach((n) => n.remove());
  const bar = document.createElement('div');
  bar.dataset.memNote = key;
  bar.className = `mem-note ${key}`;
  bar.textContent = text;
  const frame = $('#frame');
  frame.parentNode.insertBefore(bar, frame);
}

/** 读本插件当前生效的设置（同源 GET，已脱敏；serviceBaseURL 不是密钥字段）。 */
async function readOwnSettings() {
  try {
    const r = await fetch('/api/skills', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    const list = Array.isArray(j?.skills) ? j.skills : [];
    const me = list.find((x) => x && x.id === PLUGIN_ID);
    if (!me) return null;
    return me.settings && typeof me.settings === 'object' ? me.settings : {};
  } catch { return null; }
}

/** 读插件写进 storage 的运行状态快照（唯一的「服务可达性」来源）。 */
async function readSnapshot() {
  try {
    const r = await fetch('../@data/storage.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.status && typeof j.status === 'object' ? j.status : null;
  } catch { return null; }
}

function showHint(title, bodyHtml) {
  const hint = $('#hint');
  hint.hidden = false;
  hint.innerHTML = `<div class="big">${esc(title)}</div><div class="tip">${bodyHtml}</div>`;
  $('#frame').style.display = 'none';
}

function hideHint() {
  $('#hint').hidden = true;
  $('#frame').style.display = '';
}

async function boot() {
  const snapshot = readSnapshot();
  document.querySelectorAll('[data-mem-note]').forEach((note) => note.remove());
  const cfg = (await readOwnSettings()) || {};
  const v1 = cfg.protocolV1 === true;
  const origin = safeOrigin(cfg.serviceBaseURL || FALLBACK_BASE);

  if (!origin) {
    setStat('服务地址无效', 'err');
    showHint('服务地址不可用', `插件设置里的 <code>serviceBaseURL</code> 不是合法的 http(s) 地址（或带了账号密码）。<br>去「设置 → 向量记忆库 → 打开设置」里改。`);
    $('#open').style.display = 'none';
    return;
  }

  const page = v1 ? 'standalone.html' : 'manage.html';
  const target = new URL(`/${page}`, origin);
  const space = String(cfg.spaceId || '').trim();
  if (v1 && space) target.searchParams.set('space', space);
  const url = target.href;
  $('#open').href = url;
  $('#open').style.display = '';
  $('#open').textContent = '新窗口打开';

  // ── 状态条：用插件写的快照说话，不假装实时 ──────────────────────────────
  // ── v1：名单里放行了本控制台才嵌 ─────────────────────────────────────────
  // 反过来说才更要紧：**不放行时不能硬嵌**。frame-ancestors 拦截是静默的 ——
  // iframe 显示一片空白、不触发 error、load 也照常触发，页面侧拿不到任何信号。
  // 所以宁可先看名单、把缺哪个地址明说出来，也不要让用户对着一片空白猜。
  const consoleOrigin = location.origin;
  if (v1 && !originAllowed(cfg, consoleOrigin)) {
    setStat('此控制台尚未获得内嵌权限', 'warn');
    showHint('请在新窗口打开记忆库', `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开记忆库 ↗</a>
      <p>要在这里显示记忆库，请在插件设置中将 <code>${esc(consoleOrigin)}</code> 加入允许内嵌的地址，再点「重新加载」。</p>`);
    return;
  }

  // ── 嵌入 ────────────────────────────────────────────────────────────────
  hideHint();
  const frame = $('#frame');
  frame.src = url;
  const snap = await snapshot;
  const reach = snap?.reachable === true;
  const ago = snap?.at ? fmtAgo(snap.at) : '';
  const stamp = ago ? `<span style="opacity:.65">（${ago}）</span>` : '';

  if (!snap) {
    setStat(`服务${v1 ? '（独立协议）' : ''} · <b>${esc(origin)}</b> ${stamp}<span style="opacity:.65">还没有运行状态快照</span>`);
  } else if (snap.base && safeOrigin(snap.base) !== origin) {
    // 快照里的地址和当前设置不一致 = 设置改过但插件还没重新探测过，别拿旧结论骗人
    setStat(`已改为 <b>${esc(origin)}</b>，但最近一次探测用的是 <code>${esc(snap.base)}</code> ${stamp}`);
  } else {
    const spaceState = {ready:'就绪', unavailable:'暂不可用', unverified:'就绪状态未核验'}[snap.readiness];
    setStat(`服务${reach ? '可达' : '不可达'} · <b>${esc(origin)}</b> · Space <b>${esc(snap.space || '未配置')}</b>${spaceState ? ' · ' + spaceState : ''} ${stamp}`, reach && snap.readiness !== 'unavailable' ? 'ok' : 'err');
  }

  // 服务没起来时浏览器会显示连接错误页，这里盖一层可操作的提示盖在 iframe **上面**。
  // 之所以不判断 iframe 加载结果：跨源读不到 DOM，而 load 在错误页同样触发。
  if (snap?.reachable === false && (!snap.base || safeOrigin(snap.base) === origin)) {
    noteBar('上次探测未连上服务。如果页面打不开，启动 vec-memory 后点「重新加载」。', 'warn');
  }
}

async function reload() {
  const button = $('#retry');
  button.disabled = true;
  try {
    await boot();
  } finally {
    button.disabled = false;
  }
}

$('#retry').addEventListener('click', reload);
reload();
