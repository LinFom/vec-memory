// [by:WorkBuddy] 2026-11-12 · 向量记忆库设置面板（linfun-agent 0.4.9.3 面板契约）
//
// 数据来源全部是**同源 GET**：
//   · `GET  /api/skills`            → 取自己的 { settings, configSchema }（已脱敏）
//   · `POST /api/skills/<本插件 id>` → { settings:{改动字段} } 或 { enabled:bool }
//   · `GET  ../@data/storage.json`  → 插件写进去的运行状态快照（静态只读通道）
//
// ⚠️ 三处「不这么写就静默失效」的地方，别改回去：
//   ① **只提交改过的字段**。密钥字段宿主回的是 '******'，原样提交虽然会被宿主
//      路由跳过（`routes/skills.js:472-474`），但那是兜底；面板主动少发才是对的。
//   ② **不拼 URL、不猜 id**：id 从 `location.pathname` 的第二段取（面板 URL 形如
//      `/plugin-panel/<id>/ui/settings.html`，见 `skills/panel.js` 的 `panelUrl()`）。
//   ③ **布尔用 button+aria-checked，不用 input[type=checkbox]**：CSP 的
//      `script-src 'self'` 只禁脚本，这两者在功能上等价，但 button 在深色主题下
//      不会出现"看不见的勾"（原生 checkbox 在深色 iframe 里常渲染成黑块）。

const $ = (sel) => document.querySelector(sel);

/** 面板 URL 的第二段就是插件 id（`/plugin-panel/<id>/...`）。 */
const PLUGIN_ID = (() => {
  const seg = location.pathname.split('/').filter(Boolean);
  return seg[0] === 'plugin-panel' ? decodeURIComponent(seg[1] || '') : '';
})();

const state = {
  schema: {},
  values: {},
  dirty: new Set(),
  timer: null,
  saving: false
};

/** 字段分组：只为了少滚一点，纯展示用。键不在表里的进「其它」。 */
const GROUPS = [
  { key: 'service', label: '记忆服务', match: (k) => /^(service|space|protocol|enabled|injectEnabled|injectMode|injectThreshold)/.test(k) },
  { key: 'embed', label: '向量化（嵌入）', match: (k) => /^(embed|keywords)/.test(k) },
  { key: 'llm', label: '模型判定（M4）', match: (k) => /^(llm|judge)/.test(k) },
  { key: 'index', label: '索引与同步', match: (k) => /^(autoIndex|sync|maxChars|topK|withKeywords|withSummary|queryInstruction|embedBatch)/.test(k) },
  { key: 'other', label: '其它', match: () => true }
];

function fmtTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 1e12) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function setMsg(text, kind = '') {
  const el = $('#msg');
  el.textContent = text || '';
  el.className = `msg ${kind}`;
}

// ── 状态条 ────────────────────────────────────────────────────────────────
// 面板打不到记忆服务（不同源，CSP `connect-src 'self'`），所以服务可达性只能看
// 插件写进 storage 的快照。快照缺失时如实说"还没写过"，不要假装健康。
async function renderStatus() {
  const box = $('#status');
  let snap = null;
  try {
    const r = await fetch('../@data/storage.json', { cache: 'no-store' });
    if (r.ok) snap = await r.json();
  } catch { /* 页面不存在 = 插件还没写过，下面如实说 */ }
  const s = snap?.status && typeof snap.status === 'object' ? snap.status : null;
  if (!s) {
    box.innerHTML = '<span><span class="dot"></span>还没有运行状态快照（插件启动后 15 秒内会写一次）</span>';
    return;
  }
  const reach = s.reachable === true;
  const sync = s.sync || {};
  const queue = Number(sync.pending) || 0;
  const spaceState = {ready:'就绪', unavailable:'暂不可用', unverified:'就绪状态未核验'}[s.readiness];
  const parts = [
    `<span><span class="dot ${reach ? 'ok' : 'err'}"></span>服务 <b>${reach ? '可达' : '不可达'}</b>${s.base ? ` · ${escapeHtml(s.base)}` : ''}</span>`,
    s.space ? `<span>Space <b>${escapeHtml(s.space)}</b>${spaceState ? ' · ' + spaceState : ''}</span>` : '<span class="dot warn"></span><span>未配置 spaceId</span>',
    `<span>待同步 <b>${queue}</b> 条</span>`
  ];
  if (sync.lastError) parts.push(`<span title="${escapeHtml(sync.lastError)}">上次错误 <b>${escapeHtml(String(sync.lastError).slice(0, 60))}</b></span>`);
  if (s.at) parts.push(`<span>更新于 ${fmtTime(s.at)}</span>`);
  box.innerHTML = parts.join('');
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── 渲染 ──────────────────────────────────────────────────────────────────
function makeControl(key, def, value) {
  const wrap = document.createElement('div');
  wrap.className = 'ctl';

  if (def.secret === true) {
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.autocomplete = 'off';
    inp.placeholder = value === '******' ? '（已设置，留空不改）' : '（未设置）';
    inp.addEventListener('input', () => markDirty(key, inp.value === '' ? undefined : inp.value));
    wrap.appendChild(inp);
    return wrap;
  }

  if (Array.isArray(def.enum)) {
    const sel = document.createElement('select');
    for (const opt of def.enum) {
      const o = document.createElement('option');
      o.value = String(opt ?? '');
      o.textContent = String(opt ?? '') === '' ? '（留空）' : String(opt);
      sel.appendChild(o);
    }
    sel.value = String(value ?? '');
    sel.addEventListener('change', () => markDirty(key, sel.value));
    wrap.appendChild(sel);
    return wrap;
  }

  if (def.type === 'boolean') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'switch';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', value === true ? 'true' : 'false');
    btn.setAttribute('aria-label', def.label || key);
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('aria-checked') !== 'true';
      btn.setAttribute('aria-checked', next ? 'true' : 'false');
      markDirty(key, next);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  if (def.type === 'number') {
    const inp = document.createElement('input');
    inp.type = 'number';
    if (def.min !== undefined) inp.min = String(def.min);
    if (def.max !== undefined) inp.max = String(def.max);
    inp.step = def.step !== undefined ? String(def.step) : 'any';
    inp.value = value === undefined || value === null || value === '' ? '' : String(value);
    inp.addEventListener('input', () => {
      const raw = inp.value.trim();
      if (raw === '') return markDirty(key, '');
      const n = Number(raw);
      markDirty(key, Number.isFinite(n) ? n : undefined);
    });
    wrap.appendChild(inp);
    return wrap;
  }

  if (def.type === 'array') {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = Array.isArray(value) ? value.join(', ') : '';
    inp.placeholder = '逗号分隔';
    inp.addEventListener('input', () => {
      const list = inp.value.split(',').map((x) => x.trim()).filter(Boolean);
      markDirty(key, list);
    });
    wrap.appendChild(inp);
    return wrap;
  }

  const inp = document.createElement('input');
  inp.type = 'text';
  inp.value = value === undefined || value === null ? '' : String(value);
  inp.addEventListener('input', () => markDirty(key, inp.value));
  wrap.appendChild(inp);
  return wrap;
}

function markDirty(key, value) {
  if (value === undefined) { state.dirty.delete(key); return; }
  state.dirty.add(key);
  state.values[key] = value;
  setMsg(`${state.dirty.size} 项待保存…`);
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => { state.timer = null; save(false); }, 900);
}

function renderForm(filter = '') {
  const box = $('#form');
  box.innerHTML = '';
  const q = filter.trim().toLowerCase();
  const keys = Object.keys(state.schema).filter((k) => {
    const def = state.schema[k] || {};
    if (def.type === 'internal') return false;              // 插件写、面板读的运行态，不给改
    if (!q) return true;
    return k.toLowerCase().includes(q)
      || String(def.label || '').toLowerCase().includes(q)
      || String(def.description || '').toLowerCase().includes(q);
  });
  if (!keys.length) {
    box.innerHTML = '<div class="empty">没有匹配的设置项。</div>';
    return;
  }
  for (const g of GROUPS) {
    const inGroup = keys.filter((k) => g.match(k) && !GROUPS.some((x) => x !== g && x.match(k) && GROUPS.indexOf(x) < GROUPS.indexOf(g)));
    if (!inGroup.length) continue;
    const head = document.createElement('div');
    head.className = 'grouphead';
    head.textContent = g.label;
    box.appendChild(head);
    for (const key of inGroup) box.appendChild(renderRow(key, state.schema[key]));
  }
}

function renderRow(key, def) {
  const row = document.createElement('div');
  row.className = 'row';

  const top = document.createElement('div');
  top.className = 'top';

  const label = document.createElement('label');
  label.textContent = def.label || key;
  label.htmlFor = `f-${key}`;
  top.appendChild(label);

  top.appendChild(makeControl(key, def, state.values[key]));
  row.appendChild(top);

  const k = document.createElement('div');
  k.className = 'key';
  k.textContent = key;
  row.appendChild(k);

  if (def.description) {
    const d = document.createElement('div');
    d.className = 'desc';
    d.textContent = def.description;
    row.appendChild(d);
  }
  return row;
}

// ── 读写 ──────────────────────────────────────────────────────────────────
async function load() {
  setMsg('正在载入…');
  try {
    const r = await fetch('/api/skills', { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const list = Array.isArray(j?.skills) ? j.skills : [];
    const me = list.find((x) => x && x.id === PLUGIN_ID);
    if (!me) throw new Error(`没有找到插件 ${PLUGIN_ID || '(未知 id)'} —— 它可能加载失败或被删除`);
    state.schema = me.configSchema && typeof me.configSchema === 'object' ? me.configSchema : {};
    state.values = me.settings && typeof me.settings === 'object' ? { ...me.settings } : {};
    state.dirty.clear();
    renderForm($('#q').value);
    setMsg('');
  } catch (error) {
    $('#form').innerHTML = `<div class="empty">载入失败：${escapeHtml(error?.message || error)}</div>`;
    setMsg(`载入失败：${error?.message || error}`, 'err');
  }
}

async function save(explicit) {
  if (state.saving) return;
  if (!state.dirty.size) { if (explicit) setMsg('没有改动。', 'ok'); return; }
  // `enabled` 走顶层字段（宿主路由会连生命周期一起跑），其余走 settings。
  const enabled = state.dirty.has('enabled') ? state.values.enabled : undefined;
  const settings = {};
  for (const key of state.dirty) {
    if (key === 'enabled') continue;
    settings[key] = state.values[key];
  }
  state.saving = true;
  setMsg('保存中…');
  try {
    const body = {};
    if (enabled !== undefined) body.enabled = enabled === true;
    if (Object.keys(settings).length) body.settings = settings;
    const r = await fetch(`/api/skills/${encodeURIComponent(PLUGIN_ID)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || j?.ok === false) throw new Error(j?.error || `HTTP ${r.status}`);
    state.dirty.clear();
    setMsg(`已保存（${new Date().toLocaleTimeString()}）`, 'ok');
    await renderStatus();
  } catch (error) {
    setMsg(`保存失败：${error?.message || error}`, 'err');
  } finally {
    state.saving = false;
  }
}

$('#save').addEventListener('click', () => save(true));
$('#reload').addEventListener('click', () => { if (state.dirty.size && !confirm('有未保存的改动，确定重新载入？')) return; load(); });
$('#q').addEventListener('input', (e) => renderForm(e.target.value));
window.addEventListener('beforeunload', (e) => {
  if (!state.dirty.size) return;
  e.preventDefault();
  e.returnValue = '';
});

load();
renderStatus();
setInterval(renderStatus, 20000);
