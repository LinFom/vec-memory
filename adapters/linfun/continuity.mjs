import { createHash } from 'node:crypto';

export function continuityTool(execute) {
  return {
    id: 'remember_change', category: 'memory', name: '状态变化与约定',
    description: '当本人明确更改偏好、住址、计划等，或有需要跟进的约定时当场记录。沿用同一属性名。临时状态填截止时间，一次破例选 exception。禁止根据转述、猜测、玩笑更新本人状态。用户指出旧状态记错时先 history 查属性历史，再用 retract 撤销。事项结束时先 list 查编号再完成或取消。待办可作为当前想法和后续行动的线索，不代表必须追问。',
    parameters: { type: 'object', properties: {
      action: { type:'string', enum:['state','exception','history','retract','open','list','completed','cancelled'] },
      attribute: { type:'string', description:'状态或例外的属性，如奶茶甜度' },
      value: { type:'string', description:'状态值必须逐字来自本人原话。约定写明要跟进的事' },
      until: { type:'string', description:'临时状态截止时间，带时区的 ISO 时间' },
      evidence: { type:'array', items:{type:'string'}, description:'来源用户消息编号，默认本轮最后一条' },
      id: { type:'string', description:'完成、取消或纠错时填写对应记录编号' }
    }, required:['action'] },
    execute
  };
}

export async function recordChange(bridge, scope, args, messages) {
  const { action, attribute, value, id } = args;
  const request = (path, body) => bridge.request(path, {scope, ...body}, 'POST', 10000);
  const source = messages.at(-1);
  if (!source) throw Error('需要本轮可核对的用户消息');
  const operationId = createHash('sha256').update(JSON.stringify([scope,source.messageId,action,attribute,value,id,args.until])).digest('hex');
  if (action === 'history') return request('temporal-memory/query',{actorId:source.actorId,attribute,view:'history'});
  if (action === 'retract') return request('temporal-memory',{action,operationId,actorId:source.actorId,
    attribute,messageId:source.messageId,targetId:id});
  if (['state','exception'].includes(action)) {
    if (!attribute || !value || !source.text.includes(value)) throw Error('请指定属性，并逐字引用本人说明的新值');
    const expiresAt = args.until ? Date.parse(args.until) : null;
    if (args.until && !Number.isFinite(expiresAt)) throw Error('截止时间无效');
    return request('temporal-memory', {operationId, actorId:source.actorId, messageId:source.messageId,
      attribute, value, expiresAt, exception: action === 'exception'});
  }
  const route = 'continuity-tasks';
  if (action === 'open') return request(route,{operationId,messageId:source.messageId,text:value});
  const {items} = await request(route + '/query',{status:'open'});
  if (action === 'list') return {items};
  const item = items.find(row => row.id === id);
  if (!item || !['completed','cancelled'].includes(action)) throw Error('请先查找当前会话的未完成事项');
  return request(route,{operationId,id,expectedRevision:item.revision,status:action});
}
