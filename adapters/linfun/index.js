import { continuityTool, recordChange } from './continuity.mjs';
import { recallContext } from './recall-context.mjs';
import { experienceTool, automaticExperience, verifiedExperience } from './experience.mjs';
import { registerStandaloneAgent, standaloneStartArgs } from './service-start.mjs?v=agent-owners-20261121';
import { createProtocolBridge, messageOf, scopeOf } from './protocol-v1.mjs?v=fact-retry-20261122';
import { createHash, randomUUID } from 'node:crypto';
// memory-vec — QQ-Agent 适配层入口（**新树 `refactor/` 版** · 0.32.2）
//
// ── 这一层是什么 ───────────────────────────────────────────────────────────
// 一个**薄适配层**：不含任何向量库代码，只持有一个地址（设置里的 `serviceBaseURL`，
// 默认 `http://127.0.0.1:8088`）。数据面是外接的独立服务（vec-memory 仓），库数据归仓。
// 服务没起/超时/关闭 ⇒ 注入与检索一律静默跳过，绝不影响回复。
//
// ── 0.27.0：从「整合版」搬到「新树 refactor/」，三个实质变化 ─────────────────
//
// ① **零宿主 import**（这条最要紧）
//    旧版靠 `import { getConfig } from '../../src/config.js'` 与
//    `import { isSkillEnabledInConfig } from '../../src/skills/config.js'` 读配置。
//    新树的配置在 `refactor/core/config-store/`、技能开关在
//    `refactor/modules/extensions/skills/` —— 插件去摸这些内部文件，等于把宿主
//    目录结构写成硬依赖（宿主一重构就 `ERR_MODULE_NOT_FOUND`，而且报错发生在
//    **加载期**：整个插件带工具一起消失）。
//    ⇒ 改为 setup(api) 时捕获宿主的**契约出口** `api.config()`
//      （`modules/extensions/plugin-loader.js` 的 `config: () => skillManager.settingsOf(id)`；
//       它已经把 plugin.json 的 `settings` 默认值与 `<dataDir>/config.json` 里的
//       `skills['memory-vec']` 合并好）。
//    额外收益：去掉宿主 import 之后**本文件能在裸 node 里直接 import** ⇒
//    `selftest.mjs` 可以真跑钩子（喂合成 messages、断言注入位置），不用起宿主。
//    ⚠️ 「插件是否启用」不再由本文件判断：新树 `skillManager.isActive()` 先查
//      isLoaded/isEnabled 再看 available()（`skills/manager.js:207-218`）。旧版
//      `available()` 里那句 `isSkillEnabledInConfig` 在新树是**第二道闸**，
//      留着只会让"停用"出现两种口径 ⇒ 已删除，available() 只回答"插件自己"。
//
// ② **钩子载荷换了形状**（这次适配的核心，逐条写清；旧载荷 → 新载荷）
//    · `before-context`：`{ triggerEntries, chatKey, kind, senderId, evidence }`
//      （调用点 `modules/orchestrator/index.js:4084`）。
//      `triggerEntries` 现在是 **MessageEvidence**（`contracts/index.js:151`），
//      说话人在 `sender:{id,name}`，**不再有** `senderId`/`senderName`
//      ⇒ 本文件用 `personOf()` 两种都认（老钩子载荷仍可跑，便于对照）。
//      另外它拿不到 `session`：旧版用 `session.id` 当 pendingTrigger 的键（同群
//      并发多轮要分开），新树**同群互斥**（`refactor/README.md` §3.8）⇒ 用 chatKey。
//    · `before-llm-messages`：`{ messages, chatKey, kind, plan, evidenceId }`
//      （调用点 `modules/orchestrator/compose.js:3803`，**每轮**都调，所以要幂等）。
//      仍然递的是**真数组**（`messages`），可就地改 —— 这是注入的落点。
//      **没有 session** ⇒ 旧版那句 `syncSessionRecord()`（把注入后的 messages 回写
//      会话存档，好让控制台看见真正发出去的那份）在新树里**不需要也不该做**：
//      新树在 llm 调用边界上有一层 `apps/server/ui-preview.js`，它抄的就是钩子改完
//      之后的入参（装配在 `apps/server/assembly.js:1598`）。再写一份 = 两个真相源。
//    · `after-tool`：`{ toolName, result, chatKey, evidenceId, ... }`
//      （调用点 `compose.js:4563`）。`result` 的形状也变了：M10 的行是
//      `{ ok, state, error, data }`，**没有 `isError`** ⇒ 诊断里两种都读。
//
// ③ **写侧检查点按"轮"计数改用 `evidenceId` 判重**
//    旧版靠「末条 role === 'user'」判轮首。新树的 compose 在**同一轮内**还会往
//    末尾追加收尾轮（`compose.js:3736` 的 queueCloseout）与末三轮提醒
//    （`compose.js:3786`）—— 它们的末条也是 user ⇒ 旧判据会把一轮数成两三轮，
//    节律整个偏快。新钩子给了 `evidenceId`（compose 的入参，一轮内恒定，
//    `orchestrator/index.js:4680` 的 `evidenceId: primary.id`）⇒ 同一 evidenceId
//    只计一次；没有 evidenceId 时才退回旧判据（防御，不指望走到）。
//
// ── 不变的部分（照搬，别动）────────────────────────────────────────────────
//   ① 两个模型可调工具：写侧 `remember`（0.12.0）、读侧 `search`（0.13.0）；
//   ② 报告自身可用性；`providers` 占位（让"插件没提供任何 providers/hooks"的告警闭嘴）；
//   ③ `before-context` 收本轮触发批（在场的人 + 话题）→ `before-llm-messages` 注入
//      人格属性句（M2，ADR-0009）；
//   ④ 服务缺席时写侧 outbox 暂存 + 自动拉起数据面服务 + 记忆检查点节律。
//
// ── 为什么 available() 不去探测 8088 ──────────────────────────────────────
// 宿主是**同步**调用这个函数的（`skillManager.isAvailable()` 没有 await），而探测要
// 走网络 ⇒ 同步做不到，硬做只能引入"过期缓存"这种会骗人的状态。职责切开：
// 本函数只说"**插件自己**能不能用"；服务在不在由面板自己判断并给出可操作提示
// （`settings-ui.js` 的 `req()`）。这就是"服务缺席 ⇒ 优雅降级"的落点。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const PLUGIN_ID = 'memory-vec';
/** 插件目录（`<ROOT>/plugins/memory-vec`）。 */
// ⚠️ 必须走 `fileURLToPath`：本仓路径含中文，`new URL(x).pathname` 会把它
//    percent-encode 成 `%E6%95%B4...`，据此拼出的目录**根本不存在**（实测踩过）。
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * 配置读取器。**由 setup(api) 注入**（见文件头 ①）。
 *
 * 为什么不写成 `const readConfig = api.config`：模块级 `hooks` 是**模块导出**，
 * 拿不到 setup 的入参 ⇒ 只能在这里留一个可被 setup 替换的间接层。
 * 默认返回空对象 = "宿主还没接上" ⇒ 各开关走代码里的默认值（注入开、检查点开），
 * 与旧版 `getConfig()` 读不到时的行为一致。
 */
let configReader = () => ({});

/**
 * [by:WorkBuddy] 2026-11-12 · setup(api) 的引用。
 *
 * 原来 setup 里的 `api` 是函数局部变量，模块级拿不到 —— 而**面板要的数据只能经
 * `api.storage` 送出去**（`skills/panel.js` 的 `@data` 段：面板 fetch
 * `../@data/storage.json` 是唯一被 CSP 放行的动态数据通道，`connect-src 'self'`
 * 连 `127.0.0.1:8088` 都打不到）。状态快照的定时器在 activate 里，只能靠这个引用。
 */
let hostApi = null;

function mvCfg() {
  try {
    const v = configReader();
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

let v1Bridge = null;
let v1Timer = null;
let v1Store = null;
const v1TriggerEvidence = new Map();

/**
 * [by:WorkBuddy] 2026-11-12 · 宿主上下文寄存处（linfun-agent 0.4.9.3 适配）
 *
 * 上游新库的 `skillManager.activate(st.id)` **一个参数都不传**（`app.js:1941`），
 * 走开关路径时给的 `skillRuntimeContext()`（`routes/_shared.js:98`）也只有
 * `{skills,toolsCfg,visionEnabled,searchEnabled,runtimeContext}` —— **没有 store、
 * 没有 onebot、没有 dataDir**。洛版 refactor 树的 activate 是给 ctx 的，这里不是。
 *
 * 所以 store / onebot 只能在**钩子里现捕**（宿主确实给）：
 *   · `before-context` 载荷带 `store`（`orchestrator.js:1746`）
 *   · `onMessage` 载荷带 `store` + `onebot`（`app.js:752-754`）
 * 之后靠 `liveStore` 代理转发给协议桥 —— 桥内部 `store.listChats()` / `store.recent()`
 * 照常调，`protocol-v1.mjs` 一个字都不用改。
 *
 * ⚠️ 为什么必须捕到 store：`resolveV1Evidence()` 靠 `store.recent(chat)` 把模型给的
 * 消息编号核回真实用户原话。拿不到 store ⇒ 返回值恒为空数组 ⇒ **`remember` 永远
 * 报「还没有可核对的用户原话」**，而这条失败信息看起来像模型没给证据，实则插件
 * 根本读不到会话 —— 整个写侧静默瘫掉且指向完全错误的方向。
 */
const hostCtx = { store: null, onebot: null };

/** 转发用的活体 store：桥在 activate 期就把引用捕获了，只能给它一个恒定的壳。 */
const liveStore = {
  listChats: (...args) => hostCtx.store?.listChats?.(...args) ?? [],
  recent: (...args) => hostCtx.store?.recent?.(...args) ?? []
};

/** 钩子里捡到的宿主上下文，有就存、没有就留上一次（热重载后也能立刻接上）。 */
function adoptHost(next = {}) {
  try {
    if (next.store && typeof next.store.listChats === 'function') hostCtx.store = next.store;
    if (next.onebot && typeof next.onebot === 'object') hostCtx.onebot = next.onebot;
  } catch { /* 上下文捕获失败只影响同步，不影响回复 */ }
}

function protocolV1() { return mvCfg().protocolV1 === true; }
export const providers = {
  'memory.verified-experience': (ref) => verifiedExperience(v1Bridge, mvCfg(), ref),
  'memory.vec': () => ({
    ok: true,
    sync: v1Bridge?.status() ?? null,
    hint: '向量记忆库：面板在「设置 → 向量记忆库」。数据面是外接的独立服务'
      + '（从 vec-memory 仓的「启动-向量记忆库服务.bat」启动，地址见设置里的 serviceBaseURL）。'
      + '服务没起时面板会提示，不会显示空表。'
  }),

  /**
   * [by:WorkBuddy] 2026-11-12 · 宿主的 `memory_search` 工具靠这个名字取数据。
   *
   * 由来：宿主 `skills/memory-recall/` 本身零实现（138 行，只把参数转发给
   * `api.capability`）。原来这个能力的唯一提供者是自带的 `mem-layered`，
   * 而本项目已决定「memory-vec 独大、mem-layered 停用」⇒ 不补这一条，
   * 模型就再也搜不了长期记忆（工具会变成「缺少能力 memory.search」）。
   *
   * 与写侧的差别：这里是**主动检索**（模型问的），所以 `purpose:'query'`
   * ——服务端对 automatic 与 query 走不同策略（automatic 只用关键词+候选池，
   * query 才做真向量检索）。给错 purpose 的后果是「搜了但只按字面匹配」，
   * 不报错。
   *
   * ⚠️ **必须有合法 chatKey**：服务端 `worker.mjs:232` 第一行就是
   * `canonicalChatKey(p.scope)`，事实行也按 scope 过滤 —— 向量库是**按场景隔离**的，
   * 没有"全库检索"这条路。宿主工具会把 `ctx.chatKey` 兜底传进来，所以正常情况下有值。
   */
  'memory.search': async (args = {}) => {
    const query = String(args?.query ?? '').trim();
    if (!query && !args?.observations) return { ok: false, hits: [], error: '缺少检索关键词' };
    const chatKey = String(args?.chatKey ?? '').trim();
    let scope;
    try { scope = scopeOf(chatKey); } catch {
      return { ok: false, hits: [], error: '向量记忆按场景（会话）隔离，需要在具体会话里检索' };
    }
    if (!v1Bridge) return { ok: false, hits: [], error: '记忆协议层未启动（检查 serviceBaseURL / spaceId / serviceToken）' };
    const started=performance.now();
    try {
      if(args.observations && !await v1Bridge.supports('observations')) {
        return {ok:false,hits:[],error:'当前记忆服务未提供事项查询'};
      }
      const limit = Math.min(12, Math.max(1, Number(args?.limit) || 3));
      const p = await v1Bridge.request('recall', {
        query, agentView:true, conversationId: chatKey, scope, purpose: 'query', limit,
        ...(args.observations ? { observations: args.observations } : {})
      }, 'POST', 8000);
      if (args.observations) {
        if (p?.mode !== 'observations') return { ok: false, hits: [], error: '当前记忆服务未提供事项查询' };
        diag({ at: 'v1-observation-query', operation: p.operation, matches: p.matches, ms:performance.now()-started });
        return { ok: true, observations: p };
      }
      const items = Array.isArray(p?.items) ? p.items : [];
      // 形状对齐宿主 memory-recall 的期望：`hits` 是数组，元素原样给它序列化。
      // 服务端没给结构化条目时退回整块文本，至少别让模型拿到空数组。
      const hits = items.length
        ? items.map((it) => ({ id: it?.id ?? null, text: it?.text ?? it?.statement ?? it?.label ?? '', ...(it && typeof it === 'object' ? it : {}) }))
        : (p?.block ? [{ id: null, text: String(p.block) }] : []);
      diag({at:'v1-memory-query',items:hits.length,ms:performance.now()-started});
      return { ok: true, hits, mode: 'vector', block: typeof p?.block === 'string' ? p.block : '' };
    } catch (error) {
      return { ok: false, hits: [], error: String(error?.message ?? error) };
    }
  },

  /** 宿主的 `memory_status` 工具：服务可达性 + 同步队列。全部只读，不触发任何写。 */
  'memory.status': async () => {
    const out = {
      ok: true,
      engine: 'memory-vec',
      service: { base: baseURLOf(mvCfg()), reachable: false, status: null, error: '' },
      sync: v1Bridge?.status() ?? null,
      enabled: mvCfg().enabled !== false,
      injectEnabled: mvCfg().injectEnabled !== false
    };
    try {
      const r = await fetch(`${out.service.base}/health`, { signal: AbortSignal.timeout(2000) });
      out.service.reachable = r.ok === true;
      out.service.status = r.status;
    } catch (error) {
      out.service.error = String(error?.message ?? error);
    }
    return out;
  }
};

export function available() {
  // 刻意不在这里探测服务（宿主是同步调用，见文件头）。
  // 「插件是否停用」也不在这里判 —— 新树 `isActive()` 已经查过 config.skills[id].enabled。
  return { ok: true, reason: '' };
}

// ── 小工具 ────────────────────────────────────────────────────────────────
/** 块时间戳 → 可读。实测服务端 `meta.when` 是毫秒数；老的块可能是已格式化字符串。 */
function fmtWhen(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const n = Number(s);
  if (!Number.isFinite(n) || n < 1e12) return s; // 不是"毫秒时刻"就原样用
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return s;
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 会话键 → 只留类型。块文本里的真名/QQ 早已被服务端换成占位符（`〔P7129〕`），
 * 所以这里只负责把 `private:10001` 这种**裸会话键**收成「私聊/群」——
 * 模型需要的是"这条记忆是在哪儿说的"，不是原样复读一串 ID。
 */
function shortChatKey(v) {
  const s = String(v ?? '').trim();
  if (s.startsWith('private:')) return '私聊';
  if (s.startsWith('group:')) return '群';
  return s;
}

function baseURLOf(cfg) {
  return String(cfg?.serviceBaseURL || 'http://127.0.0.1:8088').replace(/\/+$/, '');
}

export function setup(api) {
  if (!api || typeof api.registerTool !== 'function') return;
  hostApi = api;   // 供状态快照写 api.storage（面板唯一的动态数据通道，见 hostApi 注释）

  // [by:WorkBuddy] 2026-11-12 — 洛版的顶部页签（`api.registerView({slot:'nav.page'})`）
  // 在 linfun-agent 里**是死接口**：`createSkillApi()` 的返回对象上没有 `registerView`
  // 这个键（`plugin-loader.js:635-773` 逐个列出来的，一共就那些）。这里原来那句
  // `if (typeof api.registerView === 'function')` 保护是好的，但它只会永远走 else 分支
  // 写一条「宿主无 registerView」的诊断 —— 留在代码里等于给后来人一个假线索。
  //
  // 新库的界面入口是**另一套**：`configSchema` 里一条 `type:'action'` + `panel` 指向
  // `ui/*.html`（`src/skills/panel.js` 的契约），由设置弹窗渲染成按钮 + 同源 iframe。
  // 清单里已声明 `configSchema.openSettings` → `ui/settings.html`。
  //
  // ⚠️ 新库面板 ≠ 洛版面板，两条硬差别（决定 UI 怎么写）：
  //   ① **无 JSON-RPC**：洛版面板靠 `ui/panels/panel-client.js` 与宿主 rpc-bridge 握手
  //     （`ctx.call` 取数），新库没有这套 —— 面板要自己 `fetch` 同源接口。
  //   ② **CSP `connect-src 'self'`**（`panel.js:196`）：只能访问控制台自己的源，
  //     **连 `http://127.0.0.1:8088`（vec-memory 服务）都 fetch 不到**（不同端口＝不同源）。
  //     所以记忆库的浏览/检索**不能**放在面板里做 —— 那是服务自带管理页的活。
  //     ⇒ `ui/settings.html` 只做设置（同源 `GET/POST /api/skills/memory-vec`）。

  // [by:WorkBuddy] 2026-11-11 — 「记忆库」面板（洛版 manifest.panels）的**数据网关**。
  //
  // 为什么数据全在插件侧取：面板 iframe 是 opaque origin（`sandbox="allow-scripts"`，无
  // `allow-same-origin`），且洛版面板 CSP 只有 `default-src 'self'`（**没有 connect-src /
  // frame-src**）⇒ ① 嵌不了 8091 的 manage.html / standalone.html；② 面板自己也 fetch 不到
  // 8091（Origin: null）。宿主只放行 `ctx.call / ctx.getConfig / ctx.notify`（rpc-bridge.js:263），
  // 所以面板只能经本工具取数。
  //
  // **接口与服务自带管理页完全同一套**（`/api/v1/spaces/<sid>/...`）：status / version /
  // jobs / people / workspace{scenes} / recall / graph。不新造数据源，也不在这里复刻任何
  // 记忆逻辑 —— 面板只是换个渲染层。
  //
  // 裁剪纪律：服务端 `POST graph` 单空间实测 554 节点 / 480 KB，原样过 postMessage 会把面板
  // 拖住。这里只回前端真会画的字段（节点 6 个、边 4 个）。同理 recall 的 items 截到 60 条、
  // 单条正文截到 600 字。
  const PANEL_TIMEOUT = { status: 30000, graph: 25000, recall: 25000, person: 20000, scenes: 12000, jobs: 8000 };

  function serviceOf() {
    const cfg = mvCfg();
    return {
      cfg,
      base: baseURLOf(cfg),
      space: String(cfg.spaceId || '').trim(),
      token: String(cfg.serviceToken || '').trim(),
      v1: cfg.protocolV1 === true
    };
  }

  function authHeaders(withBody) {
    const { token } = serviceOf();
    if (!token) throw new Error('缺少 serviceToken，请到设置里填写');
    return { authorization: `Bearer ${token}`, ...(withBody ? { 'content-type': 'application/json' } : {}) };
  }

  /** `/api/v1/spaces/<sid>/<route>`。`body` 为空即 GET。错误带 code 原样抛，不吞成 undefined。 */
  async function v1Call(route, { method = 'GET', body = null, timeout = 15000 } = {}) {
    const { base, space } = serviceOf();
    if (!space) throw new Error('缺少 spaceId，请到设置里填写');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const r = await fetch(`${base}/api/v1/spaces/${encodeURIComponent(space)}/${route}`, {
        method,
        headers: authHeaders(Boolean(body)),
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ac.signal
      });
      const p = await r.json().catch(() => null);
      if (!r.ok || p?.ok === false) {
        const e = new Error(String(p?.error?.message || p?.error || `HTTP ${r.status}`));
        e.code = p?.code || (r.status === 403 ? 'FORBIDDEN' : `HTTP_${r.status}`);
        throw e;
      }
      return p || {};
    } finally { clearTimeout(timer); }
  }

  /** `/api/v1/<route>`（不分空间，只有 version）。 */
  async function v1Root(route, { timeout = 8000 } = {}) {
    const { base } = serviceOf();
    const r = await fetch(`${base}/api/v1/${route}`, { headers: authHeaders(false), signal: AbortSignal.timeout(timeout) });
    const p = await r.json().catch(() => null);
    if (!r.ok || p?.ok === false) throw new Error(String(p?.error || `HTTP ${r.status}`));
    return p || {};
  }

  /**
   * 宿主观察到的会话 → v1 的 scope。
   * `listChats()` 的元素形状各树不同（旧京玉给字符串、洛版给对象），统一交给 `scopeOf`，
   * 非法键直接跳过而不是让整个面板空掉。群排前面：人物与场景都是群里的最全。
   */
  function knownScopes() {
    // 同 resolveV1Evidence：新库 activate 拿不到 store，退到钩子捕到的那个。
    const store = hostCtx.store || v1Store;
    const out = [];
    if (typeof store?.listChats !== 'function') return out;
    for (const raw of store.listChats() || []) {
      const key = (typeof raw === 'string' ? raw : String(raw?.chatKey ?? raw?.key ?? '')).trim();
      if (!key || out.some((x) => x.chatKey === key)) continue;
      try { out.push({ chatKey: key, scope: scopeOf(key) }); } catch { /* 非法会话键：跳过 */ }
    }
    return out.sort((a, b) => (b.scope.kind === 'group') - (a.scope.kind === 'group'));
  }

  /** 面板首屏：一次把概览要用的都取回，任何一块失败都只影响自己（记进 errors）。 */
  async function opOverview() {
    const { base, cfg } = serviceOf();
    const out = { ok: true, base, healthy: false, protocolV1: cfg.protocolV1 === true, space: String(cfg.spaceId || '') };
    try {
      const h = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2500) });
      out.healthy = h.ok;
    } catch (error) {
      out.error = String(error?.message || error);
      return out;
    }
    const grab = async (label, fn) => {
      try { return await fn(); } catch (error) { (out.errors ||= {})[label] = String(error?.message || error); return null; }
    };
    const [status, version, jobs] = await Promise.all([
      grab('status', () => v1Call('status', { timeout: PANEL_TIMEOUT.status })),
      grab('version', () => v1Root('version')),
      grab('jobs', () => v1Call('jobs', { timeout: PANEL_TIMEOUT.jobs }))
    ]);
    if (version?.capabilities?.includes('space-readiness')) {
      out.readiness = await grab('readiness', () => v1Call('readiness', { timeout: 2500 }));
    }
    if (status) out.status = status;
    if (version) out.version = { implementation: version.implementationVersion || null, protocol: version.protocolVersion || null, capabilities: (version.capabilities || []).length };
    if (jobs?.jobs) {
      out.jobs = jobs.jobs.slice(-10).reverse().map((j) => ({
        id: String(j.id || '').slice(0, 8), type: j.type, status: j.status,
        createdAt: j.createdAt || null, error: j.error ? String(j.error.code || j.error.message || '').slice(0, 120) : null
      }));
    }
    const scopes = knownScopes();
    out.scopes = scopes.map((x) => ({ chatKey: x.chatKey, kind: x.scope.kind, id: x.scope.id }));
    out.sync = v1Bridge?.status() ?? null;
    return out;
  }

  async function opPeople({ scope, limit = 300 }) {
    const s = scope || knownScopes()[0]?.scope || null;
    if (!s) return { ok: true, scope: null, people: [], note: '宿主还没有观测到任何会话' };
    const g = await v1Call('graph', { method: 'POST', body: { k: 6, scope: s }, timeout: PANEL_TIMEOUT.graph });
    const nodes = Array.isArray(g.nodes) ? g.nodes : [];
    const people = nodes
      .filter((n) => n && (n.type === 'person' || n.type === 'self'))
      .map((n) => ({ id: String(n.id || ''), type: n.type, label: String(n.label || '').slice(0, 40), degree: Number(n.degree) || 0, activity: Number(n.activity) || 0, unnamed: n.unnamed === true }))
      .sort((a, b) => b.degree - a.degree)
      .slice(0, Math.max(1, Math.min(600, Number(limit) || 300)));
    return { ok: true, scope: s, totalNodes: nodes.length, people };
  }

  async function opPerson({ who, scope }) {
    const s = scope || knownScopes()[0]?.scope || null;
    if (!s) throw new Error('缺少 scope');
    const label = String(who || '').trim();
    if (!label) throw new Error('缺少 who（人物标签）');
    const p = await v1Call('people', { method: 'POST', body: { actorId: label, scope: s }, timeout: PANEL_TIMEOUT.person });
    const trim = (list) => (Array.isArray(list) ? list : []).map((i) => ({
      itemKey: i.itemKey || i.key || null,
      kind: i.kind || null,
      text: String(i.value ?? i.text ?? '').slice(0, 800),
      updatedAt: i.updatedAt || i.at || null
    })).filter((i) => i.text);
    return {
      ok: true, who: label, scope: s,
      accounts: (Array.isArray(p.accounts) ? p.accounts : []).map(String),
      profiles: trim(p.profiles),
      impressions: trim(p.impressions)
    };
  }

  /** 场景按 scope 过滤（实测：不给 scope 直接 400；给了就只回该 scope 的）。所以逐群问、合并。 */
  async function opScenes() {
    const groups = knownScopes().filter((x) => x.scope.kind === 'group').slice(0, 12);
    const scenes = [], errors = [];
    const queue = [...groups];
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          const r = await v1Call('workspace', { method: 'POST', body: { action: 'scenes', scope: item.scope }, timeout: PANEL_TIMEOUT.scenes });
          for (const sc of r.scenes || []) scenes.push({ ...sc, chatKey: item.chatKey });
        } catch (error) { errors.push({ chatKey: item.chatKey, error: String(error?.message || error) }); }
      }
    };
    // 4 路并发：串行会把 12 个群拖到十几秒，全发会把这个 space 的 worker 堵住。
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return { ok: true, scenes, scanned: groups.length, errors: errors.length ? errors : undefined };
  }

  async function opRecall({ query, scope }) {
    const s = scope || knownScopes()[0]?.scope || null;
    if (!s) throw new Error('缺少 scope');
    const q = String(query || '').trim();
    if (!q) throw new Error('请填写检索词');
    const r = await v1Call('recall', { method: 'POST', body: { query: q, scope: s, purpose: 'manual' }, timeout: PANEL_TIMEOUT.recall });
    const items = (Array.isArray(r.items) ? r.items : []).slice(0, 60).map((i) => ({
      id: String(i.id || ''), layer: i.layer || null, kind: i.kind || null,
      // score 在很多层是**不存在的**（worker 只给 semantic/keyword 两类算分）——
      // 强行 `Number(...)||0` 会把「没打分」显示成「0 分」，看起来像 bug。
      score: Number.isFinite(Number(i.score)) ? Number(i.score) : null,
      spaceId: i.spaceId || null,
      text: String(i.text || '').slice(0, 600)
    }));
    const modes = Object.values(r.actualMode || {});
    const degraded = Object.values(r.degraded || {})[0] || null;
    return { ok: true, scope: s, query: q, items, actualMode: modes[0] || null, degraded, receiptId: r.receiptId || null };
  }

  /**
   * 关系星图。服务端单空间实测 **983 节点 / 2188 边 / 347 KB**（示例空间的一个群），
   * 原样过 postMessage 会让面板卡半秒以上，而一屏也画不出 983 个点。
   * 这里按连接度保留前 `limit` 个人 + 全部会话根节点，边只留两端都还在的。
   */
  async function opGraph({ scope, k = 6, limit = 130 }) {
    const s = scope || knownScopes()[0]?.scope || null;
    if (!s) throw new Error('缺少 scope');
    const g = await v1Call('graph', { method: 'POST', body: { k: Number(k) || 6, scope: s }, timeout: PANEL_TIMEOUT.graph });
    const all = (Array.isArray(g.nodes) ? g.nodes : []).map((n) => ({
      id: String(n.id || ''), type: n.type || 'other',
      label: String(n.label || '').slice(0, 32),
      degree: Number(n.degree) || 0, activity: Number(n.activity) || 0
    }));
    const cap = Math.max(20, Math.min(400, Number(limit) || 130));
    const roots = all.filter((n) => n.type === 'channel' || n.type === 'team' || n.type === 'group');
    const rest = all.filter((n) => !roots.includes(n)).sort((a, b) => b.degree - a.degree).slice(0, cap);
    const keep = new Map([...roots, ...rest].map((n) => [n.id, n]));
    const edges = (Array.isArray(g.edges) ? g.edges : [])
      .filter((e) => keep.has(String(e.source || '')) && keep.has(String(e.target || '')))
      .map((e) => ({ s: String(e.source || ''), t: String(e.target || ''), type: e.type || '', w: Number(e.count) || 1 }))
      // 131 个点配 1187 条边在屏幕上就是一团噪点；按权重留前 260 条，形状反而更清楚。
      .sort((a, b) => b.w - a.w)
      .slice(0, 260);
    return {
      ok: true, scope: s, range: g.range || null,
      nodes: [...keep.values()], edges,
      total: { nodes: all.length, edges: (Array.isArray(g.edges) ? g.edges : []).length },
      shown: { nodes: keep.size, edges: edges.length }
    };
  }

  // ── admin 通道（备份 / 设置） ────────────────────────────────────────────────
  // 这个服务在回环地址上默认是**免凭据管理员**模式（tools/standalone-server.mjs:16
  // `const localAdmin = !requireAuth`）。要点：**必须不带 Authorization 头** ——
  // 带上 spaceToken 反而会被 principal() 判成 project 身份，admin 路由一律 403。
  // 所以这里刻意不走 authHeaders()。若服务改成 --require-auth，这些 op 会明确回 403，
  // 不会静默退化成「只读」。
  const ADMIN_TIMEOUT = { quick: 8000, preview: 25000, settings: 15000 };

  async function adminCall(pathname, { method = 'GET', body = null, timeout = ADMIN_TIMEOUT.settings } = {}) {
    const { base } = serviceOf();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const r = await fetch(`${base}${pathname}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ac.signal
      });
      const p = await r.json().catch(() => null);
      if (!r.ok || p?.ok === false) {
        // 服务对缺失文件会抛出带绝对路径的 ENOENT，直接显示在面板上就是噪音。
        const raw = String(p?.error?.message || p?.error || `HTTP ${r.status}`);
        const err = new Error(/ENOENT/.test(raw) ? '目标文件不存在（可能已被删除）' : raw);
        err.code = p?.code || `HTTP_${r.status}`;
        throw err;
      }
      return p || {};
    } finally { clearTimeout(timer); }
  }

  /**
   * 长任务的「结果记忆」。两个硬理由：
   *  ① 工具层有 30s 硬超时（tools.js:5 `DEFAULT_EXEC_TIMEOUT_MS = 30000`），而备份约 40s、
   *     恢复约 54s ⇒ 只能「发起即返回 + 轮询」。**不能主动 abort**：那会让服务端往已断开的
   *     socket 写响应，比超时本身更危险。所以请求放后台自然跑完。
   *  ② 服务端进度快照只保留 8s（backup-progress.mjs `KEEP_FINISHED_MS`），跑完就取不到
   *     backupId；结果存插件内存，面板随时能拿。
   */
  const longTask = { at: 0, action: '', done: true, error: null, backupId: null };
  const pending = { at: 0, id: '', checksum: '', mode: null };

  const backupsDir = () => path.join(String(mvCfg().serviceDataRoot || ''), 'backups');
  const spacesDir = () => path.join(String(mvCfg().serviceDataRoot || ''), 'spaces');

  // v2 备份容器的**明文头**（src/standalone/backup.mjs 的 headerOf）：
  //   magic 'VMB2'(4) + flags(1) + salt(16) + iv(12) + headerLen(u32le @33) = 37 字节，
  //   紧接着是 UTF-8 JSON header，里面有 mode / spaceId / kind / createdAt。
  // backup.mjs 特意把 mode 放在**压缩与加密之外**，所以列一份备份的真实成本是
  // 「open + 读 37 字节 + 读几百字节 JSON」，而不是像 /preview 那样把 167 MB 的
  // gzip 流整份解一遍（十几秒）。列表上有这个，就不必点「校验」才知道哪份能回滚。
  const VMB_MAGIC = Buffer.from('VMB2');
  const VMB_FIXED = 37;
  function readVmbHeader(file) {
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const fixed = Buffer.alloc(VMB_FIXED);
      if (fs.readSync(fd, fixed, 0, VMB_FIXED, 0) < VMB_FIXED) return { format: 'truncated' };
      // v1（整包 base64+gzip JSON）没有明文头，模式无从得知 —— 它也只可能是 full 的祖先。
      if (!fixed.subarray(0, 4).equals(VMB_MAGIC)) return { format: 'v1' };
      const len = fixed.readUInt32LE(33);
      if (!len || len > 1024 * 1024) return { format: 'unknown' };
      const buf = Buffer.alloc(len);
      if (fs.readSync(fd, buf, 0, len, VMB_FIXED) < len) return { format: 'truncated' };
      const h = JSON.parse(buf.toString('utf8'));
      return {
        format: 'v2',
        mode: h.mode || null,
        spaceId: h.spaceId || null,
        kind: h.kind || null,
        createdAt: h.createdAt || null,
        encrypted: Boolean(fixed[4] & 1),
        fileCount: h.fileCount ?? null,
        payloadBytes: h.totalBytes ?? null,
        excludedCount: Array.isArray(h.excluded) ? h.excluded.length : 0
      };
    } catch { return { format: 'unreadable' }; }
    finally { if (fd != null) { try { fs.closeSync(fd); } catch { /* 已关闭 */ } } }
  }

  // 恢复时 service.mjs（:224-227）会把原空间目录改名成 `spaces/<sid>.rollback-<uuid>`。
  // 这个名字形态是唯一的识别依据，所以正则要**整体锚死**：既防误删普通空间目录，
  // 也顺手挡掉任何带路径分隔符的输入（字符集里没有 / \ . 之外的自由字符）。
  const ROLLBACK_RE = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,79})\.rollback-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

  /**
   * 递归算目录字节数。回滚目录是整份空间的副本（实测 572 MB / 1164 文件），
   * 同步递归会把事件循环按住几十毫秒，所以设条目上限：超了就给个下界并标记 truncated，
   * 宁可显示「≥ X」也不要为了一个数字让整个插件卡住。
   */
  function dirBytes(root) {
    let bytes = 0, files = 0, truncated = false;
    const stack = [root];
    while (stack.length) {
      if (files > 60000) { truncated = true; break; }
      const cur = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        // 符号链接一律不计（也不跟随）：回滚目录是服务自己写的，出现链接就是异常。
        if (e.isSymbolicLink()) continue;
        const full = path.join(cur, e.name);
        if (e.isDirectory()) { stack.push(full); continue; }
        files += 1;
        try { bytes += fs.statSync(full).size; } catch { /* 正在被写入 */ }
      }
    }
    return { bytes, files, truncated };
  }

  function fireLong(action, pathname, body) {
    longTask.at = Date.now(); longTask.action = action;
    longTask.done = false; longTask.error = null; longTask.backupId = null;
    adminCall(pathname, { method: 'POST', body, timeout: 300000 })
      .then((r) => { longTask.done = true; if (r.backupId) longTask.backupId = r.backupId; })
      .catch((error) => {
        longTask.done = true;
        longTask.error = { code: error?.code || null, message: String(error?.message || error) };
      });
  }

  async function opBackupList() {
    const dir = backupsDir();
    const { space } = serviceOf();
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.vmb')); } catch { names = []; }
    const items = names.map((name) => {
      const full = path.join(dir, name);
      let st = null;
      try { st = fs.statSync(full); } catch { /* 正在被服务写入的临时文件 */ }
      const meta = readVmbHeader(full);
      const id = name.replace(/\.vmb$/, '');
      const sourceSpaceId = meta.spaceId || null;
      return {
        id,
        bytes: st?.size || 0,
        at: st?.mtime ? new Date(st.mtime).toISOString() : null,
        // 下面几项全部来自明文头，零解压成本 —— 列表自己就能回答
        // 「能不能恢复」「是不是本空间」「是 full 还是 evidence」。
        format: meta.format,
        mode: meta.mode || null,
        sourceSpaceId,
        kind: meta.kind || null,
        createdAt: meta.createdAt || null,
        encrypted: Boolean(meta.encrypted),
        fileCount: meta.fileCount ?? null,
        // 与 backup-preview 的判据**逐字一致**：本空间 + full 才可回滚。
        // 两处若各写一套，迟早出现「列表说能恢复、点进去被拒」这种自相矛盾。
        restorable: Boolean(space) && sourceSpaceId === space && meta.mode === 'full',
        foreign: Boolean(space) && Boolean(sourceSpaceId) && sourceSpaceId !== space
      };
    }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      ok: true, dir, count: items.length, space,
      totalBytes: items.reduce((n, i) => n + i.bytes, 0),
      // 可恢复的份数：空列表时提示语要能说清「你有备份但都不可恢复」还是「你根本没有备份」。
      restorableCount: items.filter((i) => i.restorable).length,
      items,
      // 最新一份是「回到上一个好状态」的底线，面板据此禁用删除。
      latestId: items[0]?.id || null,
      task: { ...longTask }
    };
  }

  /**
   * 恢复留下的回滚目录。service.mjs 每次恢复前把原目录 rename 成
   * `spaces/<sid>.rollback-<uuid>` —— 那是**唯一**能从一次错误恢复里救回数据的路径
   * （2026-11-11 那次 evidence 恢复把 messages 打成 0，就是靠它换回来的），
   * 但它也是 572 MB 级的垃圾，且服务**没有任何清理入口**。这里补上。
   */
  async function opRollbackList() {
    const { space } = serviceOf();
    const dir = spacesDir();
    let names = [];
    try { names = fs.readdirSync(dir); } catch { names = []; }
    const items = [];
    for (const name of names) {
      const m = ROLLBACK_RE.exec(name);
      if (!m) continue;                       // 只认这一种形态，别的目录一概不碰
      const full = path.join(dir, name);
      let st = null;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;   // 软链接不跟随、不删
      const size = dirBytes(full);
      items.push({
        name, spaceId: m[1], uuid: m[2], short: m[2].slice(0, 8),
        at: new Date(st.mtime).toISOString(),
        bytes: size.bytes, files: size.files, truncated: size.truncated,
        // 删除只在当前空间内放行：一个号的面板不该能删另一个号的回滚点。
        currentSpace: Boolean(space) && m[1] === space
      });
    }
    items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      ok: true, dir, space, count: items.length,
      totalBytes: items.reduce((n, i) => n + i.bytes, 0),
      deletable: items.filter((i) => i.currentSpace).length,
      items
    };
  }

  async function opRollbackDelete({ dir: target, confirm: confirmText }) {
    const { space } = serviceOf();
    const name = String(target || '').trim();
    // 四道关卡，全部「不满足就整条拒绝」，没有任何降级路径：
    //  ① 名字整体匹配 `<sid>.rollback-<uuid>`（正则锚死 ⇒ 不可能穿越出 spaces/）
    //  ② 必须读得到当前空间（读不到就别动手）
    //  ③ 只能删当前空间的（跨号一律拒绝）
    //  ④ 必须手输 UUID 前 8 位
    const m = ROLLBACK_RE.exec(name);
    if (!m) throw new Error('目录名不像回滚目录（应为 <空间名>.rollback-<uuid>）');
    if (!space) throw new Error('读不到当前空间，不动手');
    if (m[1] !== space) throw new Error(`这个回滚目录属于空间「${m[1]}」，当前空间是「${space}」，不在这里删`);
    if (String(confirmText || '').trim() !== m[2].slice(0, 8)) {
      throw new Error(`请手动输入 UUID 前 8 位「${m[2].slice(0, 8)}」确认`);
    }
    const full = path.join(spacesDir(), name);
    let st = null;
    try { st = fs.lstatSync(full); } catch { throw new Error('这个目录已经不在了'); }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('目标不是普通目录，拒绝删除');
    const size = dirBytes(full);
    // 只对这一个已校验过的绝对路径做删除，不带任何通配与递归上溯。
    fs.rmSync(full, { recursive: true, force: false, maxRetries: 3 });
    return { ok: true, deleted: name, freedBytes: size.bytes, files: size.files };
  }

  async function opBackupCreate({ mode }) {
    const { space } = serviceOf();
    if (!space) throw new Error('缺少 spaceId，请到设置里填写');
    if (!longTask.done) throw new Error(`上一个任务（${longTask.action || '进行中'}）还没结束`);
    // 🔴 默认 **full**，不是 evidence。
    // 实测 2026-11-11（qq-main / 572 MB / messages.jsonl 332 MB）：
    //   full     = 19 s / 167 MB  ⇒ 能恢复
    //   evidence =  3 s /  54 MB  ⇒ 按设计排除 input/messages.jsonl，**恢复后原始消息归零且不可逆**
    // 省下的 3 倍体积换「不能恢复」，对面板来说是错误交换。
    const chosen = ['evidence', 'full'].includes(String(mode)) ? String(mode) : 'full';
    fireLong('create', '/api/v1/admin/backups', { spaceId: space, mode: chosen });
    return {
      ok: true, started: true, action: 'create', spaceId: space, mode: chosen,
      note: chosen === 'full'
        ? '完整备份已发起（含原始消息，可恢复）。期间记忆注入会暂停，机器人照常说话但没有记忆召回。'
        : '证据级归档已发起：体积小，但**不含原始消息、不能用于恢复**。'
    };
  }

  async function opBackupProgress() {
    let progress = null, progressError = null;
    try { progress = await adminCall('/api/v1/admin/backups/progress', { timeout: ADMIN_TIMEOUT.quick }); }
    catch (error) { progressError = String(error?.message || error); }
    if (progress && 'ok' in progress) delete progress.ok;
    return { ok: true, progress, progressError, task: { ...longTask } };
  }

  async function opBackupPreview({ backupId }) {
    const bid = String(backupId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(bid)) throw new Error('备份 ID 格式不对');
    // 服务端对不存在的文件会直接把 ENOENT 的绝对路径抛出来，面板上显示成一条乱码路径没意义。
    if (!fs.existsSync(path.join(backupsDir(), `${bid}.vmb`))) {
      throw new Error('这份备份不存在（可能已被删除，或还没生成完）');
    }
    const { space } = serviceOf();
    const r = await adminCall(`/api/v1/admin/backups/${encodeURIComponent(bid)}/preview`, {
      method: 'POST', body: {}, timeout: ADMIN_TIMEOUT.preview
    });
    const sourceSpaceId = String(r.sourceSpaceId || '');
    const matches = Boolean(space) && sourceSpaceId === space;
    // 🔴 只有 full 备份能用来恢复。
    // 实测（2026-11-11）：evidence 备份按设计排除 `input/messages.jsonl`
    // （backup.mjs 的 EVIDENCE_EXCLUDES，332 MB / 50 万行），恢复后该空间的
    // `messages` 立刻变成 0 —— 原始消息日志被抹掉，而且**不可逆**：
    // 那一次是靠服务自己留下的 `spaces/<sid>.rollback-<uuid>` 才救回来的。
    // 所以这里硬拦：evidence 备份可以下载、可以留档，但不许当回滚点用。
    const restorable = matches && r.mode === 'full';
    const out = {
      ok: true, backupId: bid, checksum: r.checksum || null, mode: r.mode || null,
      kind: r.kind || null, files: r.files ?? null, totalBytes: r.totalBytes ?? null,
      sourceSpaceId, excluded: r.excluded || null, matchesSpace: matches,
      restorable, pendingArmed: false
    };
    if (!matches) {
      out.note = `这份备份来自「${sourceSpaceId || '未知空间'}」，不是当前空间，恢复与删除都不会放行。`;
    } else if (!out.checksum) {
      out.note = '校验没有返回 checksum，无法作为回滚点。';
    } else {
      // pending 的语义是「这份备份已被验明属于本空间」——删除只需要这个。
      // 恢复在它之上再加一条 `mode === 'full'`：证据级备份不含原始消息，恢复等于抹掉 messages.jsonl。
      pending.at = Date.now(); pending.id = bid; pending.checksum = out.checksum; pending.mode = r.mode || null;
      out.pendingArmed = true;
      if (restorable) {
        out.note = '校验通过。恢复需要手动输入空间名，删除需要输入 ID 前 8 位；两者都只在 5 分钟内有效。';
      } else {
        out.note = '这是证据级备份：按设计不含全量原始消息日志（input/messages.jsonl）。可以下载、可以删除，'
          + '但**不能作为回滚点**——用它恢复会把原始消息清空且无法重建索引。要能恢复请做「完整备份」。';
      }
    }
    return out;
  }

  async function opBackupRestore({ backupId, confirm: confirmText }) {
    const { space } = serviceOf();
    const bid = String(backupId || '').trim();
    if (!bid || pending.id !== bid) throw new Error('请先对这份备份执行「校验」，校验通过后才能恢复');
    if (pending.mode !== 'full') throw new Error('证据级备份不能用于恢复：它按设计不含全量原始消息日志，恢复会把该空间的原始消息清空');
    if (Date.now() - pending.at > 5 * 60 * 1000) throw new Error('校验已超过 5 分钟，请重新校验');
    if (String(confirmText || '').trim() !== space) throw new Error(`请手动输入目标空间名「${space}」确认`);
    if (!longTask.done) throw new Error('当前还有任务在跑，等它完成');
    fireLong('restore', `/api/v1/admin/backups/${encodeURIComponent(bid)}/restore`, {
      expectedChecksum: pending.checksum, spaceId: space, owner: space, replace: true
    });
    pending.at = 0;
    return {
      ok: true, started: true, action: 'restore', spaceId: space, backupId: bid,
      // 实测 2026-11-11：qq-main / 569 MB 归档 / 1164 文件 ⇒ **127 秒**（scan 85s + write 20s + validate）。
      // 不是早先估的 54 秒；工具层 30s 超时靠 fire-and-forget 绕开，进度靠轮询。
      note: '恢复已发起（实测 569 MB 归档约需 2 分钟）。整个过程服务返回 503：机器人照常回复，但没有记忆召回；'
        + '消息入库与 remember 都会排队补上。完成后空间要重新打开，首次取数可能再等 30 秒。'
    };
  }

  async function opBackupDelete({ backupId, confirm: confirmText }) {
    const bid = String(backupId || '').trim();
    if (!bid) throw new Error('缺少 backupId');
    const list = await opBackupList();
    if (list.latestId && bid === list.latestId) throw new Error('最新一份备份不能删——它是唯一的兜底');
    if (pending.id !== bid) throw new Error('请先校验这份备份（确认它属于当前空间），再删除');
    if (String(confirmText || '').trim() !== bid.slice(0, 8)) throw new Error(`请手动输入备份 ID 前 8 位「${bid.slice(0, 8)}」确认`);
    const full = path.join(backupsDir(), `${bid}.vmb`);
    if (!fs.existsSync(full)) throw new Error('这份备份已经不在目录里了');
    fs.unlinkSync(full);
    pending.at = 0;
    return { ok: true, deleted: bid };
  }

  /** 直接读服务私有的 settings.json —— 唯一目的是拿到**旧密钥明文**用于回滚（GET 只回布尔）。 */
  function settingsFileOf() {
    const { space, cfg } = serviceOf();
    return path.join(String(cfg.serviceDataRoot || ''), 'spaces', space, 'settings.json');
  }
  function readSettingsOnDisk() {
    try { return JSON.parse(fs.readFileSync(settingsFileOf(), 'utf8')); } catch { return {}; }
  }

  /**
   * 用**刚保存的配置**发一次真嵌入探针。
   * `/status` 的 embeddingConfigured 只调 checkEndpoint（看字符串非空），证明不了钥匙对不对 ——
   * 上一个坑就是 key 错一个字符 ⇒ 全批 EMBED_FAILED ⇒ 向量通道静默退化成关键词。
   */
  async function probeEmbed() {
    const s = readSettingsOnDisk();
    const base = String(s.embedBaseURL || '').replace(/\/+$/, '');
    const model = String(s.embedModel || '');
    const key = String(s.embedApiKey || '');
    if (!base || !model) return { ok: false, error: '嵌入服务地址或模型名为空' };
    try {
      const r = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, input: ['ping'] }),
        signal: AbortSignal.timeout(12000)
      });
      const p = await r.json().catch(() => null);
      if (!r.ok) return { ok: false, error: `HTTP ${r.status} ${String(p?.error?.message || p?.message || '').slice(0, 160)}`.trim() };
      hostApi?.recordUsage?.({ apiKey: key, model, usage: p?.usage, url: base });
      const dim = Array.isArray(p?.data?.[0]?.embedding) ? p.data[0].embedding.length : 0;
      if (!dim) return { ok: false, error: '接口返回 200 但没有向量' };
      const want = Number(s.embedDimensions) || 0;
      return { ok: true, dim, dimMismatch: want && want !== dim ? { declared: want, actual: dim } : null };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  async function opSettingsRead() {
    const { space } = serviceOf();
    if (!space) throw new Error('缺少 spaceId，请到设置里填写');
    const r = await adminCall(`/api/v1/admin/spaces/${encodeURIComponent(space)}/settings`, { timeout: ADMIN_TIMEOUT.settings });
    // fields 由服务端下发（它从 SETTINGS_FIELDS 派生），面板不再自己抄一份 schema。
    const groups = [];
    for (const f of r.fields || []) {
      let g = groups.find((x) => x.name === f.group);
      if (!g) groups.push(g = { name: f.group, fields: [] });
      g.fields.push(f);
    }
    return { ok: true, space, fields: r.fields || [], groups, values: r.values || {}, secrets: r.secrets || {} };
  }

  async function opSettingsWrite({ patch }) {
    const { space } = serviceOf();
    if (!space) throw new Error('缺少 spaceId');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('缺少 patch');
    const keys = Object.keys(patch);
    if (!keys.length) throw new Error('没有要改的项');
    const old = readSettingsOnDisk();
    await adminCall(`/api/v1/admin/spaces/${encodeURIComponent(space)}/settings`, {
      method: 'PUT', body: { patch }, timeout: ADMIN_TIMEOUT.settings
    });
    // 只有嵌入相关才做探针：整理模型（llm*）改错会在下次 consolidate 明确报错，不会静默。
    if (!keys.some((k) => k.startsWith('embed'))) return { ok: true, changed: keys, probed: false };
    const probe = await probeEmbed();
    if (probe.ok) return { ok: true, changed: keys, probed: true, embed: probe };
    const rollback = {};
    for (const k of keys) if (Object.hasOwn(old, k)) rollback[k] = old[k];
    let rolledBack = false;
    if (Object.keys(rollback).length) {
      try {
        await adminCall(`/api/v1/admin/spaces/${encodeURIComponent(space)}/settings`, {
          method: 'PUT', body: { patch: rollback }, timeout: ADMIN_TIMEOUT.settings
        });
        rolledBack = true;
      } catch { /* 回滚失败要在返回值里说清楚，不能吞 */ }
    }
    return {
      ok: false, changed: keys, probed: true, rolledBack, error: probe.error,
      note: rolledBack
        ? '新配置的嵌入接口探针失败，已自动回滚到保存前的值。'
        : '探针失败，且读不到旧值无法自动回滚——请手动检查嵌入地址/模型/密钥。'
    };
  }

  // 这些 op 只能从面板发起。模型调用时 ctx.chatKey 一定是真会话键（sdk-services.js 的
  // toolContext 是白名单构造，`source` 被丢掉了，所以不能靠它判定），面板调用时是空串。
  // 更重要的是 restore/delete 还要求先有 preview 建立的 pending —— 模型就算调 preview 也被这
  // 一道挡在门外，拿不到 pending，恢复链路根本走不通。
  const PANEL_ONLY = new Set([
    'backup-list', 'backup-create', 'backup-progress', 'backup-preview',
    'backup-restore', 'backup-delete', 'settings-read', 'settings-write',
    'rollback-list', 'rollback-delete'
  ]);

  api.registerTool({
    id: 'page',
    name: '记忆库页面',
    description: '仅供「记忆库」设置面板调用：读取状态、人物、场景、检索、关系星图，管理空间备份，读写运行设置，或在系统浏览器打开服务自带管理页。',
    category: 'memory',
    icon: '🗂',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: [
            'overview', 'status', 'people', 'person', 'scenes', 'recall', 'graph', 'jobs', 'open',
            'backup-list', 'backup-create', 'backup-progress', 'backup-preview', 'backup-restore',
            'backup-delete', 'settings-read', 'settings-write', 'rollback-list', 'rollback-delete'
          ],
          description: 'overview=首屏概览；其余按需取数；open=在浏览器打开管理页'
        },
        scope: { type: 'object', description: '作用域 {kind,id}；不传则取宿主观测到的第一个会话' },
        who: { type: 'string', description: '人物标签（op=person 必填）' },
        query: { type: 'string', description: '检索词（op=recall 必填）' },
        k: { type: 'number', description: '星图邻居数，默认 6' },
        limit: { type: 'number', description: '人物列表条数上限，默认 300' },
        backupId: { type: 'string', description: '备份 ID（preview / restore / delete 必填）' },
        confirm: { type: 'string', description: 'restore 要输入目标空间名；backup-delete 要输入备份 ID 前 8 位；rollback-delete 要输入回滚目录 UUID 前 8 位' },
        dir: { type: 'string', description: '回滚目录完整名（rollback-delete 必填，形如 <空间名>.rollback-<uuid>）' },
        mode: { type: 'string', enum: ['full', 'evidence'], description: '备份模式：full=含原始消息、可恢复（默认）；evidence=小体积归档、不可恢复' },
        patch: { type: 'object', description: 'settings-write 的改动集合，键必须是服务端下发的字段' }
      },
      required: ['op']
    },
    async execute(_ctx, args) {
      const op = String(args?.op || 'overview');
      const { base, cfg } = serviceOf();
      const url = `${base}/${cfg.protocolV1 === true ? 'standalone.html' : 'manage.html'}`;
      try {
        if (PANEL_ONLY.has(op) && String(_ctx?.chatKey || '')) {
          return { ok: false, op, code: 'PANEL_ONLY', error: '备份、恢复、删除与改设置只能在「记忆库」面板里执行' };
        }
        if (op === 'open') {
          const [cmd, argv] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
            : process.platform === 'darwin' ? ['open', [url]]
            : ['xdg-open', [url]];
          const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', windowsHide: true });
          child.on?.('error', () => { /* 唤起失败由返回值报，不抛给宿主 */ });
          child.unref();
          return { ok: true, url };
        }
        // 兼容旧面板 / 旧调用：status 就是 overview 的子集。
        if (op === 'status') return await opOverview();
        if (op === 'jobs') {
          const r = await v1Call('jobs', { timeout: PANEL_TIMEOUT.jobs });
          return { ok: true, jobs: (r.jobs || []).slice(-20).reverse() };
        }
        if (op === 'people') return await opPeople({ scope: args?.scope, limit: args?.limit });
        if (op === 'person') return await opPerson({ who: args?.who, scope: args?.scope });
        if (op === 'scenes') return await opScenes();
        if (op === 'recall') return await opRecall({ query: args?.query, scope: args?.scope });
        if (op === 'graph') return await opGraph({ scope: args?.scope, k: args?.k });
        if (op === 'backup-list') return await opBackupList();
        if (op === 'backup-create') return await opBackupCreate({ mode: args?.mode });
        if (op === 'backup-progress') return await opBackupProgress();
        if (op === 'backup-preview') return await opBackupPreview({ backupId: args?.backupId });
        if (op === 'backup-restore') return await opBackupRestore({ backupId: args?.backupId, confirm: args?.confirm });
        if (op === 'backup-delete') return await opBackupDelete({ backupId: args?.backupId, confirm: args?.confirm });
        if (op === 'settings-read') return await opSettingsRead();
        if (op === 'settings-write') return await opSettingsWrite({ patch: args?.patch });
        if (op === 'rollback-list') return await opRollbackList();
        if (op === 'rollback-delete') return await opRollbackDelete({ dir: args?.dir, confirm: args?.confirm });
        return await opOverview();
      } catch (error) {
        // 面板要能区分「服务没起」和「这个接口被拒」：code 原样带回去。
        return { ok: false, op, base, url, code: error?.code || null, error: String(error?.message || error) };
      }
    }
  });

  // ★ 唯一的"接上宿主"的动作（见文件头 ①）：配置走契约出口，不摸宿主内部路径。
  if (typeof api.config === 'function') {
    configReader = () => api.config();
    // 立刻试读一次：配置读不通时**留痕**，而不是等到某一轮注入莫名不出块。
    try {
      const cfg = api.config();
      diag({
        at: 'setup', pluginId: PLUGIN_ID, keys: Object.keys(cfg || {}).length,
        serviceBaseURL: String(cfg?.serviceBaseURL || ''), injectEnabled: cfg?.injectEnabled !== false
      });
    } catch (error) {
      diag({ at: 'setup-config-err', err: String(error?.message || error) });
    }
  } else {
    diag({ at: 'setup-no-config-api', note: '宿主未提供 api.config()，插件走代码默认值' });
  }

  /** 写侧超时（见下面纪律第 2 条）。 */
  const WRITE_TIMEOUT_MS = 8000;
  /** 读侧超时：要现算查询向量（一次嵌入往返）+ 全库余弦，给够但别无限等。 */
  const SEARCH_TIMEOUT_MS = 8000;

  if (protocolV1() && String(mvCfg().experienceRoleId || '').trim()) api.registerTool(experienceTool({ api, config: mvCfg, bridge: () => v1Bridge,
    evidence: async (ctx, explicit) => {
      const rows = resolveV1Evidence(ctx, explicit);
      return v1Bridge.syncEvidence(rows.map(row => messageOf(row, ctx.chatKey)));
    } }));

  if (protocolV1()) {
    api.registerTool({
      id:'remember_recent', name:'记下近期事项', category:'memory',
      description:'主动记下接下来可能用到的人物印象、事项或新进展。用自己的话写简短标题和详情。evidence 可省略：省略时自动取本轮用户的消息作为来源，只有补记更早的对话才需要填消息编号。',
      parameters:{type:'object',properties:{title:{type:'string'},detail:{type:'string'},
        tags:{type:'array',items:{type:'string'},maxItems:8},
        evidence:{type:'array',items:{type:'string'},maxItems:4,description:'可选。用户原话的消息编号；省略时使用本轮触发的那条用户消息。'}},required:['title','detail']},
      execute:(ctx,args)=>toolV1('recent-write',ctx,args)
    });
    api.registerTool({
      id:'find_recent', name:'找回记忆条目', category:'memory',
      description:'用关键词找回近期记下的事项，或用 semantic 模式找长期记忆。需要核对原话时，用返回的记忆编号查看来源。',
      parameters:{type:'object',properties:{query:{type:'string'},mode:{type:'string',enum:['keyword','semantic']}},required:['query']},
      execute:(ctx,args)=>toolV1('recent-query',ctx,args)
    });
    api.registerTool({
      id:'memory_source', name:'查看记忆来源', category:'memory',
      description:'查看一条已召回记忆引用的原消息和附近对话。请填写召回结果给出的记忆编号。',
      parameters:{type:'object',properties:{id:{type:'string'},sourceIndex:{type:'integer',minimum:0}},required:['id']},
      execute:(ctx,args)=>toolV1('recent-source',ctx,args)
    });
  }

  if (protocolV1()) api.registerTool(continuityTool((ctx,args)=>toolV1('change',ctx,args)));
  if (protocolV1()) api.registerTool({
    id:'remember_thing', name:'记下新事物', category:'memory', icon:'📝',
    description:'记录聊天中新梗、概念、作品或项目的名称和用户解释。只有名称时留作待解释候选，补充或纠正沿用同一名称。用户要求记住时先调用，按结果说明是否记住。',
    parameters:{type:'object',properties:{name:{type:'string',description:'聊天中出现的名称'},statement:{type:'string',description:'可选：用户给的解释或补充；只有名称、没人解释时不要填'},aspect:{type:'string',description:'可选：含义、用法、来历或适用场景'},evidence:{type:'array',items:{type:'string'},description:'用户原话的消息编号；省略时仅使用本轮核对过的用户消息，没有来源会提示补充'}},required:['name']},
    execute:(ctx,args)=>toolV1('thing',ctx,args)
  });

  if(protocolV1())for(const [id,name,kind,description]of [
    ['remember_scene','记下场景信息','scene-write','记录某个场合的规矩、梗或共同约定。用户要求记住时先调用，按结果说明是否记住。可提交其他 sceneId 的补充候选。'],
    ['query_scene','查场景档案','scene-query','查询可访问的场景档案；省略 sceneId 列出场景，指定后返回其可见条目。']
  ])api.registerTool({id,name,category:'memory',description,parameters:{type:'object',properties:{sceneId:{type:'string',description:'目标场景稳定 ID；写入时省略表示当前场景'},text:{type:'string',description:'用户说明的原意，写入时必填'},kind:{type:'string',description:'rule、meme、term、topic、event 或 impression'},evidence:{type:'array',items:{type:'string'},description:'用户原话消息编号；省略时取本轮核对过的用户原话'}}},execute:(ctx,args)=>toolV1(kind,ctx,args)});

  // ── 写侧：memory-vec__remember（记事实）──────────────────────────────────
  //
  // 由来（用户 2026-10-12 拍板）：要「AI 得到短期内能下结论的事实印象后调用工具、直接
  // 进向量库」，用来**取代**宿主原版的 `memory_append`（对某人的长期印象，写 people/*.json、
  // 不向量化）。取舍是「**只提供新工具，旧工具由谁在工具页面停用**」—— 本插件不改它的实现、
  // 也不动核心，只在工具注册表里多出这一条。
  //
  // 新树里这条"停用"是 `api.tools` 白名单做的：`act.getToolAvailability()`
  // （`modules/act/index.js:982`）对**内置**工具生效、对**技能工具豁免**
  // （`!tool.skillId` 才拦）⇒ 本工具随插件启用/停用自动上线/下线，
  // **不需要**去「工具」页面勾选；那一页写的是 `api.tools`，对技能工具**无效**。
  //
  // 三个必须与读侧（注入钩子）区分开的纪律：
  //   · **写路径不许静默**。读失败顶多少一段背景，静默是对的；写失败而静默 = 模型以为
  //     记住了、实际没有，而且**再没有任何地方会提起这件事**。所以每个失败都 `isError: true`
  //     并带回可行动的原因（服务没起 / 认不出 QQ 号 / 库只读 / 归一化后为空）。
  //   · **超时比读侧宽**：注入 2.5s（热路径，宁可跳过）；写 8s（用户看得见的一次动作，
  //     服务侧还要跑归一化 + 落盘 + 重建索引）。
  //   · **返回永不为空**：宿主把工具结果塞进下一条请求，空串会让那次请求 400、那一轮
  //     静默死掉（与宿主既有工具同一条约束）。
  api.registerTool({
    id: 'remember',                       // 注册后模型看到的是 memory-vec__remember
    name: '记事实',
    description: '记录用户明确陈述或纠正的人物事实，例如固定信息、偏好、雷点、性格、关系、个人约定或常玩梗。值得长期记的一次明确表达记一条，记完继续回复。A 介绍 B 时填 B 的核对 ID，证据引 A 原话，B 无须发言。提问和猜测不作事实。用户明确让你记时先调用，只有确认成功才能说已记住，失败或待同步如实说明。',
    category: 'memory',
    icon: '🧠',
    parameters: {
      type: 'object',
      properties: {
        userId: {
          type: ['integer', 'string'],
          description: '被描述人的已核对 QQ 号；可取结构化@，不能凭昵称猜号。'
        },
        text: {
          type: 'string',
          description: '一句话，≤80 字。例：喜欢买断制单机、讨厌多人竞技类'
        },
        kind: {
          type: 'string',
          enum: ['trait', 'speaker_profile', 'preference', 'grudge', 'event', 'topic', 'promise', 'joke'],
          description: '默认 preference。trait=固定档案（必须同时给 attr）；speaker_profile=这人是什么样的人'
            + '（风格/性格）；preference=喜好口味；grudge=雷点禁忌；event=关系里的一次具体事件；'
            + 'topic=长期在聊什么；promise=答应过或必须做到的事；joke=反复玩的梗或黑话'
        },
        attr: {
          type: 'string',
          description: 'trait 时必填属性名，text 为值。年龄/职业等单值覆盖旧值，爱好/忌口等多值累加；可用其他属性名。'
        },
        aspect: {
          type: 'string',
          description: 'speaker_profile 的印象方面，如性格或说话风格；同方面覆盖、不同方面并存，省略为整体。'
        },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description: protocolV1()?'支撑事实的真实用户消息编号；省略取本轮已核对消息，没有可核对来源会明确失败。':'支撑事实的真实用户消息编号；可省略，但不会自动补证。'
        }
      },
      required: ['userId', 'text']
    },

    async execute(ctx, args) {
      if(protocolV1())return toolV1('remember',ctx,args);
      // 暂存队列要用的请求体。⚠️ **必须声明在 try 之外**：网络失败走的是 `catch`，
      // 而 `catch {}` 与 `try {}` 是两个**块作用域** —— try 里 `const` 的东西在
      // catch 里不可见（实测：ReferenceError: payloadReq is not defined，
      // 且只在"服务不在"这条路上炸 ⇒ 恰好把最该工作的那条路打坏）。
      let payloadReq = null;
      try {
        // ① 会话：scope 由它派生（"在哪儿说的"是身份的一部分），缺了不能写。
        const chatKey = String(ctx?.chatKey ?? '').trim();
        if (!chatKey) {
          return { content: '没记住：这次唤醒没有会话标识（chatKey），事实的「在哪儿说的」是身份的一部分，缺了不能写。', isError: true };
        }

        // ② 人：QQ 号必填（负值取绝对值，与宿主 memory_append 同口径兼容）。
        const rawId = String(args?.userId ?? '').trim().replace(/^["']|["']$/g, '');
        let uid = rawId;
        if (/^-?\d{5,15}$/.test(rawId)) uid = String(Math.abs(Number(rawId)));
        if (!/^\d{5,15}$/.test(uid)) {
          return {
            content: `没记住：userId 必须是对方 QQ 号（收到 ${JSON.stringify(rawId)}）。`
              + '从聊天行「名字(QQ数字)」里抄数字 —— 只给昵称以后会对不上人。',
            isError: true
          };
        }

        // ③ 正文。
        const text = String(args?.text ?? '').trim();
        if (!text) return { content: '没记住：text 不能为空。', isError: true };

        const base = baseURLOf(mvCfg());
        payloadReq = { deliveryId: randomUUID(), chatKey, userId: uid, text };
        if (args?.kind) payloadReq.kind = String(args.kind);
        if (args?.attr) payloadReq.attr = String(args.attr);
        if (args?.aspect) payloadReq.aspect = String(args.aspect);
        if (Array.isArray(args?.evidence) && args.evidence.length) {
          payloadReq.evidence = args.evidence.map((x) => String(x)).filter(Boolean);
        }

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), WRITE_TIMEOUT_MS);
        let r;
        let payload = null;
        try {
          r = await fetch(`${base}/api/vec/remember`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payloadReq),
            signal: ac.signal
          });
          payload = await r.json().catch(() => null);
        } finally {
          clearTimeout(timer);
        }

        if (!r.ok || !payload?.ok) {
          const why = payload?.error || payload?.reason || `HTTP ${r.status}`;
          // 4xx = 语义拒绝（认不出 QQ 号 / kind 非法 / 库只读 / 归一化后为空）：
          // 这些**重试多少次都一样** ⇒ 不入队（入了就是队头阻塞）。
          if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
            return { content: `没记住：${why}`, isError: true };
          }
          // 5xx / 服务自身异常 ⇒ 先存下来，等服务恢复自动补记。
          const n = outboxPark(payloadReq, why);
          if (n < 0) return { content: `没记住：${why}；补发队列也未能保存，请稍后重试。`, isError: true };
          return {
            content: `没记住：${why}（已**暂存**，服务恢复后会自动补记；当前队列 ${n} 条）`,
            isError: true
          };
        }

        const k = payload.kind || 'preference';
        if (payload.action === 'noop') {
          return { content: `这条已经记过了（同一人同一类的同一条，没有重复写）。` };
        }
        // 多值槽（trait 按属性 / speaker_profile 按方面）：只有**这一项**被更新，其它项不受影响。
        // 措辞必须与"整条替换"区分开，否则模型会以为把这个人别的方面也顶掉了
        // （描述与实现不一致 = 静默失败）。服务端从 0.30.0 起回 `itemKey`。
        const itemLabel = payload.itemKey
          ? `${k === 'trait' ? '档案' : '印象'}·${payload.itemKey}`
          : '';
        if (itemLabel && payload.previous?.text) {
          return {
            content: `记下了【${itemLabel}】${payload.text}`
              + `（这一项原来的值「${String(payload.previous.text).slice(0, 40)}」已更新 —— `
              + `这个人的其它${k === 'trait' ? '档案属性' : '方面'}不受影响。）`
          };
        }
        if (itemLabel) return { content: `记下了【${itemLabel}】${payload.text}` };
        if (payload.previous?.text) {
          return {
            content: `记下了【${k}】${payload.text}`
              + `（同一类的旧条目「${String(payload.previous.text).slice(0, 40)}」已被替换 —— `
              + `如果那也是一件要留的事，换个 kind 再记一条。）`
          };
        }
        return { content: `记下了【${k}】${payload.text}` };
      } catch (error) {
        if (error?.name === 'AbortError') {
          const n = payloadReq ? outboxPark(payloadReq, `timeout ${WRITE_TIMEOUT_MS}ms`) : 0;
          if (n < 0) return { content: '没记住：服务超时，补发队列也未能保存，请稍后重试。', isError: true };
          return {
            content: `没记住：向量记忆库服务 ${WRITE_TIMEOUT_MS / 1000} 秒没有响应`
              + (payloadReq
                ? `（已**暂存**，服务恢复后会自动补记；当前队列 ${n} 条）。`
                : '（地址见「设置 → 向量记忆库」的 serviceBaseURL）。'),
            isError: true
          };
        }
        const n = payloadReq ? outboxPark(payloadReq, String(error?.message ?? error)) : 0;
        if (n < 0) return { content: '没记住：服务不可达，补发队列也未能保存，请稍后重试。', isError: true };
        return {
          content: `没记住：连不上向量记忆库服务（${String(error?.message ?? error)}）。`
            + (payloadReq
              ? `已**暂存**，等服务起来后自动补记（当前队列 ${n} 条）；不必重记这一条。`
              : '服务没起时记忆功能整体缺席，面板的「设置 → 向量记忆库」里有状态可看。'),
          isError: true
        };
      }
    }
  });

  // ── 读侧：memory-vec__search（搜旧事）──────────────────────────────────────
  //
  // 由来（用户 2026-10-12 拍板「A + 原先的记忆功能全权为向量记忆库接管」）：
  // 让模型主动翻旧账这条路，原来只有宿主内置的关键词检索（`memory_search` /
  // `memory_archive`）。拍板后那一路**整体下线**，翻旧事只剩本工具 —— 所以它的
  // description 敢写「本机只有这一条检索路」。
  //
  // 新树里"下线"同样靠 `api.tools` 白名单（内置工具受白名单管、技能工具豁免）：
  // 当前 `<dataDir>/config.json` 的 `api.tools` 里没有 `memory_append`/`memory_query`/
  // `memory_remove`，而 `memory-vec__remember`/`memory-vec__search` 在列 ⇒ 口径一致。
  //
  // 与写侧（remember）的不同，也是它敢做成"只读、失败就明说"的理由：
  //   · **读失败顶多这一轮想不起来**，不需要像写侧那样逐条给"为什么没记住"；
  //     但仍要 `isError:true` —— 静默返回空串会让模型把"服务没起"读成"确实没有这段记忆"，
  //     于是它开始编（这正是宿主 prompt 反复叮嘱"搜不到别编"要防的事）。
  //   · **查询侧归一化在服务端做**（ADR-0002 第 4 条）：本工具**不要**自己先脱敏，
  //     否则真名在插件这层就被替成占位符、而服务端还会再归一化一次 —— 两次替代不等价。
  //     本工具只做「传话 + 把 hits 压成模型读得动的短文本」。
  //   · **judgment 要透给模型**：服务端的 `judgment.ok === false` 意思是"这几条分数挨得
  //     太近、名次由浮点噪声决定"。这种时候把 5 条原样端上去，模型会当成"一定是这几条"，
  //     反而比搜不到更糟。所以降级提示必须出现在工具结果里（模型读它，不是人读）。
  api.registerTool({
    id: 'search',
    name: '搜旧事',
    description: '查询以前聊过的人、事、梗或概念。需要依据旧信息介绍或评价第三人时先查，再回答。只返回当前可访问内容；查不到就说明未找到。',
    category: 'memory',
    icon: '🔎',
    parameters: {
      type: 'object',
      properties: {
        q: {
          type: 'string',
          description: '查询内容，包含人物和具体事件，可附时间。'
        },
        k: { type: 'number', description: '返回几条，可选，默认 3（1~8）' },
        userId: {type:'string',description:'被查询人的已核对 QQ 号；不确定则用姓名和话题查询，不猜号。'},
        chatKey: {
          type: 'string',
          description: protocolV1() ? '仅支持当前场合，省略即可' : '可选：会话筛选'
        }
      },
      required: ['q']
    },

    async execute(ctx, args) {
      if(protocolV1())return toolV1('search',ctx,args);
      try {
        const q = String(args?.q ?? args?.query ?? '').trim();
        if (!q) return { content: '要搜什么？给一句话就行（用自然说法即可，不用抠关键词）。', isError: true };

        const base = baseURLOf(mvCfg());
        const k = Math.min(12, Math.max(1, Number(args?.k) || 5));
        const personResponse=await fetch(`${base}/api/vec/inject`,{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(SEARCH_TIMEOUT_MS),body:JSON.stringify({chatKey:String(ctx.chatKey||''),topic:q,people:args?.userId?[{id:String(args.userId),name:String(args.userId)}]:[],purpose:'query',rehearsal:'deferred',total:k,profileTotal:k})});
        const personPayload=await personResponse.json();
        if(!personResponse.ok||personPayload.ok!==true)throw Error(personPayload.error||'人物记忆查询失败');
        if(personPayload.lines?.length||personPayload.profileLines?.length)return {content:personPayload.block,isError:false};
        const payloadReq = { q, k };
        if (args?.chatKey) payloadReq.chatKey = String(args.chatKey);

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), SEARCH_TIMEOUT_MS);
        let r;
        let payload = null;
        try {
          r = await fetch(`${base}/api/vec/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payloadReq),
            signal: ac.signal
          });
          payload = await r.json().catch(() => null);
        } finally {
          clearTimeout(timer);
        }

        if (!r.ok || !payload?.ok) {
          const why = payload?.error || `HTTP ${r.status}`;
          return { content: `检索失败：${why}`, isError: true };
        }

        const hits = Array.isArray(payload.hits) ? payload.hits : [];
        if (!hits.length) {
          return { content: '没有命中长期记忆。换个更宽的说法再试；仍未命中就如实说想不起来，不要编。' };
        }

        const lines = hits.map((h, i) => {
          const tag = [fmtWhen(h.when), shortChatKey(h.chatKey)].filter(Boolean).join(' · ');
          const text = String(h.text || h.title || '').replace(/\s+/g, ' ').trim().slice(0, 160);
          const score = Number.isFinite(Number(h.score)) ? Number(h.score).toFixed(3) : '?';
          return `${i + 1}.${tag ? `[${tag}]` : ''} ${text}（相关度 ${score}）`;
        });

        const head = `语义检索命中 ${hits.length} 条（全库扫了 ${payload.scanned} 块）：`;
        const caveat = payload.judgment && payload.judgment.ok === false
          ? '\n⚠️ 这次几条分数挨得太近，名次不太可靠 —— 可以当作「可能相关」，别当成「一定就是这几条」。'
          : '';
        return { content: `${head}\n${lines.join('\n')}${caveat}` };
      } catch (error) {
        if (error?.name === 'AbortError') {
          return {
            content: `检索超时：向量记忆库服务 ${SEARCH_TIMEOUT_MS / 1000} 秒没响应`
              + '（地址见「设置 → 向量记忆库」的 serviceBaseURL）。',
            isError: true
          };
        }
        return {
          content: `检索失败：连不上向量记忆库服务（${String(error?.message ?? error)}）。`
            + '服务没起时记忆功能整体缺席 —— 此时**别凭印象编旧事**，如实说想不起来。',
          isError: true
        };
      }
    }
  });
}

// ── 自动拉起数据面服务 ─────────────────────────────────────────────────────
//
// 起因是一句「能不能让插件在程序启动时把向量库带起来」。此前 `activate` 是**空实现**，
// 代价是每次重启宿主都得记得手动双击仓里的启动器；忘了的表现是**注入静默消失**——
// 按设计它两处静默（非 200 直接 return、catch 空吞），既不报错也不留日志。
//
// 四条边界（都刻意为之）：
//   · **只拉起本号那一个实例**：端口从 `serviceBaseURL` 取，`--port` 传给启动器
//     ⇒ 单号模式不会把另一个号的库也顺带起了（那是另一个 `sourceRoot`）。
//   · **判据是运行期事实**：先探 `/health`，通了就什么都不做（与服务侧启动器同一条判据：
//     "端口上真有它在答"，而不是"我以为我起过"）。
//   · **失败一律静默**：便携包原样拷到没有 vec-memory 仓的机器上时，`serviceRoot`
//     为空或路径不存在 ⇒ 直接返回，插件照旧优雅降级，不报错、不拖慢宿主启动。
//   · **不在这里关服务**：关闭交给 `--parent-pid`（服务每 5s 看住宿主）。宿主崩溃时
//     `deactivate` 根本不会跑，靠它关等于没关。
const AUTOSTART_GAP_MS = 60000;

/** 从 `serviceBaseURL` 取端口（取不到回 0 ⇒ 调用方退回"不带 --port"）。 */
function portOfService(baseURL) {
  try { return Number(new URL(baseURL).port) || 0; } catch { return 0; }
}

/** 探活：服务在不在。只读 + 短超时，绝不拖慢宿主启动。 */
async function serviceAlive(baseURL) {
  const base = String(baseURL || '').replace(/\/+$/, '');
  if (!base) return false;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 1200);
  try {
    const r = await fetch(`${base}/health`, { signal: ac.signal });
    return !!r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function autostartService() {
  const cfg = mvCfg();
  if (protocolV1()) {
    try { registerStandaloneAgent(cfg); }
    catch (error) {
      diag({at:'v1-owner-registration-error',error:String(error.message)});
      return;
    }
  }
  if (cfg.autoStartService === false) return;          // 用户关了这个开关
  const repo = String(cfg.serviceRoot || '').trim();
  if (!repo) return;                                    // 没配仓路径 ⇒ 便携形态，不猜

  // 热重载会反复调 `activate`：同一进程内 60s 只尝试一次。
  // ⚠️ 存 `globalThis` 而不是模块级变量 —— 热重载换的是模块实例，模块级变量会归零，
  //    于是"服务正在启动（端口还没开）"的那几秒里每次重载都会再 spawn 一个。
  const g = (globalThis.__mvAutostart ||= { at: 0 });
  const now = Date.now();
  if (now - g.at < AUTOSTART_GAP_MS) return;
  g.at = now;

  const base = baseURLOf(cfg);
  if (await serviceAlive(base)) return;                 // 已在跑 ⇒ 不重起

  if(protocolV1()) {
    const args=standaloneStartArgs(cfg);if(!args)return;
    // 原来 `stdio:'ignore'`：worker 崩了、堆爆了，**一行证据都不留**，只能靠猜。
    // 日志落到 `<数据根>/logs/service.log`；拿不到日志也要能把服务起起来（退回 ignore）。
    let stdio='ignore';
    try{
      const logDir=path.join(String(cfg.serviceDataRoot||repo),'logs');
      fs.mkdirSync(logDir,{recursive:true});
      const fd=fs.openSync(path.join(logDir,'service.log'),'a');
      stdio=['ignore',fd,fd];
    }catch{/* 日志是附加项，不是启动条件 */}
    const child=spawn(process.execPath,args,{detached:true,windowsHide:true,stdio,cwd:repo,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
    child.on('error',e=>diag({at:'v1-autostart-error',error:String(e.message)}));child.unref();
    diag({at:'v1-autostart-spawn',port:portOfService(base)});return;
  }

  const tool = path.join(repo, 'tools', 'instances.mjs');
  if (!fs.existsSync(tool)) return;                     // 仓不在这台机器上 ⇒ 静默

  const port = portOfService(base);
  const args = [tool, 'start-silent'];
  if (port) args.push('--port', String(port));
  args.push('--parent-pid', String(process.pid));

  try {
    // `ELECTRON_RUN_AS_NODE=1`：宿主的 execPath 是 electron.exe，不设它就没法跑 .mjs 脚本
    //（与本仓其它"用宿主自带 Node 跑脚本"的地方同一做法；新树的启动器是
    // `node_modules/electron/dist/electron.exe`，`launch.ps1` 起的就是它）。
    spawn(process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      cwd: repo,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    }).unref();
    diag({ at: 'autostart-spawn', repo, port });
  } catch (error) {
    /* 起不来不是插件的事：下一轮注入照常静默跳过 */
    diag({ at: 'autostart-err', err: String(error?.message || error) });
  }
}

// ── 写侧 outbox：服务缺席时先把事实存下来，回来再补记 ──────────────────────
//
// 起因是一句「它有了新印象和新记忆，但我向量库没开，会暂时存留下来吗？」——
// 那时的答案是**不会**：`remember` 只是一次 `fetch`（连不上就回"没记住"），
// 服务侧也没有排队/重试，于是那条印象**当场丢**，全程没有任何地方会再提起它。
//
// 现在补上这一环：写失败先落 `<DATA_DIR>/memory-vec-outbox.jsonl`，服务回来时自动回放。
//
// 四条边界（都刻意为之）：
//   · **幂等交给服务侧，不自己造去重协议**。回放用的是**同一份 payload**，而服务侧
//     `content` 是**确定性**的（同内容 ⇒ 同指纹 ⇒ noop）⇒ 重复回放只回 `noop`，
//     台账不会膨胀。所以"至少一次投递"在这里是安全的。
//   · **只重试"可能好起来"的失败**：网络/超时/5xx ⇒ 条目留着等下次；**4xx 语义拒绝**
//     ⇒ 重试多少次都一样，**直接丢弃并留痕** —— 否则一个坏条目会堵住队头。
//   · **有上限**：超过 `OUTBOX_MAX` 丢最旧的并留痕。服务长期缺席时，无限增长的文件
//     会把数据盘吃满 —— 那比丢几条旧印象严重得多。
//   · **数据根与宿主同口径**：新树 `core/config-store/data-dir.js:12` 是
//     `QQ_AGENT_DATA_DIR` 优先，否则按 `QQ_AGENT_PROFILE` 落 `data` / `data-<n>`
//     （与旧树 `src/config.js` 逐字相同；新树的 `launch.ps1` 也会显式设它）。
//     这里**照抄这一条规则**而不是去 import 宿主的 data-dir.js：插件要能在
//     **服务缺席时**定位目录，那时问宿主是自相矛盾的；而且多一行 import 就多一个
//     "宿主改目录结构、插件整体起不来"的风险面（见文件头 ①）。
const OUTBOX_MAX = 200;
const OUTBOX_FLUSH_GAP_MS = 3 * 60 * 1000;
const OUTBOX_FILE_NAME = 'memory-vec-outbox.jsonl';

/** 宿主数据根（与 `refactor/core/config-store/data-dir.js` 同口径，必要的最小复制）。 */
function hostDataDir() {
  const env = String(process.env.QQ_AGENT_DATA_DIR || '').trim();
  if (env) return env;
  const profile = String(process.env.QQ_AGENT_PROFILE || '').trim();
  const root = path.resolve(PLUGIN_DIR, '..', '..');   // <ROOT>/plugins/memory-vec → <ROOT>
  return path.join(root, /^\d+$/.test(profile) ? `data-${profile}` : 'data');
}

function outboxFile() {
  return path.join(hostDataDir(), OUTBOX_FILE_NAME);
}

/** 读完整队列；坏行或不可读时拒绝改写，保留原文件供恢复。 */
function outboxLoad() {
  let raw = '';
  try { raw = fs.readFileSync(outboxFile(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const line of String(raw).split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (!o?.req || typeof o.req !== 'object') throw new Error('invalid outbox entry');
      out.push(o);
    } catch (e) { throw new Error(`补发队列损坏，保留原文件：${e.message}`); }
  }
  return out;
}

/** 原子重写（tmp + rename）：半截文件不会被下一次启动读成"队列只剩一半"。 */
function outboxSave(list) {
  const f = outboxFile();
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    const body = list.map((o) => JSON.stringify(o)).join('\n');
    fs.writeFileSync(tmp, body ? `${body}\n` : '');
    fs.renameSync(tmp, f);
    return true;
  } catch (e) {
    diag({ at: 'outbox-save-err', err: String(e?.message || e) });
    return false;
  }
}

/** 把一条没写进去的事实入队，返回当前队列长度。 */
function outboxPark(req, why) {
  try {
    const list = outboxLoad();
    if (list.length >= OUTBOX_MAX) throw new Error('补发队列已满');
    list.push({ id: randomUUID(), at: new Date().toISOString(), why: String(why || '').slice(0, 200), attempts: 0, req });
    if (!outboxSave(list)) throw new Error('补发队列落盘失败');
    return list.length;
  } catch (e) {
    diag({ at: 'outbox-park-failed', err: String(e.message) });
    return -1;
  }
}

let outboxFlushing = false;
let outboxEpoch = 0;
const outboxControllers = new Set();
let outboxStartupTimer = null;

/**
 * 回放队列。返回 `{ sent, dropped, kept }`。
 * 并发保护：宿主是单进程，但定时器与工具调用可能同时进来 ⇒ 用一个标志串行化，
 * 否则两个回放并发会各自读到同一份队列、各自写回，"丢条目"就是这么发生的。
 */
export async function flushOutbox() {
  if (outboxFlushing) return { sent: 0, dropped: 0, kept: 0, busy: true };
  const epoch = outboxEpoch;
  const list = outboxLoad();
  // Persist IDs before networking; legacy entries acquire IDs exactly once.
  if (list.some(item => !item.id || !item.req.deliveryId)) {
    for (const item of list) { item.id ||= randomUUID(); item.req.deliveryId ||= item.id; }
    if (!outboxSave(list)) return { sent: 0, dropped: 0, kept: list.length, error: 'queue-save-failed' };
  }
  if (!list.length) return { sent: 0, dropped: 0, kept: 0 };
  outboxFlushing = true;
  try {
    const base = baseURLOf(mvCfg());
    let sent = 0;
    let dropped = 0;
    const kept = [];
    for (let i = 0; i < list.length; i++) {
      if (epoch !== outboxEpoch) return { sent, dropped, kept: outboxLoad().length, cancelled: true };
      const item = list[i];
      let r;
      let payload = null;
      try {
        const ac = new AbortController();
        outboxControllers.add(ac);
        const t = setTimeout(() => ac.abort(), 8000);
        try {
          r = await fetch(`${base}/api/vec/remember`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(item.req),
            signal: ac.signal
          });
          payload = await r.json().catch(() => null);
        } finally {
          clearTimeout(t);
          outboxControllers.delete(ac);
        }
      } catch (e) {
        // 连不上/超时 ⇒ 服务还没回来。**整批留到下次**：后面几条同样发不出去，白试。
        kept.push(...list.slice(i));
        diag({ at: 'outbox-defer', err: String(e?.message || e), remain: kept.length });
        break;
      }
      if (r.ok && payload?.ok) { sent++; continue; }        // 记下了 / noop，两种都算送达
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {              // 语义拒绝 ⇒ 重试无意义
        dropped++;
        diag({
          at: 'outbox-drop', status: r.status,
          why: String(payload?.error || payload?.reason || '').slice(0, 120),
          text: String(item.req?.text || '').slice(0, 60)
        });
        continue;
      }
      kept.push(item);                                      // 5xx/其它 ⇒ 留着
    }
    if (epoch !== outboxEpoch) return { sent, dropped, kept: outboxLoad().length, cancelled: true };
    const retained = new Set(kept.map(item => item.id));
    const acknowledged = new Set(list.filter(item => !retained.has(item.id)).map(item => item.id));
    const latest = outboxLoad().filter(item => !acknowledged.has(item.id));
    if (!outboxSave(latest)) return { sent, dropped, kept: outboxLoad().length, error: 'queue-save-failed' };
    if (sent || dropped) diag({ at: 'outbox-flush', sent, dropped, remain: latest.length });
    return { sent, dropped, kept: latest.length };
  } finally {
    outboxFlushing = false;
  }
}

let outboxTimer = null;

function startOutboxTimer() {
  if (outboxTimer) return;
  outboxTimer = setInterval(() => { flushOutbox().catch(() => { /* 静默 */ }); }, OUTBOX_FLUSH_GAP_MS);
  // 别让这个定时器把宿主进程钉住（Electron 主进程退出时）
  if (typeof outboxTimer.unref === 'function') outboxTimer.unref();
}

const LOCAL_HOST = '127.0.0.1';
/** 兜底 HTTP 的硬超时（宿主控制台可能在忙着重启，给足 3s 但仍必须有上限）。 */
const CONSOLE_TIMEOUT_MS = 3000;

/** 只接受 1..65535 的整数端口；字符串数字也认（配置里存成 "3210" 很常见）。 */
function validPort(v) {
  const n = typeof v === 'string' && v.trim() ? Number(v.trim()) : v;
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/**
 * 控制台端口：ctx.cfg.get('server.port') 优先，其次 ctx.config.get()?.server?.port。
 * 两条都是宿主受信接口（assembly.js 的 extensionContextCompat）；取不到 ⇒ null（= 不猜）。
 */
function consolePortOf(hostCtx) {
  for (const reader of [hostCtx?.cfg, hostCtx?.config]) {
    if (!reader || typeof reader.get !== 'function') continue;
    try {
      const port = validPort(reader.get('server.port'));
      if (port) return port;
    } catch { /* 读不动就当没有这个出口 */ }
    try {
      const port = validPort(reader.get()?.server?.port);
      if (port) return port;
    } catch { /* 同上 */ }
  }
  return null;
}

function normDir(p) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s || !path.isAbsolute(s)) return '';
  const abs = path.resolve(s);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

// The host console is a fallback for QQ builds without a native group directory.
// Verify the instance before reading names: the configured port can be reassigned.
async function readConsoleChannelNames(hostCtx) {
  // The current host activates plugins without its config/dataDir context.
  // Use only its explicit data root and the port declared in that root, then
  // verify /api/instances before reading any account metadata.
  const dataDir=hostCtx?.dataDir||process.env.QQ_AGENT_DATA_DIR;
  const mine = normDir(dataDir);
  if (!mine) return null;
  let port = consolePortOf(hostCtx)||validPort(process.env.QQ_AGENT_PORT);
  if(!port)try {port=validPort(JSON.parse(fs.readFileSync(path.join(dataDir,'config.json'),'utf8'))?.server?.port);}catch{}
  if (!port) return null;                                   // ② 没有可信端口就不猜
  const base = `http://${LOCAL_HOST}:${port}`;            // ② 只有本机
  const getJson = async (route) => {
    const r = await fetch(base + route, {
      method: 'GET',
      redirect: 'error',                                    // ② 不跟随跳转
      signal: AbortSignal.timeout(CONSOLE_TIMEOUT_MS),      // ② 3s 硬超时
      headers: { accept: 'application/json' }               // ② 不带 Authorization
    });
    if (!r || r.ok !== true) return null;
    try { return await r.json(); } catch { return null; }
  };

  const instances = await getJson('/api/instances');
  const self = Array.isArray(instances?.list) ? instances.list[0] : null;
  if (!self || self.self !== true || self.app !== 'qq-agent') return null;   // ③ 不是我自己
  const theirs = normDir(self.dataDir);
  if (theirs !== mine) {                                    // ④ 那是另一个账号的实例
    diag({ at: 'v1-channel-names-console-other-profile', port, want: mine, got: theirs });
    return null;
  }

  const groups = await getJson('/api/onebot/groups');
  if (!Array.isArray(groups?.groups)) return null;          // 形状不对 = 这一拍答不上来
  return groups.groups;
}

// Resolve the directory lazily and name only conversations observed by this host.
async function readHostChannelNames(hostCtx) {
  try {
    const store = hostCtx?.store ?? null;
    if (typeof store?.listChats !== 'function') return null;   // 纪律①：没有观察集就不猜
    const observed = new Set();
    // ⚠️ [by:WorkBuddy] 2026-11-12：上游新库的 `listChats()` 返**对象数组**
    //    （`{chatKey,lastActive,lastText,unread,count}`，见 `skills/manager.js` 的会话视图）。
    //    原来这里直接 `String(chat)` ⇒ 全部变成 `'[object Object]'` ⇒ 下面
    //    `observed.has('group:'+id)` 恒 false ⇒ **所有群都被跳过、一个名字也同步不出去**，
    //    而且不报错（只是场景显示名永远是 id）。protocol-v1.mjs 的 `chatKeysOf()`
    //    早就两种形状都认，这里必须同口径。
    for (const chat of store.listChats() || []) {
      const key = typeof chat === 'string' ? chat : String(chat?.chatKey ?? chat?.key ?? '').trim();
      if (key) observed.add(key);
    }

    // 纪律②：现场取，不缓存。纪律④：原生优先，有它就绝不到兜底。
    const onebot = hostCtx?.onebot ?? null;
    let list;
    if (onebot && typeof onebot.getGroupList === 'function') {
      if (onebot.connected === false) return null;            // 纪律④：断线不撞 RPC，也不外溢到兜底
      list = await onebot.getGroupList();
    } else if(onebot && typeof onebot.call==='function') {
      if(onebot.connected===false)return null;
      const response=await onebot.call('get_group_list');
      list=Array.isArray(response)?response:response?.data;
    } else {
      list = await readConsoleChannelNames(hostCtx);          // 兼容层恒 null ⇒ 本机控制台兜底
    }

    if (!Array.isArray(list)) return null;
    const out = [];
    for (const g of list) {
      const id = String(g?.id ?? g?.group_id ?? '').trim();
      const name = String(g?.name ?? g?.group_name ?? '').trim();
      if (!id || !name) continue;                             // 没名字就别占位
      if (name === id || name === 'group:' + id) continue;    // 纪律⑥：ID 形状的占位名不是名字
      if (!observed.has('group:' + id)) continue;             // 纪律①：没聊过的群不建场景
      out.push({ scope: { kind: 'group', id }, name });
    }
    return out;
  } catch (e) {
    diag({ at: 'v1-channel-names-error', err: String(e?.message || e) });
    return null;                                              // 纪律③：绝不抛
  }
}

/**
 * [by:WorkBuddy] 2026-11-12 · 把运行状态写进 `api.storage`，供设置面板显示。
 *
 * 为什么非要绕这一道：新库面板是**同源 iframe + `connect-src 'self'`**
 * （`src/skills/panel.js:189-204`），面板自己 fetch 不到 `127.0.0.1:8088`
 * （不同端口＝不同源），也没有洛版的 `ctx.call`。唯一被放行的动态数据通道是
 * `/plugin-panel/<id>/@data/storage.json` —— 也就是 `api.storage` 的落盘文件。
 *
 * 三条不许省的：
 *   · **不写 state/config**：`status` 那个 configSchema 键是洛版残留（`type:'internal'`），
 *     写它要走 `updateConfig` ⇒ 每 15 秒改一次 config.json + 一次全量 UI 刷新，纯浪费。
 *   · **health 探测带 2 秒硬超时**：这是 15 秒一次的定时器，服务挂掉时不能挂住自己。
 *   · **整段 catch**：快照是附属品。写失败最多是面板显示"没有快照"，绝不影响记忆同步。
 */
async function writeStatusSnapshot() {
  try {
    if (typeof hostApi?.storage?.set !== 'function') return;
    const bridge = v1Bridge;
    const base = baseURLOf(mvCfg());
    let reachable = false;
    let error = '';
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      reachable = r.ok === true;
    } catch (e) {
      error = String(e?.message || e);
    }
    let readiness = reachable ? 'unverified' : 'unreachable';
    let messageJournal = null;
    if (reachable && await bridge?.supports('space-readiness')) {
      try {
        const status = await bridge.request('readiness', undefined, 'GET');
        readiness = status.ready === true ? 'ready' : 'unavailable';
        messageJournal = status.messageJournal ?? null;
      } catch {
        readiness = 'unavailable';
      }
    }
    if (bridge !== v1Bridge) return;
    const st = bridge?.status?.() ?? null;
    hostApi.storage.set('status', {
      at: Date.now(),
      base,
      space: String(mvCfg().spaceId || ''),
      reachable,
      readiness,
      messageJournal,
      error,
      sync: st ? {
        pending: Number(st.pending) || 0,
        lastError: String(st.lastError || ''),
        droppedTerminal: Number(st.droppedTerminal) || 0,
        pendingFacts: st.pendingFacts,
        lastFactError: st.lastFactError,
        lastFactFailure: st.lastFactFailure,
        channelSyncError: String(st.channelSyncError || '')
      } : null
    });
  } catch { /* 见上：附属品 */ }
}

export function activate(ctx = {}) {
  // [by:WorkBuddy] 2026-11-13 · 补丁加载标记：热重载后 grep `mv-patch-loaded` 即可确认
  // 新代码真进了进程，而不是「改了盘、ESM 缓存还在跑旧版」这类静默失效。
  diag({ at: 'mv-patch-loaded', patch: 'search-timeout-retry-20261113' });
  // [by:WorkBuddy] 2026-12-06 · 同一条纪律：注入块里不再带 `<!--mv-inject-->` 与事件编号。
  diag({ at: 'mv-patch-loaded', patch: 'clean-inject-20261206' });
  // [by:WorkBuddy] 2026-11-12：上游新库走 `skillManager.activate(st.id)` **不带参数**，
  // 热重载路径也只给 `{reason}`。这里的 adoptHost 是容错不是必需 —— 真正的
  // store/onebot 由 `before-context` 与 `onMessage` 两个钩子送进来（见 hostCtx 注释）。
  adoptHost(ctx);
  if (protocolV1()) {
    deactivate();
    v1Store = hostCtx.store || null;
    // Bridge import carries a version query: the host hot-reload
    // only busts the ENTRY (`index.js` + `?t=`, `plugin-loader.js:812`), but
    // `./protocol-v1.mjs?v=...` is a DIFFERENT module URL => the bridge is re-evaluated too,
    // no full restart needed. The URL itself is still cached: change this `v=` value
    // whenever `protocol-v1.mjs` changes, or you get 'code changed, behavior did not'.
    v1Bridge = createProtocolBridge({
      config: mvCfg,
      dataDir: ctx.dataDir || hostDataDir(),
      // ⚠️ 传的是 liveStore 代理而不是当前 store：桥在构造期就把引用捕获了，
      //    而上游新库在 activate 这一刻还没有 store（见 hostCtx 注释）。
      //    代理的两个方法恒存在，桥里的 `if(!store?.listChats...)` 判据会通过，
      //    拿不到真 store 时返回空数组 = 这一拍没有可同步的会话，安全。
      store: liveStore,
      // 通道名同步的来源：宿主只读的群列表。名字只做场景显示名，与身份无关；
      // 回执没有 nameSyncSupported 就什么都不落：把旧服务的"收下了"当成功，等于永久记下
      // 服务从没采用过的名字 —— 之后连"名字改了"都判不出来。
      getChannelNames: () => readHostChannelNames(hostCtx)
    });
    // [by:WorkBuddy] 2026-11-12 · 每拍同步之后写一份运行状态快照给面板。
    // 面板拿不到服务（跨源），只能读 `api.storage` 的静态文件（见 hostApi 注释）。
    // 失败一律吞掉：快照是给人看的附属品，绝不该影响记忆同步。
    const sync=async()=>{
      await autostartService();
      await Promise.all([v1Bridge?.sync(), writeStatusSnapshot()]);
    };
    sync().catch(e=>diag({at:'v1-sync-error',error:String(e.message)}));
    v1Timer=setInterval(()=>sync().catch(()=>{}),15000);v1Timer.unref?.();
    return;
  }
  /* 宿主侧唯一的副作用：把数据面服务带起来（异步、静默、可用设置关掉）。 */
  autostartService().catch(() => { /* 静默降级 */ });
  probeFromHost().catch(() => { /* 诊断失败无所谓 */ });
  // 上次服务缺席时暂存的事实，等服务起来后补记；并起一个低频定时器兜住"服务后回来"。
  // 顺序：等 autostart 落地再回放（刚拉起的服务要几秒才 listen，早试只会白费一轮）。
  if (outboxStartupTimer) clearTimeout(outboxStartupTimer);
  outboxStartupTimer = setTimeout(() => { outboxStartupTimer = null; flushOutbox().catch(() => { /* 静默 */ }); }, 6000).unref?.();
  startOutboxTimer();
}

/** 启动诊断只检查 health，不生成或采用记忆。 */
async function probeFromHost() {
  const base = baseURLOf(mvCfg());
  diag({
    at: 'activate', pid: process.pid, fetchType: typeof fetch, base,
    electron: process.versions?.electron || null, node: process.versions?.node || null
  });
  try {
    const r1 = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2500) });
    diag({ at: 'activate-health', status: r1.status });
  } catch (e) {
    diag({ at: 'activate-health-err', err: String(e?.message || e) });
  }

}

export function deactivate() {
  if(v1Timer)clearInterval(v1Timer);v1Timer=null;
  v1Bridge?.stop();v1Bridge=null;v1Store=null;v1TriggerEvidence.clear();
  // 服务按 Agent 进程是否存活退出，插件热重载不结束服务。
  outboxEpoch++;
  for (const ac of outboxControllers) ac.abort();
  if (outboxStartupTimer) { clearTimeout(outboxStartupTimer); outboxStartupTimer = null; }
  if (outboxTimer) { clearInterval(outboxTimer); outboxTimer = null; }
}

// ── M2 注入（ADR-0009）· before-llm-messages 钩子 ────────────────────────────
//
// 每轮 LLM 请求前，把"人格属性句"追加进提示词。先例是 per-chat-persona
//（同样靠这个钩子零侵入改 messages）。三个用户拍板（2026-10-10）：
//   ① 形态 = 人格属性句（"她怕打雷"式，悄悄参考、不主动提及——服务端块头已带指令）
//   ② 条数对齐宿主"群友印象"机制（每人 2 条，服务端默认）；阈值 0.5（2026-10-13 按实测校准）
//   ③ 全群开（不设会话白名单；关总闸 = 面板里的 injectEnabled）
// ⚠️ 注入位置从 system 尾改为 **user 末尾**：动态内容挂在 system 尾
//    会切断 system 前缀缓存并连带废掉其后整条 user 消息（私聊实测 system LCP 95~98%）。
//    语义不变：都是"本轮在场的人 + 正在聊的话题"的参考句，放 user 尾部同等有效。
//    新树的 `markInitialSystemPrefix()`（compose 调 M4）仍在给 #0 system 打缓存标记
//    ⇒ 这条纪律在新树同样成立，别改回 system。
//
// 纪律：
//   · **热路径**：钩子每轮都被调 ⇒ 幂等（哨兵注释判重）+ 快（2.5s 超时；
//     超时/失败/服务缺席 ⇒ 静默跳过，绝不影响回复）。
//   · **零核心侵入**：只追加文本，不改任何既有消息。
//   · 人名解析只认「名字(QQ数字)」形态（宿主 prompt 的聊天行标准格式），
//     解析不出人就不带 people 调服务（服务端 SELF 属性仍可注入）。

// 服务端 `/inject` 的块头会带这个注释（`vec-memory src/core/inject.mjs:579`）。
// 2026-12-06 起本插件**不再把它写进消息**，只把它当「要剥掉的串」用
// （兜底路径 `p.block` / 旧 `/api/vec/inject` 都直接 replaceAll 掉）。
// 判重也不再看它了 —— 见 `alreadyHandled`。
const INJECT_SENTINEL = '<!--mv-inject-->';

/**
 * 轻量诊断落盘（宿主的插件 console 在打包环境里看不到，所以写文件）。
 *
 * 为什么放 `%TEMP%` 而**不放插件目录**：插件目录有文件监听，在里面写日志会触发
 * 热重载 → 重载又执行钩子 → 又写日志 ⇒ **重载风暴**（实测踩过）。
 * 新树的 `watchPlugins()`（`plugin-loader.js:1047`）同样是 `fs.watch(root,{recursive})`
 * ⇒ 这条纪律一字不改地继续有效。
 *
 * 它现在有两个消费方：注入链路的"每跳留痕"（排查"到底注入没有"），
 * 与 outbox 的入队/回放/丢弃记录（排查"没写进去的那条后来怎样了"）。
 *
 * `MV_DIAG_FILE` 只给 selftest 用（把留痕写进临时目录，别污染使用者那份日志）；
 * 生产环境不设它，落点仍是 `%TEMP%/mv-inject-diag.log`。
 */
const DIAG_FILE = String(process.env.MV_DIAG_FILE || '').trim()
  || path.join(os.tmpdir(), 'mv-inject-diag.log');
function diag(o) {
  try {
    if (fs.existsSync(DIAG_FILE) && fs.statSync(DIAG_FILE).size > 512 * 1024) fs.writeFileSync(DIAG_FILE, '');
    fs.appendFileSync(DIAG_FILE, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
  } catch { /* 诊断失败绝不影响业务 */ }
}

/** 聊天行「名字(QQ数字)」——与宿主 prompt 的历史标注格式对齐。 */
const PERSON_RE = /([^():\n【】〔〕]{1,32})[（(]QQ?(\d{5,11})[)）]/g;
const FETCH_TIMEOUT_MS = 2500;
/** 话题文本取尾部： recent 上下文对"现在聊什么"的代表性最好。 */
const TOPIC_CHARS = 600;
/** 「本轮触发批」的临时存放：`before-context` 写入 → `before-llm-messages` 读取。 */
const pendingTrigger = new Map();
const PENDING_MAX = 200;
const PENDING_TTL_MS = 60000;

/** 从 messages 的 user 侧解析参与者与话题文本（只读，不改 messages）。 */
function extractPeopleAndTopic(messages) {
  const users = (Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'user');
  const text = users.map((m) => contentToText(m.content)).join('\n');
  const people = [];
  const seen = new Set();
  for (const m of text.matchAll(PERSON_RE)) {
    const id = m[2];
    if (seen.has(id)) continue;
    seen.add(id);
    people.push({ id, name: m[1].trim() });
    if (people.length >= 12) break;
  }
  return { people, topic: text.slice(-TOPIC_CHARS) };
}

// ── 本轮触发批的临时存放（before-context 收、before-llm-messages 用）─────────
/**
 * Map 键 = chatKey。
 * 旧版用 `session.id`（同一 chatKey 上并发多轮时区分开）。新树**同群互斥**
 * （`refactor/README.md` §3.8 的运行时语义：防抖聚批 → 同群互斥 → 全局并发上限），
 * 且 `before-llm-messages` 的载荷里**没有 session** ⇒ 退到 chatKey，语义等价。
 * 键拼上 evidenceId 没有意义：两个钩子拿到的 id 形态不同（一个在数组里、一个是标量），
 * 而同群互斥已经保证了"一个会话同时只有一轮在跑"。
 */
function pendingKey(ctx = {}) {
  return String(ctx?.chatKey || '');
}

/** 取一条消息证据里的"谁"：新载荷 `sender:{id,name}`，旧载荷 `senderId/senderName` 都认。 */
function personOf(entry) {
  const rawId = String(entry?.sender?.id ?? entry?.senderId ?? '').replace(/^qq:/, '').trim();
  const name = String(entry?.sender?.name ?? entry?.senderName ?? '').trim();
  return { id: rawId, name };
}

/** 触发批 → `{ people, topic }`。people 取发送者 QQ 号，topic 取文本。 */
function collectFromEntries(entries) {
  const people = [];
  const seen = new Set();
  const texts = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    const t = String(e?.text ?? '').trim();
    if (t) texts.push(t);
    const { id, name } = personOf(e);
    if (!/^\d{5,15}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    people.push({ id, name });
    if (people.length >= 12) break;   // 刷屏群上限：再多也超不过服务端的 total 名额
  }
  return { people, topic: texts.join('\n') };
}

/** 清理：先删过期的，仍超量就整体清空（宁可少一次精确，不要无界增长）。 */
function prunePending() {
  if (pendingTrigger.size <= PENDING_MAX) return;
  const now = Date.now();
  for (const [k, v] of pendingTrigger) {
    if (now - Number(v?.at || 0) > PENDING_TTL_MS) pendingTrigger.delete(k);
  }
  if (pendingTrigger.size > PENDING_MAX) pendingTrigger.clear();
}

/** content 可能是字符串，也可能是带 `cache_control` 的段数组 ⇒ 统一取纯文本。 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : String(p?.text ?? ''))).join('');
  }
  return '';
}

/** 最后一条 system 的下标（-1 = 没有）。 */
function lastSystemIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'system') return i;
  }
  return -1;
}

/**
 * 最后一条 user 的下标（-1 = 没有）。注入目标。
 * 注入进 system 尾部 = 每轮变化的内容把 system 前缀缓存切断，
 * 且它后面的整条 user 消息（含冷历史）跟着全部 miss（序列化顺序 system 在前）。
 * 追加到 user 末尾只损失本来就每轮变的 volatile 区。
 */
function lastUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

/**
 * 追加到最后一个 user（找不到再退回 system，绝不丢注入）。
 * ⚠️ 两个必须按类型分支的理由（都在"带 `cache_control`"时炸）：
 *   · 数组时**不能** `String(content)` —— 会变成 `'[object Object]'`，人设整个没了；
 *   · 追加进**已有的** text 段会改前缀 ⇒ 白废那块缓存。所以数组时 push **新段**
 *     （前缀不变、缓存仍命中，代价只是新段不缓存 —— 它本来就每轮不同）。
 */
function appendToLastSystem(messages, block) {
  const idx = lastUserIndex(messages) >= 0
    ? lastUserIndex(messages)
    : lastSystemIndex(messages);
  if (idx < 0) {
    // user 和 system 都没有（正常构造下不会）：补到**最前**。
    messages.unshift({ role: 'user', content: block });
    return;
  }
  const m = messages[idx];
  if (Array.isArray(m.content)) {
    m.content.push({ type: 'text', text: `\n\n${block}` });
    return;
  }
  m.content = `${String(m.content ?? '').replace(/\s+$/, '')}\n\n${block}`;
}

// ── 幂等判据：不再往消息里塞文本哨兵 ──────────────────────────────────────
//
// [by:WorkBuddy] 2026-12-06 · 去掉注入块里的 `<!--mv-inject-->`。
//
// 原来判「这一轮已处理过」靠的是**消息正文里有没有那个注释**：
// `injectV1` 的 dup-skip、`injectMemories` 的 dup-skip、`maybeCheckpoint` 打标记，
// 三处都读它。代价是它真的进了提示词 —— 模型每轮白看一段 HTML 注释，任何「查看
// 本轮请求 / 注入记录」的视图也会把它原样显示出来。对机器无用，对人碍眼。
//
// 改成**看我们上一轮追加的尾巴还在不在**，语义与哨兵完全等价（哨兵就是尾巴的一部分）：
//   · 宿主每轮 `src/orchestrator.js:2023` 都**新建** `[{system},{user}]` ⇒ 本轮的
//     注入块只活在这一个数组里，下一轮自然消失 ⇒ 不会漏注入；
//   · 同一轮里钩子被调多次（tool 循环 / 收尾轮）时数组还是那个 ⇒ 末尾仍挂着上一条
//     尾巴 ⇒ 判为已处理，行为与哨兵时期一致；
//   · 检查点消息（`maybeCheckpoint`）也登记自己的尾巴，替掉它原来靠哨兵承担的
//     「本轮已处理」标记 —— 否则「注入 + 检查点」同一轮会注入两次。
// TTL 只防异常数据把一个会话永久堵死（正常情况下一轮几十秒就换新消息了）。
const INJECT_MARK_TTL_MS = 15 * 60 * 1000;
const injectMarks = new Map(); // chatKey -> { trails: string[], at: number }

function injectTargetIndex(messages) {
  const ui = lastUserIndex(messages);
  return ui >= 0 ? ui : lastSystemIndex(messages);
}

/** 这一轮是否已经处理过（注入过 / 打过检查点）。 */
function alreadyHandled(ctx = {}) {
  const messages = Array.isArray(ctx.messages) ? ctx.messages : [];
  if (!messages.length) return false;
  const key = String(ctx.chatKey || '') || '(no-chat)';
  const mark = injectMarks.get(key);
  if (!mark) return false;
  if (Date.now() - Number(mark.at || 0) > INJECT_MARK_TTL_MS) {
    injectMarks.delete(key);
    return false;
  }
  const idx = injectTargetIndex(messages);
  if (idx < 0) return false;
  const text = contentToText(messages[idx].content);
  // `includes` 而不是 `endsWith`：与旧哨兵判据（`contentToText(...).includes(SENTINEL)`）
  // **完全同口径**。endsWith 更"精确"，但别的插件在本钩子之后往同一条消息追加内容时
  // 就判不出来了 —— 那种情况下会变成同轮重复注入。
  return mark.trails.some((trail) => trail && text.includes(trail));
}

/** 登记「本轮已处理」，`trail` = 我们追加进消息末尾的那段原文。 */
function markHandled(ctx = {}, trail = '') {
  const t = String(trail || '');
  if (!t) return;
  const key = String(ctx.chatKey || '') || '(no-chat)';
  const at = Date.now();
  const prev = injectMarks.get(key);
  const trails = prev && at - Number(prev.at || 0) <= INJECT_MARK_TTL_MS ? prev.trails : [];
  if (!trails.includes(t)) trails.push(t);
  injectMarks.set(key, { trails: trails.slice(-8), at });
}

// ── 写侧触发：记忆检查点 ──────────────────────────────────────────────────
//
// 每 chatKey 每 N 轮（`rememberCheckpointEvery`，默认 4）追加一句回顾提醒。
// 何时调用、怎么填参数由各工具的描述说明。
// 边界（每条都刻意）：
//   · **按轮计数，不按 round 计数**：同一轮的多个 model round（工具循环、收尾轮、
//     末三轮提醒）只算一轮 —— 新树给了 `evidenceId`（一轮内恒定）作判据，
//     见文件头 ③。没有 evidenceId 时退回旧判据（末条 role==='user'）。
//   · 检查点消息**要登记进 `injectMarks`**（原来是自带 `INJECT_SENTINEL`，靠读侧
//     的哨兵判重）：否则同一轮的后续 round 里 lastUserIndex 已指向检查点消息，
//     末尾看不到注入尾巴 ⇒ 注入块再叠一次。登记后语义不变：
//     「本轮已注入」推广为「本轮已处理」。
//   · 模型真调了 remember（`after-tool`）⇒ 计数清零：刚响应过提醒，节律重新起算。
//   · 失败一律静默 —— 与读侧同一条纪律：记忆的故障不能变成聊天的故障。

const CHECKPOINT_EVERY_DEFAULT = 4;
const CHECKPOINT_TEXT = '【回头想想】回看最近对话，有值得记下或纠正的信息就用对应记忆工具，然后继续回复。';

/**
 * 每 chatKey 的轮计数：`{ [chatKey]: { turns, lastAt, lastEvidenceId } }`。
 * 内存为准，每次计数都落盘（理由见下方）。
 * `lastEvidenceId` 是 0.27.0 新增：同一轮的多 round 只计一次（文件头 ③）。
 */
const checkpointTurns = new Map();

function checkpointStateFile() {
  return path.join(hostDataDir(), 'memory-vec-checkpoint-state.json');
}

/** 原子写（tmp+rename）。状态丢得起：大不了重新计 10 轮，绝不让它影响聊天。 */
function checkpointSave() {
  try {
    const obj = {};
    for (const [k, v] of checkpointTurns) obj[k] = v;
    const f = checkpointStateFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, f);
  } catch { /* 这文件只影响节律，不影响功能 */ }
}

function checkpointLoad() {
  try {
    const obj = JSON.parse(fs.readFileSync(checkpointStateFile(), 'utf8'));
    for (const [k, v] of Object.entries(obj || {})) {
      if (v && Number.isFinite(v.turns) && v.turns > 0) {
        checkpointTurns.set(k, {
          turns: v.turns,
          lastAt: Number(v.lastAt) || 0,
          lastEvidenceId: String(v.lastEvidenceId || '')
        });
      }
    }
  } catch { /* 首次没有 / 损坏 ⇒ 从零开始 */ }
}
checkpointLoad();

/**
 * 轮首判断节律，到点就往 messages 末尾追加检查点。
 * 新树判据 = evidenceId（同一轮多 round 只计一次）；没有 evidenceId 时退回
 * "末条 role==='user'"（旧判据，防御用）。
 */
function maybeCheckpoint(ctx = {}) {
  try {
    const messages = ctx.messages;
    if (!Array.isArray(messages) || !messages.length) return;
    const key = String(ctx.chatKey || '') || '(no-chat)';
    const turnId = String(ctx.evidenceId || '');
    const st = checkpointTurns.get(key) || { turns: 0, lastAt: 0, lastEvidenceId: '' };
    // ★ 同一轮的后续 round（工具循环 / 收尾轮 / 末三轮提醒）→ 已经计过，直接走。
    if (turnId && st.lastEvidenceId === turnId) return;
    if (!turnId) {
      const last = messages[messages.length - 1];
      if (!last || last.role !== 'user') return; // 工具循环的后续 round 末条是 tool
    }
    // 「记人」常驻节（0.28.0）：与检查点频次无关，同轮首 round 追加一次（独立哨兵判重）。
    if (mvCfg().rememberCheckpointEnabled === false) return;
    const n = Number(mvCfg().rememberCheckpointEvery);
    const every = Number.isFinite(n) && n > 0 ? Math.floor(n) : CHECKPOINT_EVERY_DEFAULT;
    st.turns += 1;
    st.lastEvidenceId = turnId;
    // ⚠️ 每次自增都落盘：宿主 `watchPlugins` 对 `plugins/` **递归**监听
    //    （`plugin-loader.js:1078`），任何文件变动都会 `loadPlugins()` 全量重载，
    //    而加载用 `import(?t=Date.now())` 重新求值 ⇒ **模块级 `checkpointTurns` 被清零**。
    //    只在本文件触发时落盘的旧写法 ⇒ 计数活不过一次热重载 ⇒ 真实会话永远攒不到 N 轮。
    //    代价：每轮一条小 JSON 原子写，可忽略。
    if (st.turns < every) { checkpointTurns.set(key, st); checkpointSave(); return; }
    st.turns = 0;
    st.lastAt = Date.now();
    checkpointTurns.set(key, st);
    checkpointSave();
    messages.push({ role: 'user', content: CHECKPOINT_TEXT });
    markHandled(ctx, CHECKPOINT_TEXT);
    diag({ at: 'checkpoint', chatKey: key, every, evidenceId: turnId, msgs: messages.length });
  } catch { /* 与读侧同一条纪律：记忆的故障不能变成聊天的故障 */ }
}

/**
 * 读侧注入主体：把向量记忆的人格属性句追加进最后一个 user。
 * 内部全程 try/catch 静默 —— 注入失败绝不能影响回复。
 * 与写侧检查点共用同一个钩子（先注入再数轮，顺序不能反：检查点会改变
 * lastUserIndex 的指向，且它自带哨兵）。
 */
/**
 * 把面板上的四个「注入条数 / 阈值」键透传给 `/inject`（`0.27.1` 修静默失败）。
 *
 * 为什么必须显式传：服务端 `router.mjs` 里 `const s = rt.settings` —— 决策用的是**服务端自己的**
 * settings，而面板写的是**宿主** config.json（两个文件互不相干）。不传就等于「面板上改了不生效」，
 * 而界面上又写着「默认 2 / 默认 8」，用户没有任何办法察觉改了个寂寞 ⇒ 静默失败。
 * 服务端 `/inject` 的契约（`router.mjs:701`）本来就留了 `perPerson? / total? / minScore? / mode?`
 * 覆盖口，所以这里只需透传，服务端一行都不用动。
 *
 * 「未设」的口径与面板数值框留空、`resolveMinScore`（`n <= 0` 直接跳过）保持一致：
 * 0 / 非数 / 越界一律**不发**，让服务端回落到它自己的默认值（2 / 8 / 0.5 / boost）。
 * 这样历史上存量的 `injectTotal: 0`、`injectPerPerson: 0` 不会反过来把条数压成 1 条。
 */
function injectOverrides(cfg) {
  const o = {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
  const perPerson = num(cfg.injectPerPerson);
  if (perPerson >= 1 && perPerson <= 6) o.perPerson = perPerson;
  const total = num(cfg.injectTotal);
  if (total >= 1 && total <= 24) o.total = total;
  const minScore = num(cfg.injectThreshold);
  if (minScore > 0 && minScore <= 1) o.minScore = minScore;
  // 只有这两个值是合法枚举时才传；面板是下拉框，正常情况下不会脏。
  if (cfg.injectMode === 'hard' || cfg.injectMode === 'boost') o.mode = cfg.injectMode;
  // 档案跨场合（`0.27.2`，2026-10-18 拍板）。**只在它是布尔时才传**：
  // 未配置（undefined）⇒ 不传 ⇒ 服务端用它自己的默认（`profileCrossScope: true`）。
  // ⚠️ 但一旦面板上**取消勾选**，这里必须把 `false` 送出去 —— 服务端用
  //    `'profileCrossScope' in body` 判断「有没有被显式覆盖」，不传 `false` 就关不掉，
  //    而且关的动作**没有任何报错**（档案照旧跨场合注入）。
  //    反过来，如果像上面几个数值键那样「非合法值一律不发」，`false` 会被当成"未设"
  //    ⇒ 用户点了取消、提示"已保存"、行为没变。这是本节唯一不能套用「未设=不发」口径的键。
  if (typeof cfg.profileCrossScope === 'boolean') o.profileCrossScope = cfg.profileCrossScope;
  // ── 跨会话近况（`0.27.4`，`ADR-0043`）────────────────────────────────────────
  // 三个布尔开关**都必须能发出 `false`**（同 `profileCrossScope` 的理由：服务端用
  // `hasOwnProperty(body,k)` 判显式覆盖）。特别是 `crossChatIncludePrivate` ——
  // 它是"私聊内容能不能进群"的那道闸，默认 false 意味着**服务端默认值是 false**，
  // 这里不发也不会出错；但面板一旦勾上再取消，不发 `false` 就永远关不掉。
  for (const k of ['crossChatEnabled', 'crossChatInPrivate', 'crossChatInGroup', 'crossChatIncludePrivate']) {
    if (typeof cfg[k] === 'boolean') o[k] = cfg[k];
  }
  // 三个数值键走「未设=不发」的老口径（0 / 非数 / 越界一律不发，让服务端用默认）。
  const minutes = num(cfg.crossChatMinutes);
  if (minutes >= 1 && minutes <= 240) o.crossChatMinutes = minutes;
  const maxChats = num(cfg.crossChatMaxChats);
  if (maxChats >= 1 && maxChats <= 8) o.crossChatMaxChats = maxChats;
  const maxChars = num(cfg.crossChatMaxChars);
  if (maxChars >= 40 && maxChars <= 600) o.crossChatMaxChars = maxChars;
  return o;
}

async function injectMemories(ctx = {}) {
  const messages = ctx.messages;
  try {
    diag({ at: 'called', chatKey: String(ctx.chatKey || ''), isArr: Array.isArray(messages), msgs: Array.isArray(messages) ? messages.length : -1 });
    if (!Array.isArray(messages) || !messages.length) return;
    const cfg = mvCfg();
    if (cfg.injectEnabled === false) { diag({ at: 'gate-off' }); return; } // 总闸（面板可关）；默认全群开

    // 幂等：同一轮里钩子会被调多次（每个 round 一次），注入过就提前退出
    // —— 既防重复文本，也省掉后续 round 的 /inject 往返。
    // 判据看「上一条注入的尾巴还在不在」（`alreadyHandled`），不再靠正文里的注释：
    // 用 contentToText 而**不是** `String(content)` —— 带 cache_control 时 content
    // 是数组，`String([obj])` = `'[object Object]'` ⇒ 永远判不出来 ⇒ 防重失效。
    if (alreadyHandled(ctx)) { diag({ at: 'dup-skip' }); return; }

    // 在场的人 + 话题：优先**触发批**（精确），拿不到才退回从 messages 正则抠。
    const key = pendingKey(ctx);
    const info = key ? pendingTrigger.get(key) : null;
    const fresh = info && Date.now() - Number(info.at || 0) <= PENDING_TTL_MS ? info : null;
    let people = fresh?.people || [];
    let topic = fresh?.topic || '';
    if (!people.length && !topic) {
      const fb = extractPeopleAndTopic(messages);
      people = fb.people;
      topic = fb.topic;
    }
    // 新树的 plan 带一个短话题标签（`ActionPlan.topic`）；只在正则兜底也没捞到文本时用。
    if (!topic && ctx.plan?.topic) topic = String(ctx.plan.topic);

    const base = baseURLOf(cfg);
    const ac = new AbortController();
    const epoch = outboxEpoch;
    outboxControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    let payload;
    try {
      const r = await fetch(`${base}/api/vec/inject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatKey: String(ctx.chatKey || ''),
          rehearsal: 'deferred',
          purpose: 'automatic',
          topic: topic.slice(-TOPIC_CHARS),
          people,
          ...injectOverrides(cfg) // 面板的条数 / 阈值 / 模式（见 injectOverrides 注释）
        }),
        signal: ac.signal
      });
      if (!r.ok) { diag({ at: 'http-not-ok', status: r.status }); return; } // 非 200 一律静默（服务的问题不该变成群里的故障）
      payload = await r.json();
    } finally {
      clearTimeout(timer);
      outboxControllers.delete(ac);
    }
    if (ac.signal.aborted || epoch !== outboxEpoch) return;
    if (payload?.ok !== true) { diag({ at: 'inject-rejected', reason: payload?.error || 'invalid-envelope' }); return; }
    const rawBlock = String(payload?.block || '');
    if (!rawBlock || !payload?.injected) {
      diag({ at: 'empty', injected: payload?.injected, blockLen: rawBlock.length, simNote: payload?.simNote, people: people.length, topicLen: topic.length,
        // 跨会话段为什么空（`ADR-0043`）：`disabled` / `no-chat-key` / `private-target-off` /
        // `no-fresh-other-chat` / `messages-dir-unreadable`。不回报的话，
        // "群里没人说话"与"存档读不到"在这里长得一模一样。
        crossReason: payload?.crossChat?.reason || null });
      return;
    }

    // ★ 0.27.0 加固留下的哨兵，2026-12-06 移除：服务端的块本来以 `<!--mv-inject-->`
    //   开头（`vec-memory src/core/inject.mjs:579`），那是它的实现细节，不该原样进提示词。
    //   这里只把它**剥掉**（服务端哪天不带了就当没有），幂等改由 `markHandled` 承担。
    const block = String(rawBlock).replaceAll(INJECT_SENTINEL, '').trim();
    if (!block) return;

    appendToLastSystem(messages, block); // Adoption = appended to this round's messages.
    markHandled(ctx, block);
    if (payload.receipt) {
      // A lost confirmation undercounts rehearsal; it must never delay the reply.
      fetch(`${base}/api/vec/inject/ack`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt: payload.receipt, chatKey: String(ctx.chatKey || '') }),
        signal: AbortSignal.timeout(500)
      }).catch(error => diag({ at: 'inject-ack-failed', err: String(error.message) }));
    }
    // ★ 0.27.0：这里**不再**回写会话存档（旧版 syncSessionRecord）。
    //   新树在 llm 调用边界上有 `apps/server/ui-preview.js` 抄的就是改完之后的入参
    //   （装配在 `assembly.js:1598`），钩子只要把 messages 改对，控制台自然看得见。
    diag({ at: 'injected', lines: (payload.lines || []).length, blockLen: block.length, people: people.length,
      crossChat: payload?.crossChat?.applied === true, crossSources: (payload?.crossChat?.sources || []).length });
  } catch (err) {
    /* 静默：注入失败绝不能影响回复本身。 */
    diag({ at: 'error', err: String(err?.message || err) });
  }
}

// [by:WorkBuddy] 2026-11-11 · recall 超时改成「两次尝试、总预算 4.6s」。
//
// 原来单次 2500ms、失败只写 diag 不重试 ⇒ 服务在回填/建索引时偶发 abort，
// 那一轮就静默不注入（实测 11-11 号A 8/31、号B 1/15 的漏注入都是这个）。
// 钩子总预算 5000ms（`plugin-loader.js:1015` 的 `${kind} 超时（5000ms）`），
// 所以不能简单把单次提到 5s —— 那等于把整个钩子卡死。改成第一次 2000ms
// （正常 recall 多在 1s 内返回），失败再给 2600ms，最坏 4.6s 仍留 400ms 余量。
// [by:WorkBuddy] 2026-12-01 — 第一次从 2000ms 提到 2600ms。
// 服务端在「词面接不住 / 问句点名了谁」时会多走一次向量精排（预算 1500ms），
// 实测热态单次 recall 1.6s 左右，2000ms 卡得太死会偶发放弃、注入变空。
// 第二次相应压到 2200ms，总预算仍是 4.8s，给 5000ms 的钩子超时留 200ms。
// [by:WorkBuddy] 2026-12-02 — [2600,2200] → [3000,1700]。
// 服务端自动注入的向量预算现在是 2200ms（候选行 20→10 之后实测热态 1.2~2.1s），
// 2600 只留 400ms 余量 ⇒ 实测 12 轮里有 1 轮卡在 3.15s 直接放弃、注入变空。
// 首次给 3000；失败再补一次 1700（两次合计 4.7s，钩子预算 5s 内）。
const RECALL_ATTEMPT_MS = [3000, 1700];

// [by:WorkBuddy] 2026-11-13 · 手动检索（`memory-vec__search`）不该沿用适配层的 2500ms
// 默认超时。`protocol-v1.mjs:52` 的 `request()` 默认 2500ms，`toolV1('search')` 一直是
// 三参数调用（不传 timeoutMs）且**零重试**；自动注入那条路反而有 2000+2600 两次机会
// （受 before-context 钩子 5s 预算限制，见上面注释）。工具调用没有这个预算，却更严苛。
//
// 后果：服务刚被 `autostartService()` 拉起、后台在跑事件升长期/重建索引时，recall 常
// >2.5s ⇒ AbortController 掐断 ⇒ `toolV1` 的 catch 原样吐出
// 「记忆操作失败：This operation was aborted」，看起来极像"记忆库没启动"，但 /health
// 是 200。实测（11-13 19:56–19:58）连续 5 轮两次注入重试全部 abort，服务 PID 95616
// 19:51:41 就在跑；20:0x 复测 recall 571~1546ms 全 200。
// ⇒ 工具侧给两次 4000ms（总 8s，只对超时类错误重试），并把 abort 翻成能诊断的人话。
const SEARCH_ATTEMPT_MS = [4000, 4000];

/** 工具侧 recall：只对「超时/abort」重试，业务错误（HTTP 4xx/5xx、参数错）立刻抛。 */
async function toolRecall(body) {
  const bridge = v1Bridge;
  let lastErr = null;
  for (const ms of SEARCH_ATTEMPT_MS) {
    if (bridge !== v1Bridge) throw Error('记忆适配层已重载，请重试');
    try {
      return await bridge.request('recall', body, 'POST', ms);
    } catch (e) {
      lastErr = e;
      if (!/aborted|timeout|超时/i.test(String(e?.message ?? e))) throw e;
    }
    diag({ at: 'v1-search-retry', timeoutMs: ms, error: String(lastErr?.message ?? lastErr ?? 'empty') });
  }
  throw lastErr || Error('记忆库没有响应');
}


// [by:WorkBuddy] 2026-12-01 · 自动注入的名额从写死 1 提到 3，并把渲染改成逐条多行。
//
// 原来 body 写死 `limit:1`（服务端 `service.mjs:504` 在 `purpose:'automatic'` 且
// `natural!==true` 时也硬编码 1），再加上只渲染 `lead` 一条 ⇒ **每轮永远只有 1 条**，
// 空间设置里的 `injectPerPerson:4 / injectTotal:12` 完全被架空，表现为「记忆库有货，
// 注入里看不见」。
//
// 上限是服务端定的：`natural-recall.mjs:17` 的 `naturalRecallLimit` =
// `min(3, max(1, naturalLimit ?? limit))` ⇒ 传 4 也只给 3，这里的 3 与它对齐。
const AUTO_INJECT_LIMIT = 3;

/** 层标签：让模型分得清「提醒」「印象」「记忆」的效力差别。 */
const INJECT_LAYER_LABEL = { observation: '提醒', recent: '近期记忆', subject: '印象', semantic: '记忆', profile: '档案' };

/**
 * 从服务端返回的 items 里选举真正要注入的条目。
 * 规则：`observation`（提醒类）**只留第一条并置顶**，剩下名额按服务端已有顺序补。
 * 服务端已按 `observation>recent>subject>semantic` + 分数排过序，这里只做名额再分配，
 * 避免两条提醒把三个名额吃光。
 */
function pickInjectItems(items, cap) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const obs = list.find((item) => item.layer === 'observation');
  const out = [];
  if (obs) out.push(obs);
  for (const item of list) {
    if (out.length >= cap) break;
    if (item.layer === 'observation') continue;   // 提醒类只留第一条，其余名额让给内容层
    out.push(item);
  }
  return out.slice(0, cap);
}

const pendingMemoryAdoptions = new Map();
async function injectV1(ctx) {
  if(!v1Bridge || mvCfg().injectEnabled===false || !Array.isArray(ctx.messages))return;
  // [by:WorkBuddy] 2026-11-13 · 判重改回同一个哨兵，删掉冗余的 `<!--mv-v1-->`。
  // [by:WorkBuddy] 2026-12-06 · 哨兵整个撤掉：它每轮都进提示词（模型白看），
  //   而且任何「本轮请求」类视图都会把它显示出来。判重改由 `alreadyHandled` 承担
  //   （看上一轮追加的尾巴还在不在，语义等价 —— 见其上方注释）。
  // ⚠️ 判重失效的代价：钩子每 round 调一次，重复注入约 90 token × N 轮。
  //    所以 `alreadyHandled` 必须在**任何 await 之前**调（下面这行）。
  if(alreadyHandled(ctx))return;
  const bridge=v1Bridge;
  const started=performance.now();
  const natural=await bridge.supports('natural-recall');
  if(bridge!==v1Bridge || !protocolV1())return;
  const recent=await bridge.supports('recent-memory');
  const topic=recent ? (ctx.triggerEntries||[]).filter(row=>!row.self&&!row.recalled)
    .map(row=>String(row.text||'')).join('\n').slice(-TOPIC_CHARS) : extractPeopleAndTopic(ctx.messages).topic;
  const contextual = natural && await bridge.supports('contextual-recall');
  const context = contextual ? recallContext(ctx, ctx.store || hostCtx.store || v1Store) : {};
  const cap = contextual ? 8 : AUTO_INJECT_LIMIT;
  const body={agentView:true,limit:cap,...(contextual ? {context,displayOnly:true} : {}),query:topic,conversationId:ctx.chatKey,scope:scopeOf(ctx.chatKey),purpose:'automatic',...(natural?{natural:true}:{})};
  let p=null,lastErr=null;
  for(const ms of RECALL_ATTEMPT_MS){
    try { p=await bridge.request('recall',lastErr && contextual ? {...body,mode:'keyword'} : body,'POST',ms); }
    catch(e){ lastErr=e; }
    if(bridge!==v1Bridge || !protocolV1())return;
    if(p)break;
    diag({at:'v1-recall-retry',timeoutMs:ms,error:String(lastErr?.message??lastErr??'empty')});
  }
  if(!p){ diag({at:'v1-recall-error',error:String(lastErr?.message??lastErr??'empty'),attempts:RECALL_ATTEMPT_MS.length}); return; }
  const allItems=Array.isArray(p.items)?p.items:[];
  const reminder=allItems.some(item=>item.layer==='observation');
  const picks=pickInjectItems(allItems,cap);
  diag({at:'v1-natural-recall',reminder,items:allItems.length,picked:picks.length,ms:performance.now()-started});
  const lead=picks[0];
  const experience = !reminder && (contextual || lead?.layer !== 'recent') && await automaticExperience(bridge, mvCfg(), ctx, v1TriggerEvidence.get(ctx.chatKey),
    item => hostApi?.capability?.('work-order.procedure-for-experience', { chatKey:ctx.chatKey, id:item.id, revision:item.revision }));
  if (bridge !== v1Bridge || !protocolV1()) return;
  const excerptOf=value=>{const s=String(value||'').trim();return s.length>180?s.slice(0,179)+'…':s;};
  const lines=[];
  for(let i=0;i<picks.length;i++){
    const item=picks[i];
    const bodyText=excerptOf(item.text);
    if(!bodyText)continue;
    const label=INJECT_LAYER_LABEL[item.layer]||'记忆';
    // 标签只放「这一条是什么」，不再带内部编号。
    // 原来 `recent` 层会把事件编号拼进去（`【近期记忆｜event:evt_group_…_1793…_1】`），
    // 那是排障用的主键，模型用不上、人看着是噪声，而且已经写进会话存档了。
    // 编号仍留在 diag / adoption 上报里（那边走 `item.id`），不影响追溯。
    const head=`【${label}】`;
    const ref=item.layer==='recent'?item.sourceRefs?.find(source=>source.excerpt):null;
    lines.push(`${head}${bodyText}${ref?`\n原话摘录：${ref.excerpt}`:''}`);
  }
  if(experience) lines.push('【经验】'+excerptOf(experience));
  // 一条都渲染不出来（老服务端只回 block）⇒ 退回整块，保证不会因改版变成零注入
  const display=lines.length?lines.join('\n'):String(p.block||'').replaceAll(INJECT_SENTINEL,'').trim();
  if(!display)return;
  appendToLastSystem(ctx.messages, display);
  markHandled(ctx, display);

  // [by:WorkBuddy] 2026-12-06 · 让「这一轮到底注入了什么」在会话页看得见。
  //
  // 注入本身是并进**最后一条 user 消息的末尾**（见上面的 appendToLastSystem），会话页
  // 没有这个位置，所以在这里补一条同位置的记录：appendIncoming 追加到末尾 =
  // 群友消息之后、机器人回复之前 —— 正好是这次注入真正生效的地方。
  //
  // 随后 markRecalled 把它置 recalled=true + read=true：
  //   · `src/prompt.js:846` 有一行 `messages.filter(m => !m.recalled)` ⇒ **不会**被下一轮
  //     当成聊天记录重复带上（否则每轮都会多一份记忆，且哨兵判重只能兜住同一轮）；
  //   · 也不再计入未读 / 触发批（markRecalled 顺手置 read）。
  //
  // senderId 固定 'mv-inject'，由 protocol-v1.mjs 的 syncChats 跳过 —— 否则这条「记忆」
  // 会被当成群友发言同步进记忆库，自己污染自己。
  // 整段失败只吞掉：会话页可见性属于附加能力，不该影响注入本身。
  try {
    const st = ctx.store || hostCtx.store || v1Store;
    const chat = String(ctx.chatKey || '');
    if (st?.appendIncoming && st?.markRecalled && chat) {
      const mid = `mv-inject:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
      st.appendIncoming(chat, { mid, ts: Date.now(), senderId: 'mv-inject', senderName: '记忆注入', text: display });
      st.markRecalled(chat, mid);
    }
  } catch { /* 附加能力，失败不影响注入 */ }
  if(p.receiptId) {
    // 只上报真正落进 prompt 的条目；走 block 兜底时 picks 全算采用
    const adoptedItems=lines.length?picks.filter(item=>item.id&&excerptOf(item.text)):picks.filter(item=>item.id);
    const immediate=adoptedItems.filter(item=>item.layer!=='recent').map(item=>item.id);
    // 展示和实际使用分开。新版只在主动查阅原文时强化近期记忆。
    const deferred=contextual ? [] : adoptedItems.filter(item=>item.layer==='recent').map(item=>item.id);
    if(immediate.length) bridge.request('adoptions',{receiptId:p.receiptId,itemIds:immediate}).catch(()=>{});
    if(deferred.length&&ctx.sessionId) {
      const at=Date.now();
      for(const [id,pending] of pendingMemoryAdoptions) if(at-pending.at>900000)pendingMemoryAdoptions.delete(id);
      pendingMemoryAdoptions.set(ctx.sessionId,{bridge,receipt:{receiptId:p.receiptId,itemIds:deferred},at});
    }
  }
}

// [by:WorkBuddy] 2026-11-11 · 曾想在这里回写 `ctx.session.userPrompt`，实测**无效**，已移除。
// 原因：`sdk-services.js:403` 把 session 传成 `sanitizeSdkValue(payload.session)` 的**副本**，
// 且 `plugin-loader.js:1028` 的 mutable 白名单只有 before-llm-messages 的 `messages`，
// `session` 即使被改也不会回写宿主。回写改在宿主侧：`src/kernel/agent-runner.js:118`。
function resolveV1Evidence(ctx, explicit) {
  const chat=String(ctx.chatKey||'');
  if (explicit!==undefined && (!Array.isArray(explicit)||explicit.some(x=>typeof x!=='string')))throw Error('evidence 应为消息编号数组');
  // ⚠️ [by:WorkBuddy] 2026-11-12：上游新库 activate 不带 ctx ⇒ `v1Store` 恒为 null。
  //    必须再退到钩子里捕到的 `hostCtx.store`，否则这里恒返回 [] ⇒ remember 永远
  //    报「还没有可核对的用户原话」（看起来像模型没给证据，实则读不到会话）。
  const store=ctx.store||hostCtx.store||v1Store;if(!store?.recent)return [];
  const rows=store.recent(chat,{limit:500,includeSelf:true});
  const byLocalId = id => store.findByLocalId?.(chat, id) ?? rows.find(row => String(row.id) === id);
  const isUser = row => row && !row.self && !row.recalled;
  if (explicit?.length) {
    const resolved = explicit.map(reference => {
      const value = reference.trim();
      const scoped = value.startsWith(chat + ':');
      const id = (scoped ? value.slice(chat.length + 1) : value).replace(/^#/, '');
      if (!/^-?\d+$/.test(id)) throw Error('证据必须是当前会话的 #消息编号或 QQ 消息编号。');
      const row = byLocalId(id) ?? (scoped ? null :
        store.findByMid?.(chat, id) ?? rows.find(entry => String(entry.mid) === id));
      if (!isUser(row)) throw Error('找不到当前会话中这条可核对的用户原话，请使用聊天中的 #消息编号。');
      return row;
    });
    return [...new Map(resolved.map(row => [String(row.id), row])).values()];
  }
  const triggers=[...(v1TriggerEvidence.get(chat)||[])];
  if(ctx.evidenceId!=null){const raw=String(ctx.evidenceId);triggers.push({id:raw.startsWith(chat+':')?raw.slice(chat.length+1):raw,senderId:ctx.senderId});}
  return [...new Set(triggers.flatMap(trigger=>{
    const row=byLocalId(String(trigger.id));
    const expectedSender=trigger.senderId??trigger.sender?.id;
    if(!isUser(row)||(expectedSender!=null&&String(row.senderId??row.sender?.id)!==String(expectedSender)))return [];
    return [row];
  }))];
}
async function toolV1(kind,ctx,args) {
  try {
    if(!v1Bridge)throw Error('通用协议适配层未启动');
    const conversationId=String(ctx.chatKey||'');const scope=scopeOf(conversationId);
    if(kind.startsWith('recent-')) {
      const bridge=v1Bridge;
      if(!await bridge.supports('recent-memory'))throw Error('当前记忆库尚未启用近期记忆。');
      if(kind==='recent-query') {
        const p=await bridge.request('recent-memory/query',{scope,query:args.query,mode:args.mode},'POST',5000);
        if(p.degraded)return {content:'长期语义检索暂不可用，可以先按关键词找回近期记忆。',isError:true};
        return {content:p.items?.length ? JSON.stringify(p.items) : '未找到相关记忆。',isError:false};
      }
      if(kind==='recent-source') {
        const p=await bridge.request('recent-memory/source',{scope,id:args.id,sourceIndex:args.sourceIndex},'POST',8000);
        return {content:JSON.stringify(p),isError:false};
      }
      // [by:DS] 2026-12-01 — 写侧上线至今 0 条成功记录，而读侧（memory_source）是通的，
      // 说明工具可见、bridge 正常，断点在"取证据"这一步。这里补上诊断：到底是没有
      // 本轮触发消息（取不到会话）、还是模型没给编号 —— 两者的修法完全不同，
      // 而旧文案把两者都说成"请提供编号"，把读不到会话伪装成模型偷懒。
      const resolved=resolveV1Evidence(ctx,args.evidence);
      if(!resolved.length){
        diag({at:'recent-write-no-evidence',chatKey:String(ctx.chatKey||''),
          explicit:Array.isArray(args.evidence)?args.evidence.length:null,
          hasStore:!!(ctx.store||hostCtx.store||v1Store),
          triggers:(v1TriggerEvidence.get(String(ctx.chatKey||''))||[]).length,
          evidenceId:ctx.evidenceId??null});
        throw Error('没拿到可核对的用户原话：本轮触发的用户消息读不到（不是你漏给编号）。请原样重试一次；仍失败就告诉用户这条没记住。');
      }
      const evidence=resolved.slice(0,4);
      const evidenceIds=await bridge.syncEvidence(evidence.map(row=>messageOf(row,conversationId)));
      const payload={scope,title:args.title,detail:args.detail,tags:args.tags,evidenceIds};
      const operationId=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const p=await bridge.request('recent-memory',{...payload,operationId},'POST',10000);
      diag({at:'recent-write-ok',chatKey:conversationId,id:p?.id||null,evidence:evidenceIds.length});
      return {content:JSON.stringify(p),isError:false};
    }
    if(kind==='search') {
      const bridge=v1Bridge;
      if(args.chatKey && args.chatKey!==conversationId)throw Error('独立协议只搜索当前场合，请在目标会话中查询。');
      const context = await bridge.supports('contextual-recall')
        ? recallContext({...ctx, triggerEntries:ctx.triggerEntries || v1TriggerEvidence.get(conversationId)}, ctx.store || hostCtx.store || v1Store) : null;
      const body={agentView:true,...(context ? {context,displayOnly:true} : {}),query:String(args.q||args.query||''),conversationId,scope,purpose:'query',...(args.userId?{actorIds:[String(args.userId)]}:{}),limit:Math.min(8,Math.max(1,Number(args.k)||3))};
      const p=await toolRecall(body);
      const lines=(p.items||[]).slice(0,body.limit).map(i=>String(i.text||'').slice(0,240)).filter(Boolean);
      return {content:lines.join('\n') || p.block?.slice(0,body.limit*240) || '未找到相关记忆。',isError:false};
    }
    if(kind==='scene-query'){const p=await v1Bridge.request('workspace',{action:args.sceneId?'query':'scenes',scope,sceneId:args.sceneId});return {content:JSON.stringify(p),isError:false};}
    const evidence = resolveV1Evidence(ctx,args.evidence);
    if (!evidence.length) throw Error('还没有可核对的用户原话。请给 evidence 传聊天中的 #消息编号，再试一次；不要编造编号。');
    const bridge = v1Bridge;
    const messages = evidence.map(row => messageOf(row, conversationId));
    if (kind === 'remember') {
      const text = String(args.text || '').trim();
      const actorId = String(args.userId || '').trim();
      if (!text || !actorId) throw Error('事实写入需要填写 userId 和 text');
      const outcome = await bridge.submitFact({
        conversationId, actorId, scope, text, kind:args.kind||'preference',
        attr:args.attr, aspect:args.aspect, source:'assistant'
      }, messages);
      return outcome.pending
        ? {content:'事实与原话已保存到当前实例的补写队列，等待记忆库确认。请告知用户仍待同步。', isError:false}
        : {content:JSON.stringify(outcome.result), isError:false};
    }
    const references = await bridge.syncEvidence(messages);
    const write = (route, body) => bridge.request(route, body, 'POST', 15000);
    if(kind==='change'){
      if(!await bridge.supports('contextual-recall'))throw Error('记忆服务需要更新才能记录状态变化');
      const result=await recordChange(bridge,scope,args,messages);
      return {content:JSON.stringify(result),isError:false};
    }
    if(kind==='scene-write'){
      let sceneId=args.sceneId;if(!sceneId)sceneId=(await write('workspace',{action:'ensureScene',scope})).sceneId;
      const p=await write('workspace',{action:'entry',operationId:randomUUID(),sceneId,scope,text:String(args.text||''),kind:args.kind||'impression',evidenceIds:references});return {content:JSON.stringify(p),isError:false};
    }
    if(kind==='thing') {
      if(!String(args.name||'').trim())throw Error('请给出聊天中出现的名称。');
      const p=await write('discoveries',{operationId:randomUUID(),scope,name:String(args.name),statement:String(args.statement||'').trim(),interpretation:String(args.statement||'').trim()?'definition':'mention',aspect:args.aspect,evidenceIds:references});
      return {content:JSON.stringify(p),isError:false};
    }
    throw Error('未知记忆操作');
  }catch(e){
    const raw=String(e?.message??e);
    // `AbortController.abort()` 抛的原文对排障毫无信息量（历史上被误判成"服务没启动"）。
    const msg=/aborted|timeout|超时/i.test(raw)
      ? `记忆库响应超时，稍后再试。原始错误：${raw}`
      : raw;
    return {content:`记忆操作失败：${msg}`,isError:true};
  }
}

export const hooks = {

  /**
   * [by:WorkBuddy] 2026-11-12 · 捡宿主上下文（linfun-agent 适配，插件其它逻辑不变）
   *
   * 上游新库 `activate()` 拿不到 store/onebot（见 hostCtx 注释），而这条链路有两处
   * 非它不可：`resolveV1Evidence()` 要 `store.recent()` 核证，`readHostChannelNames()`
   * 要 `store.listChats()` + `onebot.getGroupList()`。`onMessage` 的载荷两项都带
   * （`app.js:752-754`），且每条消息都过 —— 是最便宜、最可靠的捕获点。
   *
   * 为什么不能只靠 `before-context`：那条只带 `store`，**没有 onebot**。
   * 没有 onebot 就退到控制台兜底（`readConsoleChannelNames`），而新库
   * `skillRuntimeContext()` 不给 `cfg/config` 读取器 ⇒ 拿不到控制台端口 ⇒ 场景名同步
   * 永远不发生。群名是服务端场景的显示名，缺了不影响记忆归属，但界面上一片 ID。
   *
   * 纯赋值、无 IO、无异常传播：失败也不影响消息本身的处理。
   */
  async onMessage(ctx = {}) {
    adoptHost(ctx);
  },

  /**
   * 收集本轮触发批（在场的人 + 话题），供下一个钩子精确筛候选。
   *
   * 新载荷：`{ triggerEntries, chatKey, kind, senderId, evidence }`
   * （`orchestrator/index.js:4084`）。**没有 messages**（那要到
   * `before-llm-messages` 才有），所以走模块级 Map 传递。
   * `triggerEntries` 的元素是 MessageEvidence（`sender:{id,name}`），
   * 旧形状（`senderId/senderName`）由 `personOf()` 兼容。
   *
   * ⚠️ 上游新库这条载荷**额外带 `store`**（`orchestrator.js:1746` 的
   * `store: this.store`），是插件能拿到的**唯一**同步 store 出口 —— 顺手捕获。
   */
  'before-context': async (ctx = {}) => {
    adoptHost(ctx);
    if(protocolV1()) { const entries=ctx.triggerEntries??ctx.evidence;v1TriggerEvidence.set(String(ctx.chatKey||''),Array.isArray(entries)?entries:[]);if(v1TriggerEvidence.size>200)v1TriggerEvidence.delete(v1TriggerEvidence.keys().next().value);v1Bridge?.sync().catch(e=>diag({at:'v1-sync-error',error:String(e.message)})); return; }
    try {
      const key = pendingKey(ctx);
      if (!key) return;
      const got = collectFromEntries(ctx.triggerEntries ?? ctx.evidence);
      if (got.people.length || got.topic) {
        pendingTrigger.set(key, { ...got, at: Date.now() });
        prunePending();
      } else {
        // 本轮没有触发批（主动唤醒 / 空批）：**清掉**旧数据 ——
        // 否则会把**上一轮**的人当成本轮在场的人注入，比少注入更糟。
        pendingTrigger.delete(key);
      }
    } catch { /* 收集失败 ⇒ 退回正则兜底，不影响这轮 */ }
  },

  'before-llm-messages': async (ctx = {}) => {
    if(protocolV1()) { await injectV1(ctx); maybeCheckpoint(ctx); return; }
    await injectMemories(ctx);   // 读侧：人格属性注入（内部全程静默）
    maybeCheckpoint(ctx);        // 写侧：记忆检查点（到点才追加，见上）
  },
  'after-response': (ctx = {}) => {
    const pending=pendingMemoryAdoptions.get(ctx.sessionId);
    if(!pending)return;
    pendingMemoryAdoptions.delete(ctx.sessionId);
    void pending.bridge.request('adoptions',pending.receipt).catch(error=>{
      if(error?.retryable)void pending.bridge.request('adoptions',pending.receipt).catch(()=>{});
    });
  },

  /**
   * after-tool：模型真调了 remember 时的**观测 + 节律清零**。
   * 这是本机制的验收仪表：`diag({at:'remember-call'})` 直接回答「检查点有没有用」。
   * 清零 = 刚响应过提醒，别马上又催。
   * ⚠️ 名字用完整工具名匹配：模型看到的是 `memory-vec__remember`
   * （`plugin-loader.js:537` 把注册 id 加 `skillId__` 前缀后原样作为 OpenAI function name）。
   * ⚠️ 结果形状新老都认：新树 M10 的行是 `{ok, state, error}`，没有 `isError`。
   */
  'after-tool': async (ctx = {}) => {
    try {
      if (ctx.toolName==='memory-vec__remember_change' && ['list','history'].includes(ctx.args?.action)) return;
      if (!['memory-vec__remember','memory-vec__remember_change','memory-vec__remember_thing','memory-vec__remember_recent'].includes(String(ctx?.toolName || ''))) return;
      const key = String(ctx?.chatKey || '') || '(no-chat)';
      const st = checkpointTurns.get(key);
      if (st) {
        st.turns = 0;
        if (ctx?.evidenceId) st.lastEvidenceId = String(ctx.evidenceId);
      }
      checkpointSave();
      const failed = ctx?.result?.isError === true
        || ctx?.result?.ok === false
        || String(ctx?.result?.state || '') === 'failed';
      diag({ at: 'remember-call', chatKey: key, isError: failed });
    } catch { /* 观测与节律都是附属品，绝不影响工具本身 */ }
  }
};
