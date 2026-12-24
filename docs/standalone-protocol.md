# vec-memory 独立协议 v1

本契约对应 `tools/standalone-server.mjs`，默认 `http://127.0.0.1:8091`。机器可读接口见 [OpenAPI](../openapi/standalone-v1.json)。旧 `/api/vec` 服务与宿主目录约定继续保留兼容，不是本协议的启动方式。

## 初始化与认证

```powershell
npm run init:standalone -- --root E:\vec-standalone-data
npm run serve:standalone -- --root E:\vec-standalone-data
```

保存初始化仅输出一次的 `adminToken`。浏览器打开 `/standalone.html`。`GET /health` 无需凭据，仅返回进程存活 `{status:"ok",service:"vec-memory",protocolVersion:1}`；它不证明模型配置或后台任务成功。

声明 `space-readiness` 的服务提供 `GET /api/v1/spaces/{spaceId}/readiness`。空间读权限通过后，服务唤起或复用该空间的工作线程，检查角色记录与待办日志。响应为 `{ok:true,ready:true,messageJournal:"cold"|"ready"}`。`cold` 表示消息日志尚未加载及验证。线程不可用、存储错误或维护中返回 `503`，并提供稳定错误码。该接口不验证模型配置或后台任务。`GET /status` 在消息日志尚未加载、词法索引也无法提供计数时返回 `messages:null`。

`/api/v1` 路由按凭据判定权限。0.32.2 起，本机回环地址上未携带凭据的请求按管理员处理（发行版默认免凭据）；携带了无效凭据仍返回 401，非回环来源一律要求 `Authorization: Bearer <token>`，用 `--require-auth` 启动可恢复强制鉴权。管理接口仅接受管理员凭据；项目凭据由管理员创建，默认只读写所属空间。部署远程服务时通过 HTTPS 反向代理传输凭据，不向接入项目分发管理员 token。

写请求必须使用 `Content-Type: application/json`，正文是 JSON 对象，最大 4 MiB。有 Origin 的浏览器请求必须同源；服务端客户端可省略 Origin。成功业务响应含 `ok:true`，错误为 `{ok:false,code,error}`，失败状态使用对应的 HTTP 状态码。批量消息接收中的逐条失败例外见下文。

## 管理空间

| 方法与路径 | 正文与结果 |
|---|---|
| `GET /api/v1/version` | `{ok,protocolVersion:1,implementationVersion,capabilities}` |
| `POST /api/v1/admin/projects` | `{projectId}` → `{ok,projectId,token}`；token 仅返回一次 |
| `GET /api/v1/admin/spaces` | `{ok,spaces:{[spaceId]:{owner,readers}},projects:[projectId]}` |
| `POST /api/v1/admin/spaces` | `{spaceId,owner}` → `{ok,spaceId}`；owner 必须是已有项目 |
| `PUT /api/v1/admin/spaces/{spaceId}/readers` | `{projectIds:[]}` 替换完整读取授权名单，空数组撤销全部共享读取 |
| `GET /api/v1/admin/spaces/{spaceId}/settings` | `{ok,values,secrets}`；密钥仅返回是否已配置 |
| `PUT /api/v1/admin/spaces/{spaceId}/settings` | `{patch:{...}}` → `{ok,changed:true}`；null 删除设置，API key 空字符串保留旧值 |

项目 ID 与空间 ID 为 1–80 位英文字母、数字、下划线或短横线，首位为字母或数字。管理端负责配置嵌入与整理模型。创建空间不会自动开始花费模型调用。

空间所有者也可使用自己的项目凭据调用 `PUT /api/v1/spaces/{spaceId}/readers`，正文同为 `{projectIds:[...]}`，响应 `{ok,spaceId}`。只有所有者或管理员可以替换名单，已有只读授权不能转授权限。

## 消息、身份与记忆

以下路径前缀统一为 `/api/v1/spaces/{spaceId}`。

`POST /messages` 提交 `{messages:[...]}`，每批最多 500 条。每条消息包含：

```json
{"messageId":"m-001","conversationId":"chat-a","actorId":"user-a","role":"user","timestamp":"2026-10-29T08:00:00Z","text":"我喜欢不加糖的茶。","scope":{"kind":"private","id":"chat-a"}}
```

`role` 为 user/assistant/system/tool；时间接受可解析时间字符串或大于零的毫秒数。`text` 可为空，最多 100000 字符。可选 `mentions` 是 actorId 字符串数组或 `{actorId}` 对象数组，最多 100 项；`replyTo` 是原消息 ID。场合为 `{kind:"private"|"group",id}`。所有 ID 都是调用方稳定标识，不需要 QQ 号或 CQ 码。

响应为 `{ok,accepted,duplicates,rejected,results}`。每条结果含 `messageId` 与 `status:accepted|duplicate|conflict|invalid`，失败附 code/error。批量中某条失败不会撤销其他已接收消息，HTTP 200 不代表所有条目成功。同一消息 ID 同内容重复提交计 duplicate；不同内容计 conflict，不重复增加证据。接收成功仅表示原料持久化，尚未整理。

`PUT /entities/{entityId}` 登记 `{kind?,displayName?,surfaces?,aliases?}`。kind 可为 person/group/self/other，默认 person；别名与表面名称为字符串数组。响应 `{ok,entityId,label?}`。同名实体不会跨空间自动合并。该接口只做并集，**无法摘除**已有表面名。

`POST /entity-names` 管理某人的曾用名：`action` 为 `list`、`rebind`、`remove`、`add`。`list` 只读，返回 `{ok,entities,disputes}`，`entities` 含编号、显示名、槽数与全部表面名，`disputes` 是当前被多个实体同时声称的名字。写操作传 `{action,entityId,surfaces[]}`，可带 `dryRun:true` 只算不写。`rebind` 让这些名字只归 `entityId`，`remove` 从所有实体身上摘掉，`add` 追加（与他人重名即变成争抢）。三种写操作都会同步修正 `normalizer/registry.json`：删除的名字清掉历史条目，改绑的条目改指新主人。**这一步不能省** —— 归一化的回落链是「歧义 → 表面名索引 → 注册表」，名字没人认领时会掉进注册表里的旧编号，而编号会被后续重建复用，等于把这个人说的话记到第三人头上。响应 `{ok,dryRun,action,entityId,label,displayName,surfaces,changes}`，每个 `changes` 项含 `surface`、改前与改后的声称者，以及 `resolve`（改后归一化落到哪个编号、那个编号现在归谁、有无风险）。

`POST /memories` 提交 `{operationId?,actorId,text,scope,kind?,source?,evidenceIds?,attr?,itemKey?,aspect?}`。actorId 必须已登记；kind 默认 preference，支持现有事实分类但拒绝 pattern；trait 必须带 attr 或 itemKey。source 为 manual/assistant/evidence，默认 assistant：manual 是人工声明，可不附聊天证据；其他来源必须引用已接收、同场合的 evidenceIds。建议始终提供稳定 operationId；同 ID 不同请求冲突。结果包含 `{ok,saved,action?,rev,kind,itemKey?,speaker?,replayed?}`。

## 新事物条目

`POST /discoveries` 接受 `{operationId?,name,scope,evidenceIds,statement?,kind?,aliases?,interpretation?,aspect?,claimType?,quote?}`。kind 为 meme/concept/work/project/object/case，默认 concept；interpretation 为 mention/definition/usage，默认按有无 statement 选择 definition/mention；claimType 为 fact/opinion/pattern，默认 fact。name 最多 200 字符，statement 最多 2000 字符，aspect 最多 100 字符；evidenceIds 与 aliases 为字符串数组，最多 30 项，证据不能为空。所有引用必须是同场合已接收的 user 消息。名称必须出现在证据中，解释与用法必须附逐字原话，原话包含名称；quote 省略时尝试使用完整原消息。别名须在同一原话中明确出现。结果 `{ok,saved,discoveries:[{subjectId,observationId,knowledgeStatus?,ambiguous?,duplicate?}],replayed?}`。

`GET /subjects` 和 `GET /subjects/{subjectId}` 都必须提供 `scopeKind` 与 `scopeId` 查询参数。列表另支持 q，返回 `{ok,subjects}`；详情含 subject、observations（包括撤回历史）与 groups。读取需空间读权限，范围不匹配返回 404。

`POST /subjects/{subjectId}/revisions` 接受 `{operationId,scope,action,observationId,expectedRev,statement?,reason}`。action 为 correct/retract；correct 必须提供 statement。只允许有写权限者修改。成功返回 `{ok,subject,observation,retracted,replayed}`，retract 的 observation 为 null。保留原观察及证据，修正后为人工来源；expectedRev 过期返回 409/STALE_REVISION，相同操作可幂等重试。

新事物默认在规范原料的整理请求中一起发现；thingDiscoveryEnabled:false 可关闭此功能。它不启用自动整理，也不增加一次独立模型调用。候选与来源观察不等于已核验知识；[完整行为和示例](thing-memory.md)。

## 召回与采用

`POST /recall` 接受 `{scope,query?,conversationId?,actorIds?,sharedSpaceIds?,mode?,limit?}`。scope 必填；conversationId 限制工作记忆会话；actorIds 限制人物候选。共享空间只在 sharedSpaceIds 显式请求且有授权时读取，全部请求空间都须通过权限检查。当前 v1 记忆按同一明确场合读取；跨空间授权不扩大场合可见性。

响应 `{ok,items,block,receiptId,actualMode,sources}`。每项包含 `id,localId,spaceId,text,layer,sourceRefs`，可附 score。层包括 working、episodic、long-term、semantic、profile、subject。`actualMode` 按来源空间报告实际检索路径；block 是可纳入模型上下文的文本。来源保留空间与原证据关系，检索本身不增加排练。


内容真正加入模型请求后调用 `POST /adoptions`，正文 `{receiptId,itemIds?}`。省略 itemIds 表示确认收据内全部内容。收据有效期 60 秒，绑定调用项目；确认时重新校验共享授权，重复确认不重复累计。响应 `{ok,adopted,replayed}`。采用只证明加入上下文，不证明模型真正利用或事实正确；工作进程重启可能少计采用，不通过补造采用次数恢复。

### 带证据的时间与集合查询

向 `POST /api/v1/spaces/{spaceId}/observations` 提交记录修订。调用者需有目标空间写权限。提交方负责确认所填日期、数值及状态有对应原话。首个修订使用 `revision: 1`，改期、取消和完成使用同一键的后续修订。重复提交相同 `operationId` 会返回原结果，同一个操作 ID 对应不同内容时返回冲突。

```json
{
  "operationId": "loan-02-v1",
  "scope": { "kind": "private", "id": "chat-01" },
  "record": {
    "protocol": "vec-memory/record@1",
    "kind": "vec-memory.observation",
    "schemaVersion": 1,
    "operation": "put",
    "key": { "namespace": "source.account", "id": "loan-02" },
    "revision": 1,
    "references": [{
      "key": { "namespace": "source.account", "id": "stored-user-message" },
      "revision": 1,
      "relation": "vec-memory.evidence"
    }],
    "payload": {
      "subject": "person-01",
      "predicate": "return-book",
      "status": "planned",
      "dueAt": "2026-11-30T18:00:00+08:00"
    }
  }
}
```

证据须为当前场合已存储的用户原话。服务端记录写入时间。可选的 `effectiveFrom` 和 `effectiveUntil` 定义有效区间，`occurredAt` 表示发生时间。时间接受带偏移的 ISO 时间或整数毫秒。金额用整数最小单位，例如 `{"value":12050,"unit":"CNY-fen"}`。

向 `POST /api/v1/spaces/{spaceId}/recall` 提交 `purpose: "query"`、`scope` 和 `observations` 即可查询。该查询在单空间执行。下例返回在给定有效时点仍然计划于 11 月 30 日归还的记录。

```json
{
  "purpose": "query",
  "scope": { "kind": "private", "id": "chat-01" },
  "observations": {
    "asOf": "2026-11-29T21:00:00+08:00",
    "effectiveAt": "2026-11-30T09:00:00+08:00",
    "predicate": "return-book",
    "due": { "from": "2026-11-30T00:00:00+08:00", "to": "2026-12-01T00:00:00+08:00" },
    "operation": "list"
  }
}
```

查询先按 `asOf` 和 `effectiveAt` 选定每个键的修订，再筛选时间、状态和实体。区间为左闭右开，查到期事项默认只取 `planned`，可显式查询其他状态。支持 `list`、`count`、`sum`，和按发生、到期或生效时间排序。聚合覆盖所有匹配观察，不受列表分页影响。证据缺失时聚合值为 `null`，求和遇到缺金额或单位不一致时同样返回 `null`。求和结果为十进制字符串。结果中的 `coverage: "recorded-observations"` 表示覆盖已录入的观察。


观察正文 v2 支持可选的 `payload.reminder: {enabled,label}`。原有 v1 记录沿用原正文。宿主自动注入传 `purpose: "automatic", natural: true`。到期事项优先；近期记忆按标题、详情和标签的关键词相关性召回，兼容有关键词命中的印象和事物记录。历史原话作为来源证据，不参与自动候选检索。没有适用记忆时返回空块。共享空间合计限额仍为 1–3 条，默认一条。调用方在确认实际采用后提交回执。服务按会话、事项键与修订记录提醒交付。

V1 能力 `recent-memory` 提供以下入口，均为 `POST /api/v1/spaces/{spaceId}/recent-memory` 下的路径。调用方需为空间所有者或管理员。

- 基路径写入 `{operationId,scope,title,detail,tags?,evidenceIds}`。要求 1–4 条同会话用户消息作为证据，同一操作编号可重试。短摘录由服务从证据生成。
- `/query` 接受 `{scope,query,mode?,limit?}`，模式为 `keyword`（默认）或 `semantic`。主动记录落盘后立即可按关键词检索，后台建立长期向量。已升长期的窗口事件也可通过语义模式检索。
- `/source` 接受 `{scope,id,sourceIndex?}`，按已经过授权的记忆来源读取有上限的前后文。原文缺失时仍提供已保存的摘录；有对应记录时，主动回看可强化记忆。
- 默认只允许同会话调用。空间的 `recentMemoryShares` 可显式配置 `[{ "source":"group:来源", "target":"private:目标" }]`。召回和来源读取共用授权规则。跨会话传播方向由该配对决定。
- 管理员可通过 `GET /recent-memory/retired` 查看最近回收的事件，概览的 `/status` 提供主动记录与已建索引数量。`recentMemoryDays` 配置主动记录在尚未被采用时退出近期召回的基准天数，默认 30 天。


明确写成「提醒我：带时区的 ISO 时间，事项」以及「明天去还书」「下周三下午三点半去复查」等可确定的原话可形成有来源的观察。空间设置 `reminderTimeZone` 使用 IANA 时区（默认 `UTC`）；相对日期锚定消息时间。仅有日期时保存 `duePrecision:"day"`，当天可提醒，不虚构具体钟点。仅有“明天晚上”、疑问、假设、引语或第三人陈述不自动抽取。改期、完成和取消须唯一匹配同一发言人在同一会话的开放事项，或明确回复其来源；歧义时不自动修改。`reminderCapture` 报告成功、重放和拒绝次数。

## 后台任务与故障

`POST /jobs` 接受 `{type:"consolidate"|"index",operationId?}`，返回 `{ok,jobId,job}`。推荐提供 operationId 以安全重试；同 ID 不同正文返回冲突。`GET /jobs/{jobId}` 返回 `{ok,job}`；`GET /jobs` 返回 `{ok,jobs}`。状态依次 queued/running/completed，失败为 failed 并附 `{code,message}`。提交任务成功不代表任务完成。没有配置模型时整理失败，原料仍保留。

排队与执行状态持久化；服务重启重新调度 queued/running 任务，核心写入去重保护重复执行。failed 任务不会自动重试，修好配置后创建新任务。默认自动调用关闭；显式启用 consolidateEnabled 或 autoIndexEnabled 后，空间 worker 每分钟检查对应间隔并串行执行。status.background 返回最近执行时间和错误；后台记录在内存中，显式 jobs 则有持久任务 ID。空间 worker 首次调用时启动。`GET /status` 返回消息数、实体数、模型是否配置与实际根目录。

常见错误包括 UNAUTHENTICATED、FORBIDDEN、NOT_FOUND、INVALID_ARGUMENT、INVALID_RECEIPT、OPERATION_CONFLICT 与模型/存储失败码。跨空间撤销授权后后续读取和采用都会重新校验。接入方必须检查 HTTP 状态、ok、逐条接收结果和任务最终状态，允许响应增加新字段。

Node.js 与 Python 完整示例位于 [examples/standalone](../examples/standalone)。历史库迁移、语义验收及回退导出见 [迁移操作说明](operations/standalone-migration.md)。

非人工事实的 evidenceIds 必须指向已接收、同场合的 user 消息；assistant/system/tool 机器输出不能作为非人工事实证据。自动整理与派生语料也仅消费 user 消息，原始上下文仍保留全部角色。

## Time-qualified memory

`POST /api/v1/spaces/{spaceId}/temporal-memory` adds an explicit observation. The space owner or administrator sends `{operationId, scope, actorId, attribute, messageId, value, effectiveAt?}`. The source must be an accepted user message from that actor in that scope, and the value must occur in its text. Use distinct attributes such as `residence` and `current_location`. The caller is responsible for determining what the statement means. `effectiveAt` is an optional Unix timestamp in milliseconds, supplied only when the statement establishes it. The source message supplies the statement time.

An explicit correction uses the same endpoint with `{operationId, scope, actorId, attribute, messageId, action:"retract", targetId}`. The target is a previous observation ID. A move is recorded as a new observation, so the prior residence remains in history.

`POST /api/v1/spaces/{spaceId}/temporal-memory/query` accepts `{scope, actorId, attribute, view:"current"|"history"}`. Results carry values, statement times, optional effective times, and source references. Current observations are ordered by effective time when known, otherwise by statement time. If the latest applicable observation was retracted or its evidence is unavailable, current is empty pending a new assertion. History omits retracted observations. An authorized client can still look up the original message under the normal rules.

Temporal observations are explicitly registered against existing messages. Legacy chat and fact revisions remain available through their existing paths. This endpoint does not infer observations or move dates from old prose. To transfer usable temporal observations with their sources, use a full backup. Evidence-only restores may lack those message sources, in which case affected observations are withheld.

## Role notes and continuity tasks

POST `/api/v1/spaces/{spaceId}/role-notes` creates a role note with `{operationId, scope, roleId, text, messageId?}`. POST `/api/v1/spaces/{spaceId}/continuity-tasks` creates a transferable task with `{operationId, scope, text, messageId}`. Supplied evidence must be an accepted user message in that scope. The caller owns the interpretation of the evidence.

For either endpoint, send `{operationId, scope, id, expectedRevision, status}` to complete or cancel an open item, including `roleId` for notes. Query via POST to the same endpoint with `/query` appended, sending `{scope, status?, roleId?}`. The default status is open. An authorized space credential can address any scope or role in that space, so the trusted host must bind the actual chat and role before invoking these endpoints.

Role notes accept `kind: "thought"` (念想), `"concern"` (心事), or `"day"` (她的一天). Writes and queries with no kind keep the legacy thought behavior. Day entries require `dayKind: "planned" | "occurred" | "fictional"` and `at` as UTC epoch milliseconds. Occurred entries require a same-chat user message as evidence. To record an open plan as occurred, write its ID and expected revision, `operationId`, `dayKind: "occurred"`, the actual `at`, and the evidence `messageId`. The query returns the current revision. For a day query, filter by optional `dayKind`, inclusive `from`, and exclusive `to`. Results are ordered by `at`. The service checks referenced messages again on reads. Include role notes in the backup to carry all three kinds.

Backup creation accepts `includeRoleNotes:true` to carry role notes. Use full mode to carry the original message log required by evidence-backed records.


### Automatic channel impressions

Set the space setting `sceneCultureEnabled` to true to extract channel culture during existing consolidation jobs. Scheduled extraction also requires `consolidateEnabled`. This uses the configured consolidation model and job cadence. The extraction runs on group and channel windows and may add up to four short meme, term, topic or rule entries per window. Each stored entry requires accepted user message IDs in that exact window and channel. Entries use the existing scene APIs and evidence rules. They are scoped observations and cannot automatically become confirmed or shared entries. Disable the setting to stop new extraction. Existing entries remain available for inspection and correction.

### Explicit event-vector repair

An index job may pass `reembedEvents:true`. Only blocked event vectors are re-embedded, from their original event records and through the normal outbound checks. Missing records or a failed request prevent publication. Completed staging rows are reused on retry. Without this option, existing incompatible/unknown carry protection remains in force.

### 角色做事经验

能力名为 `experience-memory`。在空间内 POST 到 `experiences` 写入，POST 到 `experiences/query` 查阅。请求带角色稳定编号 roleId 和来源 scope；写入需要空间写权限、operationId；修改带 id、expectedRevision。记录保留方法摘要、适用条件、任务关键词、结果和证据引用。新空间按需建立日志，旧空间直接兼容。独立服务按现有日志备份和恢复机制保存版本。

taught 表示别人教过，tested 表示有一份已观察的试验及结果，verified 需两个不同执行编号、不同样本及结果。项目写入者为外部试验记录提供证明；QQ 适配器只签认当前会话中已完成验收的工单。message 引用由服务校验已接收的同场合用户原话。corrected 表示等待重验，withdrawn 表示撤回。普通查询默认限同角色同场合，portable 只对 verified 生效，跨场合只返回摘要、条件、编号和版本。自动查询在所有关键词均命中、且唯一匹配时返回一条。QQ 适配器的经验角色编号与自动取用开关分别配置，自动取用默认关闭。

### Private working state

POST /api/v1/spaces/{spaceId}/working-state requires an explicit owner or administrator credential, including on localhost. This is an exact snapshot read for the space, independent of recall, indexing and consolidation. Shared readers have no access. A space holds one global thought and up to 600 conversation slots keyed by account, room and persona digest. Use separate spaces for separate agents. Default backups exclude working-state.json unless includeRoleNotes is selected.

Send an empty object for the initial read, or a known revision to skip an unchanged snapshot. Each optional updates entry contains key, at (epoch milliseconds), and value. The thought value is {text,at} or null. A conversation has up to three {topic,text,ids,at} summaries, with an empty array marking removal. Newer timestamps win per key. Seed writes only fill missing slots. Conversation slots expire after seven days. Returns revision and, if changed, slots.

### Private chat lessons

POST /api/v1/spaces/{spaceId}/role-memory accepts explicitly authenticated space owners and administrators. This optional collection only stores chat lessons. Memes, mood, affinity, relationship events and personal feelings remain outside this interface. Lessons are excluded from ordinary recall and default backups. Select includeRoleNotes to transfer them.

Send {"action":"list"} for the collection manifest. Use action read with a lessons-group-<id> or lessons-private-<id> key for the original ordered rows. To replace a collection, send action replace with key, rows (up to 200) and expected (its revision or null for a new collection). Empty arrays preserve deletions. Revisions are SHA-256 hex of UTF-8 JSON.stringify(rows). Stale revisions return 409. Keep conflicting edits for explicit reconciliation.
