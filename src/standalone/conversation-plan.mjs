import { topicScore } from './natural-recall.mjs';

const followUp = /^(那|然后|后来|所以|还是|这样|接着|他呢|她呢|这次|上次|结果呢)|破例|老毛病|刚才说/;
const greeting = /^(早安?|早上好|晚安|你好|谢谢|嗯+|好哒?|哈哈+|在吗)[!！。~？?]*$/;
const history = /以前|从前|最初|第一次|当初|过去|为什么|上次|那时|之前|曾经|答应|承诺|说过/;
const portrait = /印象|什么样的人|怎么样|档案|介绍一下|怎么看|是谁/;

export function conversationPlan(p) {
  const context = p.context;
  const active = !!context && typeof context === 'object' && !Array.isArray(context);
  const automatic = p.purpose === 'automatic';
  const turn = (active && automatic && typeof context.turnText === 'string' && context.turnText.trim()
    || (typeof p.query === 'string' ? p.query : '')).trim().slice(-600);
  const previous = active && Array.isArray(context.previous) && followUp.test(turn)
    ? context.previous.slice(-4).filter(r => ['user','assistant'].includes(r?.role) && typeof r.text === 'string')
      .map(r => r.text.slice(-140)).join(' ').slice(-300) : '';
  const intent = greeting.test(turn) ? 'greeting' : history.test(turn) ? 'history'
    : portrait.test(turn) ? 'portrait' : previous ? 'follow-up' : 'topic';
  const speaker = active && typeof context.speakerId === 'string' ? context.speakerId.slice(0,200) : '';
  const mentions = active && Array.isArray(context.mentions)
    ? context.mentions.filter(id => typeof id === 'string' && id.length <= 200).slice(0,4) : [];
  return { active, turn, previous, speaker, mentions, intent,
    query: previous ? (previous + ' ' + turn).slice(-600) : turn };
}

function relatedToPerson(item, targets) {
  if (!targets.length || !item.id.startsWith('event:') && !item.id.startsWith('recent:')) return true;
  const ids = new Set(targets.map(person=>person.id.replace(/^qq:/,'')));
  const attributed = item.participants?.length ? item.participants :
    (item.sourceRefs || []).map(ref=>ref.actorId).filter(Boolean);
  if (!attributed.length) return true; // legacy window-only events
  return attributed.some(id=>ids.has(String(id).replace(/^qq:/,''))) ||
    targets.some(person=>person.name.length>1 && item.text.includes(person.name));
}

export function rankConversation(items, plan, limit, targets=[]) {
  const seen = new Set();
  const current = new Set(items.filter(item=>item.matchMethod==='state')
    .map(item=>JSON.stringify([item.fieldOwner,item.fieldKey])));
  const ranked = items.filter(item=>{
    if (!relatedToPerson(item,targets)) return false;
    if (plan.intent!=='history' && item.layer==='profile' && item.fieldKey &&
        current.has(JSON.stringify([item.fieldOwner,item.fieldKey]))) return false;
    return true;
  }).map(item => {
    const fact = ['profile','semantic'].includes(item.layer);
    const match = topicScore(plan.turn,item.text) + 0.45 * topicScore(plan.previous,item.text);
    const fit = plan.intent === 'history' ? !fact : plan.intent === 'portrait' ? fact : false;
    const trail = item.matchMethod === 'outcome' || item.matchMethod === 'progress';
    const reason = item.layer === 'observation' ? 'reminder' : item.id.startsWith('notice:') ? 'identity' : trail ? item.matchMethod
      : fit ? plan.intent : item.matchMethod || item.layer;
    const score = item.brokenLabel ? -1 : item.matchMethod === 'state' ? 20 + match : reason === 'reminder' ? 1000 : reason === 'identity' ? 100 :
      reason === 'outcome' ? 15 : reason === 'progress' ? 10 :
      match + (item.matchMethod==='attribute'?5:0) + (fit ? 1 : 0) + Math.min(2, Number(item.score) || 0) + (item.id.startsWith('evidence:') ? 1 : 0);
    return { item, score, reason };
  }).sort((a,b) => b.score-a.score);
  return ranked.filter(({item}) => {
    if (seen.has(item.id) || seen.has(item.text)) return false;
    seen.add(item.id);
    seen.add(item.text);
    return true;
  }).slice(0,limit);
}
