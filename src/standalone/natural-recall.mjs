import { tokenize } from '../core/tokens.mjs';

const generic = new Set(['现在','今天','明天','后天','怎么','什么','最近','可以','记得','时候','已经','我们','你们','他们','不过','可能','谢谢','这个','那个','还是','就是','一个','一下','但是','然后','觉得','知道','事情']);
export function topicTerms(query) {
  return [...new Set(tokenize(String(query).slice(0,600)).filter(term=>term.length>1 && !generic.has(term)))];
}
export function topicScore(query, text) {
  const terms = topicTerms(query), words = new Set(tokenize(text));
  const matches=terms.filter(term=>words.has(term));
  if(!matches.length)return 0;
  // One two-character overlap in a long sentence is weak evidence of a topic.
  if(matches.length===1 && terms.length>3 && !/[a-z0-9]{3}/i.test(matches[0]))return 0;
  return matches.reduce((sum,term)=>sum+(/\d/.test(term)?2:1),0)/Math.sqrt(Math.max(1,terms.length));
}
/**
 * 自动注入取几条：显式给了就按给的（硬上限 3），没给默认 3。
 * [by:WorkBuddy] 2026-12-02 — 默认从 1 改成 3。原来这个 1 是"没人要求就只给一条"的保守值，
 * 但自动注入的调用方（插件）现在不带 `limit` 也能走这条路，落回 1 就变成"只给一条印象、
 * 没有最近发生的事"。三个名额的语义没变：一条是谁、一条是档案、一条是近期。
 */
export function naturalRecallLimit(request) {
  const requested=Number(request.naturalLimit ?? request.limit);
  if (request.context && typeof request.context === 'object') {
    const text = String(request.context.turnText || request.query || '');
    const cap = /详细|回顾|全过程|第一次/.test(text) ? 8 : /以前|过去|为什么|印象|经历|上次|承诺|后来/.test(text) ? 5 : 3;
    return Math.min(cap, Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : cap);
  }
  return Number.isFinite(requested)?Math.min(3,Math.max(1,Math.floor(requested))):3;
}
