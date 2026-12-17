import { createHash } from 'node:crypto';
import { scopeOf } from './protocol-v1.mjs';

function target(config, ctx) {
  const roleId = String(config.experienceRoleId || '').trim();
  if (!roleId) throw new Error('请在记忆插件设置里填写此实例的经验角色编号。');
  return { roleId, scope: scopeOf(ctx.chatKey) };
}

export async function verifiedExperience(service, config, { chatKey, id }) {
  if (!service || !config.experienceRoleId || !await service.supports('experience-memory')) return null;
  const source = target(config, { chatKey });
  const result = await service.request('experiences/query', { ...source, id }, 'POST', 2500);
  const row = result.items?.find(item => item.id === id && item.chatKey === chatKey &&
    item.roleId === source.roleId && item.status === 'verified');
  if (!row) return null;
  return { id: row.id, revision: row.revision, portable: row.portable === true,
    summary: row.summary, conditions: row.conditions, outcome: row.outcome };
}

export function experienceTool({ api, config, bridge, evidence }) {
  return {
    id: 'experience', name: '学习或查询做事经验', category: 'memory',
    description: 'query 查询，write 记录或修订。群友传授的办法记 taught；tested 要有已验收工单，verified 需要两份不同样本。修订传 id 和 expectedRevision，修正后重新验证。',
    parameters: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { type: 'string', enum: ['query', 'write'] }, query: { type: 'string' }, id: { type: 'string' },
      expectedRevision: { type: 'integer' }, status: { type: 'string', enum: ['taught', 'tested', 'verified', 'corrected', 'withdrawn'] },
      summary: { type: 'string' }, conditions: { type: 'string' }, outcome: { type: 'string' },
      cues: { type: 'array', items: { type: 'string' }, description: '2 至 5 个同时命中才适用的任务关键词' },
      evidence: { type: 'array', items: { type: 'string' } },
      trials: { type: 'array', items: { type: 'object', required: ['orderId','runId'], properties: { orderId: { type: 'string' }, runId: { type: 'string' } } } },
      portable: { type: 'boolean', description: '主人明确同意时，可在同角色其他会话复用已验证的方法摘要。' }
    } },
    async execute(ctx, args) {
      try {
        const context = target(config(), ctx), service = bridge();
        if (!await service?.supports('experience-memory')) throw new Error('记忆服务未提供经验接口。');
        if (args.action === 'query') {
          const data = await service.request('experiences/query', { ...context, id: args.id, query: args.query });
          return { content: JSON.stringify(data.items) };
        }
        if (args.action !== 'write') throw new Error('请选择 query 或 write。');
        const user = ctx.workOrderSource?.user;
        const qqChat = ['group', 'private'].includes(context.scope.kind);
        const owner = qqChat && /^\d+$/.test(user || '') && api.capability?.('message.owner-check', { userId: user })?.isOwner === true;
        if ((args.id || args.status !== 'taught') && !owner && user !== 'agent') throw new Error('修订或验证经验需要主人或角色主动发起。');
        if (args.portable && !owner) throw new Error('跨会话使用须由主人确认。');
        const refs = [];
        if (args.status !== 'withdrawn') {
          for (const trial of args.trials || []) {
            const ref = api.capability?.('work-order.reviewed-trial', { chatKey: ctx.chatKey, orderId: trial.orderId, runId: trial.runId });
            if (!ref) throw new Error('需要当前会话中已交付且验收完成的任务。');
            refs.push(ref);
          }
          if (args.evidence?.length || !refs.length) {
            for (const id of await evidence(ctx, args.evidence)) refs.push({ type: 'message', id });
          }
        }
        const body = { ...context, id: args.id, expectedRevision: args.expectedRevision, status: args.status, summary: args.summary,
          conditions: args.conditions, cues: args.cues, outcome: args.outcome, portable: args.portable, evidenceRefs: refs };
        const operationId = 'exp-' + createHash('sha256').update(JSON.stringify(body)).digest('hex');
        const data = await service.request('experiences', { ...body, operationId }, 'POST', 8000);
        return { content: JSON.stringify(data) };
      } catch (error) { return { isError: true, content: error.message }; }
    }
  };
}

export async function automaticExperience(service, config, ctx, entries, findProcedure) {
  if (!config.experienceAutomatic || !config.experienceRoleId || ctx.proactive || !Array.isArray(entries)) return '';
  const last = entries.findLast(entry => entry && !entry.self && !entry.recalled);
  const query = String(last?.text || '').trim();
  if (!query || query.length > 600 || !/(帮我|请.{0,6}(做|生成|改|编|写|导出)|制作|生成|转换|整理|修复|改图|归档|转写|转成)/u.test(query) ||
      /不要|别用|不用|不需要|禁止|不许|换个|改用|改成|改为|放弃|忽略|聊聊|据说|别再|别按|不按|别照|别再用|先别|只聊/u.test(query)) return '';
  try {
    if (!await service.supports('experience-memory')) return '';
    const answer = await service.request('experiences/query', { ...target(config, ctx), purpose: 'automatic', query }, 'POST', 450);
    const item = answer.items?.length === 1 && answer.items[0];
    if (!item) return '';
    const excerpt = '以往经验（' + item.conditions + '）：' + item.summary;
    const procedure = findProcedure?.(item);
    const hint = typeof procedure === 'string' && /^wo-[a-f0-9-]{36}$/.test(procedure) ? '\n可用 Skill ' + procedure : '';
    return excerpt.slice(0, 180 - hint.length) + hint;
  } catch { return ''; }
}
