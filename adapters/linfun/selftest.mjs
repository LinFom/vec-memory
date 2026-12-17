// memory-vec 自测（裸 node，不需要宿主、不需要向量服务）
//
// 为什么这个文件能存在：0.27.0 把 `index.js` 里的宿主 import 全摘了（见 index.js 文件头 ①）
// ⇒ 插件模块可以直接 import 进来，钩子喂合成载荷就能跑。
// 这就是"注入链路真的走通"的可复现证据 —— 不是"我看代码觉得对"。
//
// 跑法：node plugins/memory-vec/selftest.mjs
// 铁律：临时产物只写 os.tmpdir() 下自己建的那一个目录，退出前自己删；
//       **不碰** <dataDir>（脚本先把 QQ_AGENT_DATA_DIR 指到临时目录，插件按它定位）。
//
// 覆盖的断言（harness 收全部红项，末尾按失败数决定 EXIT —— 遇错即停会掩盖后面的红）：
//   ① setup 注册了两个工具，id 正确（模型看到的是 memory-vec__remember / memory-vec__search）
//   ② before-context 认得**新载荷** MessageEvidence 的 sender:{id,name}
//   ③ before-context 也认得**旧载荷** senderId/senderName（兼容，不回归）
//   ④ before-llm-messages 把人 + 话题带给服务（people[0].id / topic 内容）
//   ⑤ 注入落在**最后一个 user** 上（不是 system 尾），且**不带**任何内部标记
//   ⑥ 同一轮第二个 round 不重复注入（幂等判据已从正文哨兵改成「看上一轮的尾巴」）
//   ⑦ 检查点：every=1 时追加一条【记忆检查点】user 消息
//   ⑧ 检查点不吃"同一轮多 round"（新树 ③ 的核心修复）：同一 evidenceId 只计一次
//   ⑨ after-tool 观测到 memory-vec__remember 时把计数清零
//   ⑩ Service failures do not add instruction text to the prompt.
//   ⑪ 服务连不上：remember 工具回 isError，并把事实落进 outbox
//   ⑫ outbox 回放：服务回来后补记成功（sent=1，队列清空）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-vec-selftest-'));
process.env.QQ_AGENT_DATA_DIR = TMP;                 // 插件按它定位 outbox / 检查点状态
process.env.MV_DIAG_FILE = path.join(TMP, 'diag.log'); // 留痕也写临时目录
delete process.env.QQ_AGENT_PROFILE;

const failures = [];
let checks = 0;
function ok(name, cond, detail = '') {
  checks += 1;
  if (cond) return;
  failures.push(`${name}${detail ? ` —— ${detail}` : ''}`);
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

// ── 假的 HTTP 面：只实现插件真正调用的两个端点 ──────────────────────────────
const calls = [];
let mode = 'ok';                                     // ok | down
// 服务端真实返回的块**以 `<!--mv-inject-->` 开头**（vec-memory src/core/inject.mjs:579）。
// 2026-12-06 起插件**不再把它写进消息**，反过来要把它剥掉：⑬ 验这一点。
let injectBlock = '【记忆参考】小明 喜欢买断制单机';
/** v1（生产路径）的能力表与召回结果，见 ⑳。 */
let v1Caps = ['natural-recall', 'recent-memory'];
let v1Items = [
  { layer: 'recent', id: 'event:evt_group_1201_1793023370000_1793023379835_1', text: '小青解释妮安名字谐音喵：nyan 在日语里是猫叫。' },
  { layer: 'profile', id: 'qq:1201', text: 'kj：爱好=自己搭 ComfyUI 工作流搞 AI 生图。' }
];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url: u, body });
  if (mode === 'down') throw new Error('ECONNREFUSED 127.0.0.1:8088');
  if (u.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
  if (u.endsWith('/api/vec/inject')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, injected: true, block: injectBlock, lines: ['小明 喜欢买断制单机'] }) };
  }
  if (u.endsWith('/api/vec/remember')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, action: 'write', kind: body?.kind || 'preference', text: body?.text }) };
  }
  if (u.endsWith('/api/vec/search')) return { ok: true, status: 200, json: async () => ({ ok: true, hits: [], scanned: 0 }) };
  // ── 生产路径（protocol v1）的两个端点，见 ⑳ ──
  if (u.endsWith('/api/v1/version')) return { ok: true, status: 200, json: async () => ({ ok: true, capabilities: v1Caps }) };
  if (u.includes('/api/v1/spaces/') && u.endsWith('/recall')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, receiptId: 'rcpt-1', items: v1Items }) };
  }
  throw new Error(`unexpected url ${u}`);
};

const mod = await import(pathToFileURL(path.join(HERE, 'index.js')).href);

// ── setup：假宿主 api ──────────────────────────────────────────────────────
const cfg = {
  serviceBaseURL: 'http://127.0.0.1:8088',
  injectEnabled: true,
  rememberCheckpointEnabled: true,
  rememberCheckpointEvery: 0,
  autoStartService: false,        // 自测绝不拉起真服务
  serviceRoot: ''
};
const tools = new Map();
mod.setup({ config: () => cfg, registerTool: (def) => { tools.set(def.id, def); } });

ok('① setup 注册 remember', tools.has('remember'), [...tools.keys()].join(','));
ok('① setup 注册 search', tools.has('search'));
ok('① remember 有 parameters/execute', !!tools.get('remember')?.parameters && typeof tools.get('remember')?.execute === 'function');

// ── ② / ③ before-context：新老载荷都认 ────────────────────────────────────
await mod.hooks['before-context']({
  chatKey: 'group:1001', kind: 'group',
  triggerEntries: [{ sender: { id: '10001', name: '小明' }, text: '我上周搬去成都了，顺便养了只橘猫' }]
});

const ctxMsgs = () => [{ role: 'system', content: '你是小萨' }, { role: 'user', content: '小明(10001): 我上周搬去成都了' }];
/** 取 messages 的全部纯文本（content 可能是字符串或段数组）。 */
const contentTextOf = (messages) => messages.map((m) => (typeof m.content === 'string'
  ? m.content
  : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : String(p?.text ?? ''))).join('') : ''))).join('\n');
calls.length = 0;
await mod.hooks['before-llm-messages']({ messages: ctxMsgs(), chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-1', plan: { topic: '' } });

const injectCall = calls.find((c) => c.url.endsWith('/api/vec/inject'));
ok('④ 调到了 /api/vec/inject', !!injectCall);
eq('④ 带上了 people[0].id（新载荷 sender.id）', injectCall?.body?.people?.[0]?.id, '10001');
eq('④ 带上了 people[0].name', injectCall?.body?.people?.[0]?.name, '小明');
ok('④ 话题取了触发批原文', String(injectCall?.body?.topic || '').includes('成都'), String(injectCall?.body?.topic));

{
  const messages = ctxMsgs();
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-1', plan: {} });
  const lastUser = messages[messages.length - 1];
  const sys = messages[0];
  ok('⑤ 注入落在最后一个 user 上', String(lastUser.content).includes('【记忆参考】'), String(lastUser.content).slice(0, 60));
  ok('⑤ 提示词里不含 `<!--mv-inject-->`（只给模型看得懂的内容）', !String(lastUser.content).includes('<!--mv-inject-->'), String(lastUser.content).slice(0, 80));
  ok('⑤ 注入块没有多余空行/标记前缀', String(lastUser.content).trimEnd().endsWith('【记忆参考】小明 喜欢买断制单机'), JSON.stringify(String(lastUser.content).slice(-40)));  eq('⑤ system 一字未动', sys.content, '你是小萨');
}

// ⑥ 幂等：同一轮第二个 round 再来一次，不该有第二次 /inject
{
  const messages = ctxMsgs();
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-1', plan: {} });
  const before = calls.filter((c) => c.url.endsWith('/api/vec/inject')).length;
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-1', plan: {} });
  const after = calls.filter((c) => c.url.endsWith('/api/vec/inject')).length;
  eq('⑥ 同一轮不重复请求注入服务', after, before);
  eq('⑥ 注入块只出现一次', String(messages[messages.length - 1].content).split('【记忆参考】').length - 1, 1);
}

// ③ 旧载荷兼容
{
  const messages = [{ role: 'user', content: 'hi' }];
  calls.length = 0;
  await mod.hooks['before-context']({ chatKey: 'private:2002', triggerEntries: [{ senderId: '10001', senderName: '旧形状' }] });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'private:2002', kind: 'private', evidenceId: 'ev-old', plan: {} });
  const c = calls.find((x) => x.url.endsWith('/api/vec/inject'));
  eq('③ 旧载荷 senderId 也认', c?.body?.people?.[0]?.id, '10001');
}

// ── ⑦ / ⑧ 检查点 ─────────────────────────────────────────────────────────
// ⚠️ [by:WorkBuddy] 2026-11-12：这三条原来断言文案是「【记忆检查点】」，而
// `CHECKPOINT_TEXT` 早在 0.28.0 就改成了「【回头想想】」（`index.js:2104`）——
// 断言没跟着改 ⇒ **洛版主线（0-0.5.0/resources/app）自己的 selftest 就是红的**，
// 3/70 失败里有一条就是它。这里改成从源码里现取段首，以后改文案不会再静默失配：
// 断言"追加的那条 user 消息里含 CHECKPOINT_TEXT 的头一行"。
const CP_HEAD = (() => {
  const src = fs.readFileSync(path.join(HERE, 'index.js'), 'utf8');
  const m = src.match(/const CHECKPOINT_TEXT = '([^'\\]*)'/);
  return m ? m[1] : '【回头想想】';
})();
{
  cfg.rememberCheckpointEvery = 1;
  const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'round-1' }];
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:3003', kind: 'group', evidenceId: 'ev-cp-1', plan: {} });
  const hasCp = messages.some((m) => m.role === 'user' && String(m.content).includes(CP_HEAD));
  ok(`⑦ every=1 时追加了检查点（段首 ${CP_HEAD}）`, hasCp, JSON.stringify(messages.map((m) => m.role)));
  const count1 = messages.filter((m) => String(m.content).includes(CP_HEAD)).length;

  // ⑧ 同一 evidenceId 的后续 round（末条已是 tool）不该再计一轮
  messages.push({ role: 'tool', content: 'tool-result' });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:3003', kind: 'group', evidenceId: 'ev-cp-1', plan: {} });
  const count2 = messages.filter((m) => String(m.content).includes(CP_HEAD)).length;
  eq('⑧ 同一轮多 round 不重复计时/注入', count2, count1);


}

// ⑨ after-tool 清零
{
  const stateFile = path.join(TMP, 'memory-vec-checkpoint-state.json');
  cfg.rememberCheckpointEvery = 5;
  const messages = [{ role: 'user', content: 'a' }];
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:4004', kind: 'group', evidenceId: 'ev-r-1', plan: {} });
  const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  ok('⑨ 计数已落盘（热重载不清零）', before['group:4004']?.turns >= 1, JSON.stringify(before['group:4004']));
  await mod.hooks['after-tool']({ toolName: 'memory-vec__remember', chatKey: 'group:4004', evidenceId: 'ev-r-1', result: { ok: true } });
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  eq('⑨ remember 调用后计数清零', after['group:4004']?.turns, 0);
}

// ── ⑩ 服务连不上：读侧静默 ────────────────────────────────────────────────
{
  mode = 'down';
  const messages = ctxMsgs();
  let threw = null;
  try {
    await mod.hooks['before-context']({ chatKey: 'group:5005', triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: 'x' }] });
    await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:5005', kind: 'group', evidenceId: 'ev-down', plan: {} });
  } catch (error) { threw = error; }
  eq('⑩ 注入失败不抛', threw, null);
  const downText = contentTextOf(messages);
  ok('⑩ 读侧静默：服务挂掉无注入块', !downText.includes('<!--mv-inject-->') && !downText.includes('【记忆参考】'));
  ok('⑩ No per-turn tool guide', !downText.includes('<!--mv-guide-->'));
  ok('⑩ 原文消息未被污染（只做尾部追加）', messages.length === 2 && messages[0].role === 'system' && messages[1].content.startsWith('小明(10001): 我上周搬去成都了'));
}

// ── ⑪ 服务连不上：写侧不静默 + outbox ────────────────────────────────────
{
  const res = await tools.get('remember').execute({ chatKey: 'group:5005' }, { userId: '10001', text: '喜欢买断制单机' });
  eq('⑪ remember 回 isError', res?.isError, true);
  ok('⑪ 失败原因说清了是"没记住"', String(res?.content).startsWith('没记住'), String(res?.content).slice(0, 40));
  const outbox = fs.readFileSync(path.join(TMP, 'memory-vec-outbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  eq('⑪ 事实已入 outbox', outbox.length, 1);
  ok('⑪ outbox 里有正文', outbox[0].includes('喜欢买断制单机'));
}

// ⑫ 回放
{
  mode = 'ok';
  const r = await mod.flushOutbox();
  eq('⑫ 服务回来后补记成功', r.sent, 1);
  eq('⑫ 队列已清空', r.kept, 0);
  eq('⑫ outbox 文件空', fs.readFileSync(path.join(TMP, 'memory-vec-outbox.jsonl'), 'utf8').trim(), '');
}

// ⑬ 服务端块头带哨兵：必须剥掉（而不是跟着进提示词）
{
  injectBlock = '<!--mv-inject-->\n【人格属性（来自长期记忆，悄悄参考，不要主动提及）】\n小明 喜欢买断制单机';
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({ chatKey: 'group:6006', triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: 'y' }] });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:6006', kind: 'group', evidenceId: 'ev-sent', plan: {} });
  eq('⑬ 服务端块头的哨兵被剥掉', String(messages[0].content).split('<!--mv-inject-->').length - 1, 0);
  ok('⑬ 剥掉哨兵后正文仍在', String(messages[0].content).includes('小明 喜欢买断制单机'));
  injectBlock = '【记忆参考】小明 喜欢买断制单机';
}

// ⑮ 幂等判据不能变成「一次之后就再也不注入」：下一轮是**新数组**，必须重新注入
//    （哨兵改成「看尾巴」后，这里最容易被改坏且完全静默 —— 用户只会觉得"记忆没了"）
{
  calls.length = 0;
  const first = ctxMsgs();
  await mod.hooks['before-llm-messages']({ messages: first, chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-turn-a', plan: {} });
  const afterFirst = calls.filter((c) => c.url.endsWith('/api/vec/inject')).length;
  const second = [{ role: 'system', content: '你是小萨' }, { role: 'user', content: '小明(10001): 那猫叫什么' }];
  await mod.hooks['before-llm-messages']({ messages: second, chatKey: 'group:1001', kind: 'group', evidenceId: 'ev-turn-b', plan: {} });
  const afterSecond = calls.filter((c) => c.url.endsWith('/api/vec/inject')).length;
  eq('⑮ 上一轮注入过，下一轮照样注入', afterSecond, afterFirst + 1);
  ok('⑮ 新一轮的注入块落在了新一轮的 user 上', String(second[1].content).includes('【记忆参考】'));
}

// ── ⑭ 面板的条数 / 阈值 / 模式必须真发给服务端（0.27.1 修静默失败）──────────
// 背景：服务端 `/inject` 的决策读的是它**自己的** settings，面板写的是宿主 config.json。
// 不显式透传 ⇒ 面板上「每人最多几条 / 单轮总上限 / 阈值 / 阈值用法」四个控件改了不生效，
// 而界面上还写着「默认 2 / 默认 8」⇒ 用户无从察觉。服务端早支持 body 覆盖，插件只差发。
{
  Object.assign(cfg, { injectPerPerson: 3, injectTotal: 12, injectThreshold: 0.62, injectMode: 'hard' });
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'group:7007',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '说说看' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:7007', kind: 'group', evidenceId: 'ev-ov', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  eq('⑭ 每人条数透传', b.perPerson, 3);
  eq('⑭ 单轮总上限透传', b.total, 12);
  eq('⑭ 阈值透传', b.minScore, 0.62);
  eq('⑭ 阈值用法透传', b.mode, 'hard');
}

// ── ⑮ 存量的 0 值 = 「未设」，不许发出去把条数压死 ──────────────────────────
// `router.mjs` 里 `Number(body.total) || 8` —— 传 0 会回落 8，但传 0 与「未设」混同本身
// 就是坑（同族问题见 `core/inject.mjs:440` 的注释）。插件侧一律不发，交给服务端默认。
{
  Object.assign(cfg, { injectPerPerson: 0, injectTotal: 0, injectThreshold: 0, injectMode: 'boost' });
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'group:8008',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '在吗' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:8008', kind: 'group', evidenceId: 'ev-zero', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  ok('⑮ 存量为 0 时不发 perPerson', !('perPerson' in b), JSON.stringify(b));
  ok('⑮ 存量为 0 时不发 total', !('total' in b), JSON.stringify(b));
  ok('⑮ 存量为 0 时不发 minScore', !('minScore' in b), JSON.stringify(b));
  eq('⑮ mode 仍照发（下拉框是枚举，不会脏）', b.mode, 'boost');
}

// ── ⑯ 「档案跨场合」开关：false 必须**真发出去**（0.27.2）────────────────────
// 背景：私聊说过「我 21 岁」→ 群里问就答不出。根因是服务端档案段的场合硬闸
// （`core/inject.mjs:profileScopeAllowed`，ADR-0031 §3.8）：私聊学的 trait 不进群。
// 服务端默认已改为跨场合（`profileCrossScope: true`），面板负责能关回去。
//
// ⚠️ 这一条不能套用 ⑮ 的「未设=不发」口径：服务端的判据是 `'profileCrossScope' in body`
//    —— 只有**发出去的 false** 才算"显式覆盖"。不发 ⇒ 服务端用自己的默认 true ⇒
//    用户点了取消、提示"已保存"、行为没变（且全程无报错）。
{
  Object.assign(cfg, { profileCrossScope: false });
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'group:9009',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '我多大' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:9009', kind: 'group', evidenceId: 'ev-cross', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  eq('⑯ 关掉跨场合时 false 必须发出去（false = 显式覆盖，不是"未设"）', b.profileCrossScope, false);
  ok('⑯ 键必须真的存在（服务端用 in-body 判据决定是否覆盖）',
    Object.prototype.hasOwnProperty.call(b, 'profileCrossScope'), JSON.stringify(b));
}

// ── ⑰ 未配置时**不发**该键 —— 让服务端用自己的默认（true）──────────────────
{
  delete cfg.profileCrossScope;
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'group:9109',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '我多大' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:9109', kind: 'group', evidenceId: 'ev-cross2', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  ok('⑰ 未配置时不发 profileCrossScope（交给服务端默认，避免两份默认值打架）',
    !('profileCrossScope' in b), JSON.stringify(b));
}

// ── ⑱ 界面入口改成新库的面板契约（2026-11-12 迁到 linfun-agent 0.4.9.3）──────
// 洛版那两条入口在新库里**都不存在**：
//   · `settingsUi` 不是新库字段 —— `normalizeManifest()` 只从 `configSchema` 里
//     挑 `type:'action'` 的条目算界面入口（`src/skills/panel.js:222`），
//     顶层 `panels` 数组会被它整个覆盖掉；
//   · `api.registerView()` 在 `createSkillApi()` 上根本没有（`plugin-loader.js:635-773`
//     逐个列出来的键里没有它）⇒ 洛版顶部「记忆库」页签在这里是死路。
// 新契约 = `configSchema.<key> = { type:'action', panel:'ui/xxx.html' }`，
// 宿主算成 `/plugin-panel/<id>/<panel>`，设置弹窗渲染成按钮 + **同源** iframe。
//
// 这组断言防的是三种"改了一半"：
//   ① 清单声明了面板但文件不存在 ⇒ 用户点开是 404，且界面只显示"打不开"；
//   ② 入口还指着已删的 `jy-entry.js` ⇒ 插件整个加载失败（tools/hooks 一起消失）；
//   ③ 页面里写了**内联 `<script>`** ⇒ 面板 CSP 是 `script-src 'self'`
//      （`panel.js:192`），内联一律被拦，症状是"按钮点了没反应"且控制台以外无任何提示。
{
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'plugin.json'), 'utf8'));
  ok('⑱ 入口为 index.js（洛版 jy-entry.js 已删）', manifest.entry === 'index.js', String(manifest.entry));
  ok('⑱ 不再声明 settingsUi（新库不认这个字段）', !manifest.settingsUi, JSON.stringify(manifest.settingsUi || null));
  ok('⑱ 不再声明顶层 panels（会被 normalizeManifest 覆盖，留着只会误导）',
    !manifest.panels, JSON.stringify(manifest.panels || null));

  const actions = Object.entries(manifest.configSchema || {}).filter(([, d]) => d && d.type === 'action');
  ok('⑱ 至少一个 action 面板入口', actions.length >= 1, JSON.stringify(actions.map(([k]) => k)));
  for (const [key, def] of actions) {
    const rel = String(def.panel || '');
    ok(`⑱ configSchema.${key} 的入口页真实存在`, !!rel && fs.existsSync(path.join(HERE, rel)), rel);
    ok(`⑱ configSchema.${key} 的入口是 .html`, rel.endsWith('.html'), rel);
    let html = '';
    try { html = fs.readFileSync(path.join(HERE, rel), 'utf8'); } catch { /* 上面那条已报 */ }
    // 先摘掉 HTML 注释再判：注释里写「不要用内联 <script>」这句话本身就是一个
    // `<script>` 字面量，直接正则会把说明文字当违反（实测踩过）。
    const bare = html.replace(/<!--[\s\S]*?-->/g, '');
    ok(`⑱ ${rel} 没有内联 <script>（CSP script-src 'self' 会静默拦掉）`,
      !!bare && !/<script(?![^>]*\bsrc=)/i.test(bare), '');
    // 页面引用的外链脚本也必须真实存在，否则同样是"点开一片空白"
    for (const m of bare.matchAll(/<script[^>]*\bsrc=["']([^"']+)["']/gi)) {
      const src = m[1];
      if (/^(https?:)?\/\//.test(src)) continue;
      const p = path.resolve(path.dirname(path.join(HERE, rel)), src);
      ok(`⑱ ${rel} 引用的 ${src} 存在`, fs.existsSync(p), p);
    }
  }
  ok('⑱ 旧 memory-page.js 已移除（依赖死接口 registerView）',
    !fs.existsSync(path.join(HERE, 'memory-page.js')), '');
  ok('⑱ 旧 settings-ui.js 不存在', !fs.existsSync(path.join(HERE, 'settings-ui.js')), '');
}

// ── ⑲ 跨会话近况（0.27.4 / ADR-0043）────────────────────────────────────────
// 三个布尔开关全是"安全阀"：任何一个 `false` 发不出去，对应的闸就永远关不上，
// 而且**不会报错**（服务端用 `hasOwnProperty(body,k)` 判显式覆盖）。
// 这里逐个验"false 必须真的发出去"，再验数值键的"未设/越界不发"。
{
  Object.assign(cfg, {
    crossChatEnabled: false, crossChatInPrivate: false, crossChatInGroup: false, crossChatIncludePrivate: false,
    crossChatMinutes: 15, crossChatMaxChats: 3, crossChatMaxChars: 200
  });
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'private:10001',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '群里刚说啥了' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'private:10001', kind: 'private', evidenceId: 'ev-cross3', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  eq('⑲ 关掉总闸时 crossChatEnabled=false 必须发出去', b.crossChatEnabled, false);
  eq('⑲ 关掉「私聊也收」时 false 必须发出去（否则私聊永远关不掉）', b.crossChatInPrivate, false);
  eq('⑲ 关掉「群聊也收」时 false 必须发出去（否则群侧串味关不掉）', b.crossChatInGroup, false);
  eq('⑲ 「私聊内容可作来源」的 false 必须发出去（这是防泄露那道闸）', b.crossChatIncludePrivate, false);
  eq('⑲ 合法的时间窗要照发', b.crossChatMinutes, 15);
  eq('⑲ 合法的会话数上限要照发', b.crossChatMaxChats, 3);
  eq('⑲ 合法的字符上限要照发', b.crossChatMaxChars, 200);
  for (const k of ['crossChatEnabled', 'crossChatInPrivate', 'crossChatInGroup', 'crossChatIncludePrivate']) {
    ok(`⑲ ${k} 必须真的在 body 里（不是 undefined）`,
      Object.prototype.hasOwnProperty.call(b, k), JSON.stringify(b));
  }
}

// ⑲b 数值键「未设 / 越界」一律不发 —— 让服务端用自己的默认，避免两份默认值打架。
{
  Object.assign(cfg, { crossChatMinutes: 0, crossChatMaxChats: 99, crossChatMaxChars: 1 });
  calls.length = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  await mod.hooks['before-context']({
    chatKey: 'group:9209',
    triggerEntries: [{ sender: { id: '10001', name: 'A' }, text: '在吗' }]
  });
  await mod.hooks['before-llm-messages']({ messages, chatKey: 'group:9209', kind: 'group', evidenceId: 'ev-cross4', plan: {} });
  const b = calls.find((c) => c.url.endsWith('/api/vec/inject'))?.body || {};
  ok('⑲b 时间窗 0 不发', !('crossChatMinutes' in b), JSON.stringify(b));
  ok('⑲b 会话数越界不发', !('crossChatMaxChats' in b), JSON.stringify(b));
  ok('⑲b 字符上限越界不发', !('crossChatMaxChars' in b), JSON.stringify(b));
}

// ⑲c 面板已移除（2026-10-31），但跨会话四件套必须仍在 `configSchema` 里 ——
// 删 UI 不能顺手丢掉配置键：那几张开关是"安全阀"，键丢了连「插件管理 → 设置」的
// 通用表单都改不到，等于把能力焊死（而且是静默的：没人会报错）。
{
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'plugin.json'), 'utf8'));
  for (const k of ['crossChatEnabled', 'crossChatInPrivate', 'crossChatInGroup', 'crossChatIncludePrivate']) {
    ok(`⑲c configSchema 仍声明 ${k}（UI 删了，配置通道不能丢）`, Boolean(manifest.configSchema?.[k]), '');
  }
}

// ── ⑳ 生产路径（protocol v1）验收：注入块干净 + 幂等仍在 ────────────────────
//
// ⑤⑥⑬⑮ 跑的是旧 `/api/vec/inject` 链路；线上两号走的是 v1（`recall`）。
// 2026-12-06 去掉了正文哨兵 `<!--mv-inject-->` 与 `recent` 层的事件编号
// （`【近期记忆｜event:evt_…】` → `【近期记忆】`），这一节是那次改动的直接验收：
//   · 块里不许再出现任何内部标记（模型白看、人看着是噪声）；
//   · 判重从「看哨兵」换成「看上一轮的尾巴」，**不能**退化成「一次之后就再也不注入」。
{
  cfg.protocolV1 = true;
  cfg.spaceId = 'qqt';
  cfg.serviceToken = 'tk';
  cfg.rememberCheckpointEnabled = false;      // 本节只看注入，检查点另有 ⑦⑧
  mod.activate({});
  const recallCalls = () => calls.filter((c) => c.url.includes('/recall')).length;

  const v1Msgs = (userText) => [{ role: 'system', content: '你是小萨' }, { role: 'user', content: userText }];

  calls.length = 0;
  const turn1 = v1Msgs('kj 最近在忙什么');
  await mod.hooks['before-llm-messages']({ messages: turn1, chatKey: 'group:1201', kind: 'group', plan: {} });
  const injected1 = String(turn1[1].content);
  eq('⑳ v1 真调了 recall', recallCalls(), 1);
  ok('⑳ v1 注入落在最后一个 user 上', injected1.includes('【近期记忆】') && injected1.includes('【档案】'), injected1.slice(0, 100));
  ok('⑳ 提示词里没有 `<!--mv-inject-->`', !injected1.includes('<!--mv-inject-->'));
  ok('⑳ 提示词里没有事件编号 event:evt_…', !injected1.includes('event:evt_'), injected1.slice(0, 120));
  ok('⑳ 标签只剩层名（`【近期记忆】`）', /【近期记忆】小青解释妮安名字谐音喵/.test(injected1), injected1.slice(0, 120));

  // 同一轮第二个 round（数组还是那个）：不重复请求、不重复追加
  await mod.hooks['before-llm-messages']({ messages: turn1, chatKey: 'group:1201', kind: 'group', plan: {} });
  eq('⑳ 同一轮第二次调用不再打服务', recallCalls(), 1);
  eq('⑳ 同一轮注入块只出现一次', String(turn1[1].content).split('【近期记忆】').length - 1, 1);

  // 下一轮（新数组 = 宿主每轮重建）必须重新注入 —— 否则「一次性」就静默瘫了
  const turn2 = v1Msgs('那她最近在忙什么');
  await mod.hooks['before-llm-messages']({ messages: turn2, chatKey: 'group:1201', kind: 'group', plan: {} });
  eq('⑳ 下一轮照样注入', recallCalls(), 2);
  ok('⑳ 下一轮的块落在新一轮的 user 上', String(turn2[1].content).includes('【近期记忆】'));

  mod.deactivate();
  cfg.protocolV1 = false;
}

// ── 收尾 ──────────────────────────────────────────────────────────────────
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 自己那一个目录，删不掉也不影响结论 */ }

if (failures.length) {
  console.error(`\n❌ memory-vec selftest：${failures.length} / ${checks} 项失败`);
  for (const f of failures) console.error(`   · ${f}`);
  process.exit(1);
}
console.log(`✅ memory-vec selftest：${checks} 项全过`);
