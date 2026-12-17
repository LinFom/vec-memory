const question = /(?:(?:后来|最后|最终)(?:怎么样了?|怎样了?|如何了?|呢|花了多少钱?|多少钱|有结果了吗)|结果(?:怎么样了?|如何了?|呢|出来了吗)|有(?:什么)?(?:进展|后续)了?吗|进展如何了?)$/;
const hearsay = /听说|据说|[他她你]|别人|朋友|同事|室友|转发|[“”「」]|说[：:]/;
const uncertain = /[?？]|如果|要是|假如|希望|估计|可能|应该|打算|计划|准备|争取|明天|下周|[吗么呢]|开玩笑|说错|不是我|能不能|是不是/;
const result = /通过了|没过|挂了|拿到|考上了|录取了|成功了|失败了|完成了|做完了|解决了|搞定了|结束了|取消了|放弃了|办好了|修好了|花了|用了|到账了|收到了|签了|定下来了|被拒了|没成|没拿到|没通过/;
const planning = /打算|计划|准备|报名|正在|申请|想要|开始/;

// Require a concrete topic in the question. Never infer one from the last group message.
export function outcomeTopic(turn, name) {
  const text = turn.replace(/[呀啊嘛啦吧~！!。？?，,\s]+$/u, '');
  const match = question.exec(text);
  if (!match) return '';
  let topic = text.slice(0, match.index).trim();
  if (name && topic.startsWith(name)) topic = topic.slice(name.length);
  topic = topic.replace(/^(?:还记得|我|咱|的|之前|上次|当时|当初|那次|说过|说的|准备|打算|计划|[，,\s])+/u, '')
    .replace(/(?:那件事|这件事|的事|那个事|[，,\s])+$/u, '');
  return topic.length >= 2 && topic.length <= 32 && !/^(?:这个|那个|事情|项目|情况|东西|问题|他们|最近|那件|那事)$/.test(topic) ? topic : '';
}

// The caller supplies the same scoped, speaker-filtered window as ordinary source recall.
// Keep the quotes separate so each has its own timestamp and resolvable source.
export function outcomeTrail(messages, topic, conversationId, lookupParent) {
  const eligible = m => m?.role === 'user' && m.text.length <= 120 && !hearsay.test(m.text);
  const rows = messages.filter(m => eligible(m) &&
    (!conversationId || m.conversationId === conversationId)).sort((a,b) => a.timestamp - b.timestamp);
  const byId = new Map(rows.map(m => [m.messageId, m]));
  const corrected = new Set(rows.filter(m => m.replyTo && /说错|搞错|发错|开玩笑|不算数|撤回/.test(m.text))
    .map(m => m.replyTo));
  const matches = m => !corrected.has(m.messageId) && m.text.includes(topic) && !/[?？]|如果|要是|假如/.test(m.text);
  const anchors = rows.filter(m => matches(m) && planning.test(m.text) && !result.test(m.text));
  const latest = anchors.at(-1);
  for (const end of rows.reverse()) {
    // A new attempt resets the timeline, even if an older reply chain is complete.
    if (latest && end.timestamp <= latest.timestamp) break;
    if (corrected.has(end.messageId) || uncertain.test(end.text) || !result.test(end.text)) continue;
    const trail = [end];
    let child = end;
    while (child.replyTo && trail.length < 3) {
      const parent = byId.get(child.replyTo) ?? lookupParent(child.replyTo);
      if (!eligible(parent) || corrected.has(parent.messageId) || parent.conversationId !== end.conversationId ||
          parent.actorId !== end.actorId || parent.timestamp >= child.timestamp) break;
      trail.push(parent);
      if (matches(parent)) {
        if (latest && parent.timestamp < latest.timestamp) break;
        return {messages:trail, outcomeId:end.messageId};
      }
      if (uncertain.test(parent.text) || !result.test(parent.text)) break;
      child = parent;
    }
    if (end.replyTo || !end.text.includes(topic)) continue;
    const pair = anchors.length === 1 && latest.actorId === end.actorId && latest.conversationId === end.conversationId;
    return {messages:pair ? [end, latest] : [end], outcomeId:end.messageId};
  }
  // Do not let a generic history search reintroduce a corrected outcome or a different plan.
  return {messages:latest ? [latest] : []};
}
