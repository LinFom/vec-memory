#!/usr/bin/env node
// [by:WorkBuddy] 2026-12-02 — 短名前缀登记（P1）。
//
// ── 为什么需要这个 ──────────────────────────────────────────────────────
// QQ 群昵称常常是「短名（状态签名）」或「短名：签名」。entity 的 surface 里只登记了
// **整串昵称**，于是用户在对话里说「kj」「小东」「小南」时 normalizer 认不出 ——
// 问「你对示例小白兔有什么印象」能命中，是因为那个名字恰好短；换个人就问不出来。
//
// ── 判据 ────────────────────────────────────────────────────────────────
// 候选 = registry 里带 `：`/`（`/`(` 的 term，取第一个分隔符之前的部分。
// 分类（宁可少登记，也不要把普通词变成人名）：
//   already   前缀已是某实体的 displayName/surface           → 不动
//   conflict  前缀在当前库里对应 ≥2 个 label               → 必须人工裁决，不写
//   unsafe    单字 / 纯数字 / 纯符号 / 以标点开头 / 过长   → 不写
//   ok        唯一 label + 名字形态合格                     → 候选
//
// ── 用法 ────────────────────────────────────────────────────────────────
//   node tools/register-short-names.mjs --space standalone-data/spaces/qq-main
//   node tools/register-short-names.mjs --space ... --apply --api http://127.0.0.1:8091
//
// 默认 dryRun：只读三份文件，打表 + 写报告，不写任何东西。
// --apply 走服务的 `POST /api/v1/spaces/<sid>/entity-names {action:'add'}` ——
// 那是唯一会同时改 entities.json、同步 registry、重装词表的正路（见 worker.mjs:305 的注释）。
// 直接改 JSON 会让 registry 与 surface 打架：surface 命不中就掉回 registry 的历史编号。
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const spaceArg = String(arg('space', 'standalone-data/spaces/qq-main'));
const root = path.resolve(spaceArg);
const sid = String(arg('sid', path.basename(root)));
const explicitApi = arg('api', null);
const apply = argv.includes('--apply');
const include = String(arg('include', '') || '').split(',').map(s => s.trim()).filter(Boolean);
const exclude = new Set(String(arg('exclude', '') || '').split(',').map(s => s.trim()).filter(Boolean));

const mem = path.join(root, 'legacy', 'data', 'memory-vec');
const regFile = path.join(mem, 'normalizer', 'registry.json');
const entFile = path.join(root, 'input', 'entities.json');
for (const f of [regFile, entFile]) {
  if (!fs.existsSync(f)) {
    console.error(`找不到 ${f}`);
    process.exit(2);
  }
}
const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
const ents = JSON.parse(fs.readFileSync(entFile, 'utf8'));

// ── 已登记集合：displayName + surface，逐实体建「名字 → 声称者」 ─────────
const owners = new Map();
const labeled = [];
for (const e of ents) {
  const id = String(e.id || '');
  const label = String(e.label || '');
  const names = [e.displayName, ...(e.surfaces || [])].filter(Boolean).map(String);
  labeled.push({ id, label, names });
  for (const n of names) {
    if (!owners.has(n)) owners.set(n, new Set());
    owners.get(n).add(id);
  }
}
const idOfLabel = new Map();
const labelOfId = new Map();
// ⚠️ `input/entities.json` **没有 label 字段** —— 它只存 id/displayName/surfaces。
// 占位符是本机映射表算出来的，只能从 `normalizer/entities.json` 取（那份才有 id↔label）。
// 第一版拿 input 建表，结果 label→id 全是 undefined，apply 时按 entityId 分组会一个都发不出去。
const normEntFile = path.join(mem, 'normalizer', 'entities.json');
if (fs.existsSync(normEntFile)) {
  for (const e of JSON.parse(fs.readFileSync(normEntFile, 'utf8')).entities || []) {
    if (e.label && e.id) { idOfLabel.set(String(e.label), String(e.id)); labelOfId.set(String(e.id), String(e.label)); }
  }
}
// registry 里已经有的短条目 = 历史绑定。和名片前缀指向不同人时不能悄悄改绑：
// 实测 qq-secondary 里 `kj → P6821（小北，9.5 万次）`，而名片 `kj：练习…` 是 P9318。
const regLabel = new Map();
for (const r of reg.entries) if (r.term && r.label) regLabel.set(String(r.term), String(r.label));

// ── 候选：registry term → 第一个分隔符前的前缀 ────────────────────────
const SEP = /[:：（(]/;
const groups = new Map();
for (const r of reg.entries) {
  const term = String(r.term || '');
  const cut = term.search(SEP);
  if (cut <= 0) continue;
  if (cut === term.length - 1 && /[：（(]/.test(term[cut]) && term.length <= 3) continue; // `（x` 之类碎片
  const prefix = term.slice(0, cut).trim();
  if (!prefix || prefix === term) continue;
  if (!groups.has(prefix)) groups.set(prefix, { labels: new Map(), hit: 0, terms: [] });
  const g = groups.get(prefix);
  g.hit += Number(r.hitCount) || 0;
  if (g.terms.length < 4) g.terms.push(term);
  const label = String(r.label || '');
  g.labels.set(label, (g.labels.get(label) || 0) + 1);
}

// ── 形状判定 ────────────────────────────────────────────────────────────
const COMMON = new Set(['我', '你', '他', '她', '它', '我们', '你们', '大家', '有人', '某人',
  '这个', '那个', '什么', '怎么', '为什么', '就是', '不是', '可以', '现在', '今天', '明天',
  '昨天', '哈哈', '哈哈哈', '谁', '啥', '嗯', '哦', '啊', '好的', '谢谢',
  // 群里的通用称呼 / 系统占位：登记了就是把别人的每句话都记到一个人头上
  '帅哥', '美女', '小妹', '大哥', '老板', '主人', '管理员', '群主', '同伴主人',
  '未知账户', '匿名', '机器人', '游客', '访客', '文件传输助手']);
// 昵称被人写成「一句状态」：可靠信号只有疑问/感叹标点。
// 别拿「的」「呀」「~」当判据 —— 实测会误伤 `本地千问鱼的鱼主`、`最爱爱莉希雅呀`、`哦鲸鲸~`，
// 那三个都是真人外号，且第一个命中 8734 次。
const SENTENCE_TAIL = /[？?！!。]$/;
const SENTENCE_PART = /[？?！!]/;
function shape(prefix) {
  const cp = [...prefix];
  if (cp.length < 2) return '单字';
  if (cp.length > 12) return '过长';
  if (/^\d+$/.test(prefix)) return '纯数字';
  if (!/[\p{L}\p{N}]/u.test(prefix)) return '无文字';
  if (/[[【〔「『《]/.test(prefix)) return '装饰括号';
  if (!/^[\p{L}\p{N}]/u.test(prefix)) return '标点开头';
  if (COMMON.has(prefix)) return '通用词';
  const letters = cp.filter(c => /[\p{L}\p{N}]/u.test(c)).length;
  if (letters < 2) return `有效字仅 ${letters} 个`;
  if (SENTENCE_TAIL.test(prefix)) return '句子结尾';
  if (SENTENCE_PART.test(prefix) && cp.length >= 5) return '句子语气';
  return null;
}

const rows = [];
for (const [prefix, g] of groups) {
  if (include.length && !include.includes(prefix)) continue;
  if (exclude.has(prefix)) { rows.push({ prefix, kind: 'excluded', g }); continue; }
  if (owners.has(prefix)) { rows.push({ prefix, kind: 'already', g }); continue; }
  const bad = shape(prefix);
  if (bad) { rows.push({ prefix, kind: 'unsafe', why: bad, g }); continue; }
  const labels = [...g.labels.keys()].filter(Boolean);
  if (labels.length > 1) { rows.push({ prefix, kind: 'conflict', g }); continue; }
  if (!labels.length) { rows.push({ prefix, kind: 'nolabel', g }); continue; }
  const prev = regLabel.get(prefix);
  if (prev && prev === labels[0]) { rows.push({ prefix, kind: 'already', g, note: 'registry 已绑定同一人' }); continue; }
  if (prev && prev !== labels[0]) {
    rows.push({ prefix, kind: 'rebind', g, label: labels[0], entityId: idOfLabel.get(labels[0]) || null, prev });
    continue;
  }
  rows.push({ prefix, kind: 'ok', g, label: labels[0], entityId: idOfLabel.get(labels[0]) || null });
}

const byKind = k => rows.filter(r => r.kind === k).sort((a, b) => b.g.hit - a.g.hit);
const ok = byKind('ok');
// 分级只看"这个叫法有多常用"：≥1000 次说明它真被当成名字在正文里用过（humanize 后的 detail
// 里就是这个串），低于这个数是冷门昵称，登记价值有限但也没有坏处。
for (const r of ok) r.tier = r.g.hit >= 1000 ? 'A' : 'B';
const tierA = ok.filter(r => r.tier === 'A');
const tierB = ok.filter(r => r.tier === 'B');
console.log(`space=${sid}  entities=${ents.length}  registry=${reg.entries.length}`);
console.log(`候选前缀 ${groups.size} → ok ${ok.length}（A ${tierA.length} / B ${tierB.length}） / rebind ${byKind('rebind').length} / conflict ${byKind('conflict').length} / unsafe ${byKind('unsafe').length} / already ${byKind('already').length}\n`);

const fmt = r => `${String(r.g.hit).padStart(7)}  ${r.prefix.padEnd(16)} ${String(r.label || '').padEnd(8)} ${r.g.terms[0] || ''}`;
if (tierA.length) {
  console.log('=== A（≥1000 次，常用叫法 —— 建议登记）===');
  for (const r of tierA) console.log(fmt(r));
}
if (tierB.length) {
  console.log('\n=== B（<1000 次，冷门昵称 —— 可登记，价值一般）===');
  for (const r of tierB) console.log(fmt(r));
}
if (byKind('rebind').length) {
  console.log('\n=== rebind（registry 里已有旧绑定，指向另一个人 —— 须人工确认后才改）===');
  for (const r of byKind('rebind')) {
    console.log(`${String(r.g.hit).padStart(7)}  ${r.prefix.padEnd(16)} registry=${r.prev} → 名片=${r.label}  「${r.g.terms[0] || ''}」`);
  }
}
if (byKind('conflict').length) {
  console.log('\n=== conflict（同一前缀多个 label，须人工裁决）===');
  for (const r of byKind('conflict')) {
    console.log(`${String(r.g.hit).padStart(7)}  ${r.prefix.padEnd(16)} ${[...r.g.labels].map(([l, n]) => `${l}×${n}`).join(',')}`);
  }
}
if (byKind('unsafe').length) {
  console.log('\n=== unsafe（形状不合格，跳过）===');
  for (const r of byKind('unsafe')) console.log(`${String(r.g.hit).padStart(7)}  ${r.prefix.padEnd(16)} ${r.why}`);
}

// ── 报告 ────────────────────────────────────────────────────────────────
const reportFile = path.join('_scratch', `shortname-report-${sid}.md`);
const md = [
  `# 短名前缀登记清单 — ${sid}`,
  '',
  `- 生成时间：${new Date().toISOString()}`,
  `- entities=${ents.length}，registry=${reg.entries.length}，候选前缀 ${groups.size}`,
  `- ok=${ok.length}（A ${tierA.length} / B ${tierB.length}），rebind=${byKind('rebind').length}，conflict=${byKind('conflict').length}，unsafe=${byKind('unsafe').length}，already=${byKind('already').length}`,
  '',
  '## A（≥1000 次，常用叫法）',
  '',
  '| 前缀 | label | entityId | 累计命中 | 来源昵称 |',
  '| --- | --- | --- | --- | --- |',
  ...tierA.map(r => `| ${r.prefix} | ${r.label} | ${r.entityId || '?'} | ${r.g.hit} | ${(r.g.terms[0] || '').replace(/\|/g, '\\|')} |`),
  '',
  '## B（<1000 次，冷门昵称）',
  '',
  '| 前缀 | label | entityId | 累计命中 | 来源昵称 |',
  '| --- | --- | --- | --- | --- |',
  ...tierB.map(r => `| ${r.prefix} | ${r.label} | ${r.entityId || '?'} | ${r.g.hit} | ${(r.g.terms[0] || '').replace(/\|/g, '\\|')} |`),
  '',
  '## conflict',
  '',
  '| 前缀 | 各自 label | 累计命中 |',
  '| --- | --- | --- |',
  ...byKind('conflict').map(r => `| ${r.prefix} | ${[...r.g.labels].map(([l, n]) => `${l}×${n}`).join(' / ')} | ${r.g.hit} |`),
  '',
  '## rebind（registry 旧绑定指向另一个人）',
  '',
  '| 前缀 | 旧绑定 | 名片指向 | 累计命中 | 来源昵称 |',
  '| --- | --- | --- | --- | --- |',
  ...byKind('rebind').map(r => `| ${r.prefix} | ${r.prev} | ${r.label} | ${r.g.hit} | ${(r.g.terms[0] || '').replace(/\|/g, '\\|')} |`),
  '',
  '## unsafe',
  '',
  '| 前缀 | 原因 | 累计命中 |',
  '| --- | --- | --- |',
  ...byKind('unsafe').map(r => `| ${r.prefix} | ${r.why} | ${r.g.hit} |`),
  ''
].join('\n');
fs.mkdirSync('_scratch', { recursive: true });
fs.writeFileSync(reportFile, md, 'utf8');
console.log(`\n报告 → ${reportFile}`);

if (!apply) {
  console.log('\n(dryRun) 未写任何东西。确认清单后加 --apply --api http://127.0.0.1:<port>');
  process.exit(0);
}

// ── apply：按实体分组，走 entity-names ───────────────────────────────────
const api = String(explicitApi && explicitApi !== true ? explicitApi : 'http://127.0.0.1:8091').replace(/\/$/, '');
// rebind 默认不写：那是"把某人的名字从另一个人身上摘下来"，必须人看过清单再单独授权。
const allowRebind = argv.includes('--allow-rebind');
// 默认只写 A 档（≥1000 次）。B 档里混着大量「状态型昵称」（`已浪费310亿token（小鲸鱼切换形态中）`），
// 登记它们既不解决"叫不出名字"，还会让词表常驻一堆随昵称变化的串。要写就显式 --tier B|all。
const tierArg = String(arg('tier', 'A')).toLowerCase();
const writeOk = tierArg === 'all' ? ok : ok.filter(r => r.tier === tierArg.toUpperCase());
const writeRows = allowRebind ? [...writeOk, ...byKind('rebind')] : writeOk;
if (byKind('rebind').length && !allowRebind) {
  console.log(`\n(rebind ${byKind('rebind').length} 条未写入 —— 确认改绑会改掉谁的话之后，加 --allow-rebind)`)
}
const byEntity = new Map();
for (const r of writeRows) {
  if (!r.entityId) continue;
  if (!byEntity.has(r.entityId)) byEntity.set(r.entityId, []);
  byEntity.get(r.entityId).push(r.prefix);
}
if (!byEntity.size) {
  console.log('没有可写条目。');
  process.exit(0);
}

async function post(body) {
  const res = await fetch(`${api}/api/v1/spaces/${encodeURIComponent(sid)}/entity-names`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 下面按原文报错 */ }
  if (!res.ok || (json && json.ok === false)) {
    throw new Error(`${res.status} ${json ? (json.code || '') + ' ' + (json.error || '') : text.slice(0, 300)}`);
  }
  return json;
}

// 先 dryRun 一遍：只认「落到唯一实体、且 label 对得上」的条目。
const planned = [];
for (const [entityId, names] of byEntity) {
  const before = labelOfId.get(entityId) || null;
  let dry;
  try {
    dry = await post({ action: 'add', entityId, surfaces: names, dryRun: true });
  } catch (err) {
    console.log(`✗ ${entityId} dryRun 失败：${err.message}`);
    continue;
  }
  const good = (dry.changes || []).filter(c => c.resolve?.kind === 'entity' && c.resolve.label === before).map(c => c.surface);
  const bad = (dry.changes || []).filter(c => !(c.resolve?.kind === 'entity' && c.resolve.label === before));
  if (bad.length) console.log(`· ${entityId}(${before}) 剔除 ${bad.map(b => `${b.surface}[${b.resolve?.kind}]`).join(', ')}`);
  if (good.length) planned.push({ entityId, label: before, names: good });
}
console.log(`\n准备写入 ${planned.reduce((n, p) => n + p.names.length, 0)} 个名字 → ${planned.length} 个实体`);

let written = 0;
for (const p of planned) {
  // 单次接口上限 50；超了切开，保证每一刀都能独立成功/失败
  for (let i = 0; i < p.names.length; i += 50) {
    const chunk = p.names.slice(i, i + 50);
    try {
      const r = await post({ action: 'add', entityId: p.entityId, surfaces: chunk });
      written += chunk.length;
      const total = Array.isArray(r?.surfaces) ? ` (共 ${r.surfaces.length} 个名字)` : '';
      console.log(`✓ ${p.entityId}(${p.label}) +${chunk.length}：${chunk.join('、')}${total}`);
    } catch (err) {
      console.log(`✗ ${p.entityId}(${p.label}) 写入失败：${err.message}`);
    }
  }
}
console.log(`\n完成：写入 ${written} 个名字。`);
const after = JSON.parse(fs.readFileSync(entFile, 'utf8'));
const changed = after.filter(e => (e.surfaces || []).some(s => writeRows.some(r => r.prefix === s)));
console.log(`复读 entities.json：${changed.length} 个实体带上了新短名。`);
