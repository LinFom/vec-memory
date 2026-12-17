// 曾用名管理页 —— 只干一件事：把某个名字改绑给某人、或从某人身上删掉。
//
// 后端真值只有一个：空间的 `input/entities.json`（`POST …/entity-names`）。
// 所有写操作都**先 dryRun**：把"改后还剩谁、会落到哪个编号、那个编号现在归谁"摆出来再确认。
// 这不是客气 —— 摘掉一个名字会让归一化掉进 registry 的历史编号（实测 `小明` → `P5071`，
// 而那个编号属于「小青」），不先看后果就等于把人记到别人头上。
const LS_TOKEN = 'memory-console-token';
const LS_SPACE = 'memory-console-space';
const LS_THEME = 'memory-console-theme';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = { token: '', space: '', entities: [], disputes: [], who: null, q: '' };

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = err ? 'err' : '';
  t.style.display = 'block';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.style.display = 'none'; }, err ? 5200 : 2400);
}

async function api(route, body) {
  const r = await fetch('/api/v1/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { ...(S.token ? { authorization: 'Bearer ' + S.token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let j;
  try { j = await r.json(); } catch { throw new Error('返回不是 JSON（HTTP ' + r.status + '）'); }
  if (!r.ok || j.ok === false) {
    const e = new Error(j.error || ('HTTP ' + r.status));
    e.status = r.status;
    throw e;
  }
  return j;
}

const names = () => new Map(S.entities.map((e) => [e.id, e.displayName || e.id]));
const nameOf = (id) => names().get(id) || id;

// ── 渲染 ────────────────────────────────────────────────────────────────────
function claimsOf(surface) {
  const d = S.disputes.find((x) => x.surface === surface);
  return d ? d.owners : (S.who && S.who.surfaces.includes(surface) ? [S.who.id] : []);
}

function renderList() {
  const q = S.q.trim().toLowerCase();
  const people = S.entities.filter((e) => e.kind === 'person');
  const shown = q
    ? people.filter((e) => [e.displayName, e.label, e.id, ...e.surfaces].some((x) => String(x || '').toLowerCase().includes(q)))
    : people;
  $('#listcnt').textContent = shown.length + (q ? ' / ' + people.length : '');
  $('#list').innerHTML = shown.length
    ? shown.map((e) => `<div class="row${S.who && S.who.id === e.id ? ' on' : ''}" data-id="${esc(e.id)}">
        <span class="nm">${esc(e.displayName)}</span>
        <span class="lb">${esc(e.label || '—')}</span>
        <span class="n">${e.slots}</span>
      </div>`).join('')
    : '<div class="empty">没有匹配的人。</div>';
  for (const row of $('#list').querySelectorAll('.row')) {
    row.onclick = () => {
      S.who = S.entities.find((e) => e.id === row.dataset.id) || null;
      if (S.who) history.replaceState(null, '', `?space=${encodeURIComponent(S.space)}&who=${encodeURIComponent(S.who.id)}`);
      renderList();
      renderCard();
    };
  }
}

function renderCard() {
  const e = S.who;
  if (!e) { $('#cardcnt').textContent = ''; $('#card').innerHTML = '<div class="empty">左边点一个人。</div>'; return; }
  $('#cardcnt').textContent = e.slots + ' 条事实';
  const surfaces = [...e.surfaces].sort((a, b) => (a === e.displayName ? -1 : b === e.displayName ? 1 : a.length - b.length));
  const rows = surfaces.map((s) => {
    const owners = claimsOf(s);
    const others = owners.filter((id) => id !== e.id);
    const badge = owners.length > 1
      ? `<span class="badge dupe">争抢 ${owners.length} 人</span>`
      : owners.length === 0 ? '<span class="badge none">无主</span>' : '<span class="badge solo">独占</span>';
    const who = others.length ? `<span class="badge">${esc(others.slice(0, 3).map(nameOf).join('、'))}${others.length > 3 ? ' 等' : ''}</span>` : '';
    const rebind = others.length ? `<button type="button" class="primary" data-act="rebind" data-s="${esc(s)}">改绑到此</button>` : '';
    return `<div class="name">
      <span class="txt${s === e.displayName ? ' self' : ''}" title="${esc(s)}">${esc(s)}</span>
      <span class="tags">${badge}${who}</span>
      ${rebind}
      <button type="button" class="danger" data-act="remove" data-s="${esc(s)}">删除</button>
    </div>`;
  }).join('');

  const disputes = S.disputes.slice(0, 30).map((d) => `<div class="dispute">
      <span class="txt" title="${esc(d.owners.map(nameOf).join('、'))}">${esc(d.surface)}</span>
      <span class="badge">${esc(d.owners.slice(0, 3).map(nameOf).join('、'))}${d.owners.length > 3 ? ' 等' : ''}</span>
      <span class="n">${d.n} 人</span>
    </div>`).join('') || '<div class="empty">没有争抢的名字。</div>';

  $('#card').innerHTML = `
    <div class="head"><span class="nm">${esc(e.displayName)}</span>
      <span class="mono">${esc(e.label || '（无编号）')}</span><span class="mono">${esc(e.id)}</span></div>
    <div class="meta">${e.surfaces.length} 个名字 · ${e.slots} 条事实</div>
    <div class="sec"><h3>名字与曾用名 <span class="cnt">${e.surfaces.length}</span></h3>
      <div class="names">${rows}</div>
      <div class="addbar"><input class="inp" id="new-name" placeholder="新增一个曾用名（会先算后果）"><button type="button" id="btn-add">添加</button></div>
      <div class="hint">「改绑到此」= 从其他所有实体身上摘掉这个名字，只留给他。「删除」= 从所有人身上摘掉。
        两种操作都会同步清理 <code>registry.json</code> 里的历史编号 —— 否则名字会掉回去、记到别人头上。</div>
    </div>
    <div class="sec"><h3>全库争抢的名字 <span class="cnt">${S.disputes.length}</span></h3>${disputes}</div>`;

  for (const b of $('#card').querySelectorAll('button[data-act]')) {
    b.onclick = () => runAction(b.dataset.act, b.dataset.s, b);
  }
  $('#btn-add').onclick = () => {
    const v = $('#new-name').value.trim();
    if (!v) return toast('先输入一个名字', true);
    runAction('add', v, $('#btn-add'));
  };
}

// ── 写操作：先 dryRun，再确认，再提交 ───────────────────────────────────────
const VERB = { rebind: '改绑到此', remove: '删除', add: '新增' };

async function runAction(action, surface, btn) {
  if (!S.who) return;
  btn.disabled = true;
  try {
    const plan = await api(`spaces/${encodeURIComponent(S.space)}/entity-names`,
      { action, entityId: S.who.id, surfaces: [surface], dryRun: true });
    dialog(action, surface, plan);
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderChange(c) {
  const r = c.resolve;
  const landed = r.kind === 'entity' ? `${r.label || '—'} ${r.ownerName || ''}`
    : r.kind === 'ambiguous' ? '（X 码：谁都认不出）'
    : r.kind === 'registry' ? `${r.label} ${r.ownerName || ''}` : '（临时编号：不再对应任何人）';
  const list = (ids) => (ids.length ? ids.map(nameOf).join('、') : '（无人）');
  const note = r.note ? `<div class="warnline">${esc(r.note)}</div>` : '';
  return `<tr><td>${esc(c.surface)}</td><td>${esc(list(c.before))}</td><td>${esc(list(c.after))}</td>
    <td>${esc(landed)}${note}</td></tr>`;
}

function dialog(action, surface, plan) {
  const c = plan.changes[0];
  const risky = c && (c.resolve.kind === 'ephemeral' || c.resolve.kind === 'ambiguous');
  $('#dialog').innerHTML = `
    <h3>${VERB[action]}：${esc(surface)}</h3>
    <p>${action === 'rebind'
      ? `这个名字会只留给 <b>${esc(S.who.displayName)}</b>，其他声称过它的人都会失去它。`
      : action === 'remove'
        ? `这个名字会从<b>所有人</b>身上摘掉，之后再说这个词，系统认不出是谁。`
        : `这个名字会加到 <b>${esc(S.who.displayName)}</b> 身上；如果别人也叫这个名字，就会变成"争抢"。`}</p>
    <table><thead><tr><th>名字</th><th>改前</th><th>改后</th><th>归一化落点</th></tr></thead>
      <tbody>${plan.changes.map(renderChange).join('')}</tbody></table>
    ${risky ? '<p class="warnline">注意：这个操作会让你在记忆里失去这个名字 —— 之后用这个名字说的话，不会被记到正确的人名下。</p>' : ''}
    <div class="acts"><button type="button" id="dlg-cancel">取消</button>
      <button type="button" class="primary" id="dlg-ok">确定${VERB[action]}</button></div>`;
  $('#modal').classList.add('on');
  const close = () => { $('#modal').classList.remove('on'); $('#dialog').innerHTML = ''; };
  $('#dlg-cancel').onclick = close;
  $('#dlg-ok').onclick = async () => {
    $('#dlg-ok').disabled = true;
    try {
      const res = await api(`spaces/${encodeURIComponent(S.space)}/entity-names`,
        { action, entityId: S.who.id, surfaces: [surface] });
      close();
      const after = res.changes[0]?.resolve;
      toast(`${VERB[action]}完成：${surface} ⇒ ${after?.kind === 'entity' ? after.label + ' ' + (after.ownerName || '') : after?.kind === 'ambiguous' ? 'X 码' : '临时编号'}`);
      await load();
      S.who = S.entities.find((e) => e.id === (res.entityId || S.who.id)) || null;
      renderList(); renderCard();
    } catch (e) {
      $('#dlg-ok').disabled = false;
      toast(e.message, true);
    }
  };
}

// ── 启动 ────────────────────────────────────────────────────────────────────
async function load() {
  const j = await api(`spaces/${encodeURIComponent(S.space)}/entity-names`, { action: 'list' });
  S.entities = j.entities || [];
  S.disputes = j.disputes || [];
  if (!S.who || !S.entities.some((e) => e.id === S.who.id)) S.who = null;
  renderList(); renderCard();
}

let urlWhoApplied = false;

async function boot() {
  S.token = localStorage.getItem(LS_TOKEN) || '';
  S.space = localStorage.getItem(LS_SPACE) || '';
  try { if (localStorage.getItem(LS_THEME) === 'light') document.documentElement.dataset.theme = 'light'; } catch { /* 无痕模式 */ }
  $('#token').value = S.token;
  $('#token').onchange = (e) => {
    S.token = e.target.value.trim();
    localStorage.setItem(LS_TOKEN, S.token);
    boot().catch((x) => toast(x.message, true));
  };
  $('#q').oninput = (e) => { S.q = e.target.value; renderList(); };
  $('#btn-reload').onclick = () => boot().catch((e) => toast(e.message, true));
  // 审查台要审的是同一个空间的词表 —— 顺手把空间带过去，别让人再选一遍（选错空间就审错号）。
  $('#btn-review').onclick = () => { $('#btn-review').href = '/review.html?space=' + encodeURIComponent(S.space); };

  // 空间：URL 参数 > 上次选择 > 第一个。
  // 不能无脑取第一个 —— 两个号的实体都在一起，选错空间改的是另一个号的词表。
  const urlSpace = new URLSearchParams(location.search).get('space');
  if (urlSpace) S.space = urlSpace;
  let spaces = [];
  try {
    spaces = Object.keys((await api('admin/spaces')).spaces || {});
  } catch (e) {
    if (e.status === 401 || e.status === 403) toast('需要管理凭据才能列出空间', true);
    if (S.space) spaces = [S.space];
  }
  if (!S.space || (spaces.length && !spaces.includes(S.space))) {
    S.space = spaces[0] || S.space;
  }
  if (!S.space) { $('#list').innerHTML = '<div class="empty">没有可用空间。</div>'; return; }
  localStorage.setItem(LS_SPACE, S.space);
  const sel = $('#space');
  sel.innerHTML = (spaces.length ? spaces : [S.space])
    .map((s) => `<option${s === S.space ? ' selected' : ''}>${esc(s)}</option>`).join('');
  sel.onchange = () => {
    S.space = sel.value;
    localStorage.setItem(LS_SPACE, S.space);
    S.who = null;
    history.replaceState(null, '', '?space=' + encodeURIComponent(S.space));
    boot().catch((e) => toast(e.message, true));
  };

  await load();

  if (!urlWhoApplied) {
    urlWhoApplied = true;
    const who = new URLSearchParams(location.search).get('who');
    if (who) { S.who = S.entities.find((e) => e.id === who) || null; renderList(); renderCard(); }
  }
}

boot().catch((e) => {
  $('#list').innerHTML = '<div class="empty">读不出来：' + esc(e.message) + '</div>';
  toast(e.message, true);
});
