// 审查台 —— 「等人工拍板」的队列。
//
// 设计口径来自 docs/TODO-human-review-page-20261107.md（08 号票）：
//  1) 不按语义相似度批量合并，不默认全选，不把「出现过几次」当可信度；
//  2) 不物理删除：确认只是移出队列，忽略只是不再提示，彻底删词也要先看后果；
//  3) 后端是唯一真值 —— 本页不存「已核对」状态，刷新后必须与服务端一致。
//
// 四类来源里真正有货的只有「待审词」（待审池 6988 条）；未核验条目与恢复待复核
// 现在是空的，空态要说清"为什么空"，不能假装没有待办。
const LS_TOKEN = 'memory-console-token';
const LS_SPACE = 'memory-console-space';
const LS_THEME = 'memory-console-theme';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const date = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '—');

const S = {
  token: '', space: '', tab: 'pending', summary: null,
  q: '', filter: 'all', layer: '', order: 'recent', offset: 0, limit: 100,
  total: 0, items: [], sel: new Set(), entries: [], busy: false
};

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = err ? 'err' : '';
  t.style.display = 'block';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.style.display = 'none'; }, err ? 5200 : 2600);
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

const review = (body) => api(`spaces/${encodeURIComponent(S.space)}/review`, body);
const terms = () => [...S.sel];

// ── 顶栏四个数 ──────────────────────────────────────────────────────────────
function renderCards() {
  const s = S.summary;
  if (!s) { $('#cards').innerHTML = ''; return; }
  const p = s.pending || {};
  const card = (k, v, n) => `<div class="card"><div class="k">${esc(k)}</div>
    <div class="v">${v}</div><div class="n">${esc(n || '')}</div></div>`;
  $('#cards').innerHTML = [
    card('待审词', p.total ?? '—', `已在人物卡 ${p.inEntity ?? 0} · 只在词表 ${p.registryOnly ?? 0}`),
    card('未核验条目', s.unverified ?? 0, `工作区共 ${s.entries ?? 0} 条`),
    card('恢复待复核', (s.restored || []).length, '备份恢复后被拦下的任务'),
    card('最新一条', p.newest ? date(p.newest) : '—', p.total ? '待审词里最近出现的' : '队列已空')
  ].join('');
}

function renderTabs() {
  const counts = { pending: S.summary?.pending?.total, entries: S.summary?.unverified, restored: S.summary?.restored?.length };
  for (const b of document.querySelectorAll('.tab')) {
    const n = counts[b.dataset.tab];
    b.innerHTML = esc(b.dataset.tab === 'pending' ? '待审词' : b.dataset.tab === 'entries' ? '未核验条目' : '恢复待复核')
      + (n === undefined ? '' : ` <span style="opacity:.6">${n}</span>`);
    b.classList.toggle('on', b.dataset.tab === S.tab);
  }
}

// ── 待审词 ──────────────────────────────────────────────────────────────────
function ownersCell(it) {
  if (it.ownerCount) {
    const names = it.owners.map((o) => o.name).join('、');
    return `<span class="badge own">有主</span><span class="badge">${esc(names)}${it.ownerCount > 4 ? ' 等' : ''}</span>`;
  }
  // 只有编号、没写进实体名字：归一化照样认得出，只是不在「曾用名」列表里。
  if (it.mapped) return `<span class="badge own">有编号</span><span class="badge mono">${esc(it.label)}</span>`;
  return '<span class="badge orph">无主</span>';
}

function renderPending() {
  const layers = Object.keys(S.summary?.pending?.byLayer || {});
  const layerOpts = ['<option value="">全部来源</option>']
    .concat(layers.map((l) => `<option value="${esc(l)}"${l === S.layer ? ' selected' : ''}>${esc(l)}（${S.summary.pending.byLayer[l]}）</option>`)).join('');
  const selCount = S.sel.size;

  const rows = S.items.map((it) => `<tr>
      <td style="width:26px"><input type="checkbox" data-term="${esc(it.term)}"${S.sel.has(it.term) ? ' checked' : ''}></td>
      <td class="t">${esc(it.term)}</td>
      <td>${ownersCell(it)}</td>
      <td class="date">${it.hitCount || it.count || '—'}</td>
      <td class="date">${date(it.firstSeen)}</td>
      <td><div class="acts">
        <button type="button" class="primary" data-act="confirm" data-term="${esc(it.term)}">保留</button>
        <button type="button" data-act="ignore" data-term="${esc(it.term)}">忽略</button>
        <button type="button" class="danger" data-act="drop" data-term="${esc(it.term)}">删除</button>
      </div></td>
    </tr>`).join('');

  $('#pane').innerHTML = `
    <div class="bar">
      <input class="inp" id="q" placeholder="搜词" value="${esc(S.q)}" style="width:170px">
      <select id="filter">
        <option value="all"${S.filter === 'all' ? ' selected' : ''}>全部</option>
        <option value="surface"${S.filter === 'surface' ? ' selected' : ''}>已在人物卡</option>
        <option value="registry"${S.filter === 'registry' ? ' selected' : ''}>只在词表</option>
      </select>
      <select id="layer">${layerOpts}</select>
      <select id="order">
        <option value="recent"${S.order === 'recent' ? ' selected' : ''}>最新在前</option>
        <option value="term"${S.order === 'term' ? ' selected' : ''}>按词排序</option>
        <option value="count"${S.order === 'count' ? ' selected' : ''}>按命中次数</option>
      </select>
      <span class="grow"></span>
      <span class="hint">已选 <b id="seln">${selCount}</b> 个</span>
      <button type="button" id="b-confirm"${selCount ? '' : ' disabled'}>批量保留</button>
      <button type="button" id="b-ignore"${selCount ? '' : ' disabled'}>批量忽略</button>
      <button type="button" class="danger" id="b-drop"${selCount ? '' : ' disabled'}>批量删除</button>
    </div>
    <table><thead><tr>
      <th><input type="checkbox" id="all" title="只选本页"></th><th>词</th><th style="width:220px">身份</th>
      <th style="width:58px">命中</th><th style="width:92px">首次出现</th><th style="width:186px"></th>
    </tr></thead><tbody>${rows || `<tr><td colspan="6"><div class="empty">${S.q || S.filter !== 'all' || S.layer
      ? '这个筛选条件下没有词。'
      : '<b>待审池是空的。</b>所有词都已确认或清掉了。'}</div></td></tr>`}</tbody></table>
    <div class="pager">
      <span>共 ${S.total} 个词 · 第 ${Math.floor(S.offset / S.limit) + 1} / ${Math.max(1, Math.ceil(S.total / S.limit))} 页</span>
      <span class="grow"></span>
      <button type="button" id="prev"${S.offset ? '' : ' disabled'}>上一页</button>
      <button type="button" id="next"${S.offset + S.limit < S.total ? '' : ' disabled'}>下一页</button>
    </div>
    <div class="empty" style="padding:10px 14px;font-size:11.5px">
      待审池 = 「认出来了，但只见过一次」的词。它们<b>已经在替换</b>（不漏优先），这里只是问要不要长期保留。<br>
      <b>保留</b>：标成常用词，不再提示。<b>忽略</b>：只从队列移走，词表不动。<b>删除</b>：词表里也摘掉，以后这串不再当人名（先看后果）。<br>
      「已在人物卡」= 这串已经是某个人的正式名字；「只在词表」= 只在归一化时映射过、还没写进人物卡 —— 后者才是真正需要判断的。
    </div>`;

  bindPending();
}

function bindPending() {
  $('#q').onchange = (e) => { S.q = e.target.value; S.offset = 0; S.sel.clear(); loadTab(); };
  $('#filter').onchange = (e) => { S.filter = e.target.value; S.offset = 0; S.sel.clear(); loadTab(); };
  $('#layer').onchange = (e) => { S.layer = e.target.value; S.offset = 0; S.sel.clear(); loadTab(); };
  $('#order').onchange = (e) => { S.order = e.target.value; S.offset = 0; loadTab(); };
  $('#prev').onclick = () => { S.offset = Math.max(0, S.offset - S.limit); loadTab(); };
  $('#next').onclick = () => { S.offset += S.limit; loadTab(); };
  const allBox = $('#all');
  if (allBox) allBox.onchange = () => {
    if (allBox.checked) for (const it of S.items) S.sel.add(it.term);
    else for (const it of S.items) S.sel.delete(it.term);
    renderPending();
  };
  for (const box of document.querySelectorAll('input[data-term]')) {
    box.onchange = () => {
      if (box.checked) S.sel.add(box.dataset.term); else S.sel.delete(box.dataset.term);
      const n = $('#seln'); if (n) n.textContent = S.sel.size;
      for (const id of ['#b-confirm', '#b-ignore', '#b-drop']) { const b = $(id); if (b) b.disabled = !S.sel.size; }
    };
  }
  for (const b of document.querySelectorAll('button[data-act]')) {
    b.onclick = () => run(b.dataset.act, [b.dataset.term]);
  }
  $('#b-confirm').onclick = () => run('confirm', terms());
  $('#b-ignore').onclick = () => run('ignore', terms());
  $('#b-drop').onclick = () => run('drop', terms());
}

// ── 未核验条目 ──────────────────────────────────────────────────────────────
function renderEntries() {
  const rows = S.entries.map((e) => `<tr>
      <td class="t">${esc(e.text)}</td>
      <td><span class="badge mono">${esc(e.kind)}</span><span class="badge">${esc(e.status)}</span></td>
      <td class="date">${e.evidence} 条证据</td>
      <td class="t"><code>${esc(e.locator || '—')}</code></td>
      <td><div class="acts"><button type="button" data-preview="${esc(e.id)}">看依赖</button></div></td>
    </tr>`).join('');

  $('#pane').innerHTML = `
    <div class="bar"><span class="hint">导入进来的候选，还没被确认。全部 ${S.entries.length} 条。</span></div>
    ${S.entries.length ? `<table><thead><tr><th>内容</th><th style="width:150px">类型 / 状态</th>
      <th style="width:100px">来源</th><th style="width:200px">原始位置</th><th style="width:96px"></th></tr></thead>
      <tbody>${rows}</tbody></table>`
      : `<div class="empty"><b>没有未核验的条目。</b><br>
        这个计数器只统计 <code>legacy:true</code> 且未确认的记录 —— 也就是从旧存档导入、还没有人看过的那批。
        当前空间的工作区条目都是整理流程自己写的（<code>observed</code>），不属于「未核验」。</div>`}
    <div class="empty" style="padding:10px 14px;font-size:11.5px">
      「看依赖」= 谁靠这条推出来的。共用证据的条目会列在 <code>suspected</code> 里，需要单独判断，
      系统不会因为「像」就替你改。
    </div>`;

  for (const b of document.querySelectorAll('button[data-preview]')) {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const p = await api(`spaces/${encodeURIComponent(S.space)}/workspace`, { action: 'preview', entryId: b.dataset.preview });
        showDialog(`依赖关系`, `<p>这条确认/修订时，下面这些会跟着变：</p>
          <ul><li>直接依赖（会一起改）：<b>${p.proven.length}</b> 条</li>
          <li>共用证据、需要单独判断：<b>${p.suspected.length}</b> 条</li></ul>
          <p style="font-size:11.5px;word-break:break-all">${p.suspected.slice(0, 8).map(esc).join('<br>') || '（没有共用证据的条目）'}</p>`,
          [{ label: '知道了' }]);
      } catch (e) { toast(e.message, true); } finally { b.disabled = false; }
    };
  }
}

// ── 恢复待复核 ──────────────────────────────────────────────────────────────
function renderRestored() {
  const list = S.summary?.restored || [];
  const rows = list.map((j) => `<tr>
      <td class="t"><span class="badge mono">${esc(j.type)}</span></td>
      <td class="date">${esc(j.status)}</td>
      <td class="date">${esc((j.createdAt || '').slice(0, 19))}</td>
      <td class="t">${esc(j.error?.message || '')}</td>
      <td class="date"><code>${esc(String(j.id).slice(0, 8))}</code></td>
    </tr>`).join('');
  $('#pane').innerHTML = list.length
    ? `<table><thead><tr><th style="width:130px">任务</th><th style="width:90px">状态</th>
        <th style="width:170px">创建时间</th><th>被拦下的原因</th><th style="width:80px">编号</th></tr></thead>
        <tbody>${rows}</tbody></table>
       <div class="empty" style="padding:10px 14px;font-size:11.5px">
         备份恢复时在跑的任务会被标成 <code>RESTORED_REVIEW_REQUIRED</code>：数据换了一批，旧任务的结果已经不可信。
          <b>本页不代你重跑</b> —— 确认数据没问题后，去对应页面重新提交任务。</div>`
    : `<div class="empty"><b>没有被恢复流程拦下的任务。</b><br>
        只有「备份恢复发生时正在排队或运行」的任务才会落到这里。数量为 0 是正常状态，不是页面没接上。</div>`;
}

// ── 写操作：先看后果，再落盘 ────────────────────────────────────────────────
const VERB = { confirm: '保留', ignore: '忽略', drop: '删除' };
const WORD = {
  confirm: '这些词会被标成常用词（移出待审池），之后不再提示。',
  ignore: '这些词只会从待审池移走，词表一个字都不动 —— 以后照样替换。',
  drop: '这些词会从注册表和待审池里一起摘掉，以后这串不再当人名替换。原文会保留在记忆里。'
};

async function run(action, list) {
  if (!list.length || S.busy) return;
  S.busy = true;
  try {
    if (action === 'drop') {
      const plan = await review({ action: 'drop', terms: list, dryRun: true });
      const blocked = plan.blocked || 0;
      const rows = plan.changes.map((c) => `<tr><td class="t">${esc(c.term)}</td>
          <td>${c.owners.length ? esc(c.owners.map((o) => o.name).join('、')) : (c.label ? '编号 ' + esc(c.label) : '只有词表')}</td>
          <td${c.blocked ? ' class="warnline"' : ''}>${esc(c.after)}</td></tr>`).join('');
      const note = blocked
        ? `<p class="warnline">其中 ${blocked} 个还在人物卡上，这批删不动。先取消勾选，或去
            <a href="/person.html?space=${encodeURIComponent(S.space)}" target="_blank" rel="noopener">曾用名</a> 页改绑/删除。</p>`
        : '<p>删除只动词表，记忆里的原文不动；以后这串会按未识别处理。</p>';
      showDialog(`删除 ${list.length} 个词`,
        `<p class="warnline">${esc(WORD.drop)}</p>
         <table><thead><tr><th>词</th><th>现在</th><th>改后</th></tr></thead><tbody>${rows}</tbody></table>${note}`,
        blocked
          ? [{ label: '知道了' }]
          : [{ label: '取消' }, { label: '确定删除', cls: 'danger', run: async () => {
            const r = await review({ action: 'drop', terms: list });
            afterWrite(`${r.changed} 个词已删除`);
          } }]);
    } else if (list.length > 8) {
      showDialog(`${VERB[action]} ${list.length} 个词`, `<p>${esc(WORD[action])}</p>
        <p style="font-size:11.5px">${list.slice(0, 12).map(esc).join('、')}${list.length > 12 ? ' …' : ''}</p>`,
        [{ label: '取消' }, { label: '确定' + VERB[action], cls: 'primary', run: async () => {
          const r = await review({ action, terms: list });
          afterWrite(`${r.changed} 个词已${VERB[action]}`);
        } }]);
    } else {
      const r = await review({ action, terms: list });
      afterWrite(`${r.changed} 个词已${VERB[action]}`);
    }
  } catch (e) {
    toast(e.message, true);
  } finally {
    S.busy = false;
  }
}

async function afterWrite(msg) {
  toast(msg);
  S.sel.clear();
  await loadSummary();
  await loadTab();
}

// ── 弹窗 ────────────────────────────────────────────────────────────────────
function showDialog(title, html, buttons) {
  $('#dialog').innerHTML = `<h3>${esc(title)}</h3>${html}
    <div class="acts">${buttons.map((b, i) => `<button type="button" data-i="${i}"${b.cls ? ' class="' + b.cls + '"' : ''}>${esc(b.label)}</button>`).join('')}</div>`;
  $('#modal').classList.add('on');
  const close = () => { $('#modal').classList.remove('on'); $('#dialog').innerHTML = ''; };
  for (const b of $('#dialog').querySelectorAll('.acts button')) {
    const spec = buttons[Number(b.dataset.i)];
    b.onclick = async () => {
      if (!spec.run) return close();
      b.disabled = true;
      try { await spec.run(); close(); } catch (e) { b.disabled = false; toast(e.message, true); }
    };
  }
}

// ── 载入 ────────────────────────────────────────────────────────────────────
async function loadSummary() {
  S.summary = await review({ action: 'summary' });
  renderCards(); renderTabs();
}

async function loadTab() {
  if (S.tab === 'pending') {
    const j = await review({ action: 'pending', q: S.q, filter: S.filter, layer: S.layer, order: S.order, offset: S.offset, limit: S.limit });
    S.items = j.items || []; S.total = j.total || 0;
    // 删完最后一页的词以后 offset 会越界，看起来像"队列空了"——退到最后一页。
    if (!S.items.length && S.total && S.offset >= S.total) {
      S.offset = Math.floor((S.total - 1) / S.limit) * S.limit;
      return loadTab();
    }
    renderPending();
  } else if (S.tab === 'entries') {
    const j = await review({ action: 'entries' });
    S.entries = j.items || [];
    renderEntries();
  } else {
    renderRestored();
  }
}

let urlApplied = false;

async function boot() {
  S.token = $('#token').value.trim();
  S.space = S.space || localStorage.getItem(LS_SPACE) || '';
  try { if (localStorage.getItem(LS_THEME) === 'light') document.documentElement.dataset.theme = 'light'; } catch { /* 无痕模式 */ }

  const urlSpace = new URLSearchParams(location.search).get('space');
  if (urlSpace) S.space = urlSpace;
  let spaces = [];
  try {
    spaces = Object.keys((await api('admin/spaces')).spaces || {});
  } catch (e) {
    if (e.status === 401 || e.status === 403) toast('需要管理凭据才能列出空间', true);
    if (S.space) spaces = [S.space];
  }
  // 不能无脑取第一个：两个号的实体在同一个服务里，选错空间审的是另一套词表。
  if (!S.space || (spaces.length && !spaces.includes(S.space))) {
    S.space = spaces[0] || S.space;
  }
  if (!S.space) { $('#pane').innerHTML = '<div class="empty">没有可用空间。</div>'; return; }
  localStorage.setItem(LS_SPACE, S.space);

  const sel = $('#space');
  sel.innerHTML = (spaces.length ? spaces : [S.space]).map((s) => `<option${s === S.space ? ' selected' : ''}>${esc(s)}</option>`).join('');
  sel.onchange = () => {
    S.space = sel.value;
    localStorage.setItem(LS_SPACE, S.space);
    S.sel.clear(); S.offset = 0; S.summary = null;
    history.replaceState(null, '', '?space=' + encodeURIComponent(S.space));
    boot().catch((e) => toast(e.message, true));
  };

  await loadSummary();
  await loadTab();

  if (!urlApplied) {
    urlApplied = true;
    const tab = new URLSearchParams(location.search).get('tab');
    if (['pending', 'entries', 'restored'].includes(tab) && tab !== S.tab) { S.tab = tab; renderTabs(); await loadTab(); }
  }
}

$('#token').value = localStorage.getItem(LS_TOKEN) || '';
$('#token').onchange = (e) => {
  localStorage.setItem(LS_TOKEN, e.target.value.trim());
  S.token = '';
  boot().catch((x) => toast(x.message, true));
};
$('#btn-reload').onclick = () => { S.sel.clear(); boot().catch((e) => toast(e.message, true)); };
for (const b of document.querySelectorAll('.tab')) {
  b.onclick = () => {
    S.tab = b.dataset.tab; S.sel.clear(); S.offset = 0;
    renderTabs();
    loadTab().catch((e) => toast(e.message, true));
  };
}

boot().catch((e) => {
  $('#pane').innerHTML = '<div class="empty">读不出来：' + esc(e.message) + '</div>';
  toast(e.message, true);
});
