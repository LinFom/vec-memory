import {tokenOverlapSims} from './inject.mjs';

export function impressionFields(candidates,profiles) {
  return [...candidates.map(c=>({...c,section:'semantic'})),...profiles.flatMap(c=>
    (c.rec?.content?.items||[]).map(item=>({...c,section:'profile',itemKey:item.k,
      line:`${item.k}=${Array.isArray(item.v)?item.v.join('、'):String(item.v)}`})))];
}

export function keywordImpressions({candidates=[],profiles=[],query='',limit=2,sims=null,focusLabels=null,strict=false}={}) {
  if(!String(query).trim())return [];
  const pool=impressionFields(candidates,profiles);
  // A name is a useful lead, but the requested attribute must outrank name-only matches.
  const wordBodies=tokenOverlapSims(pool.map(c=>c.line),String(query));
  const bodies=pool.map((c,i)=>Array.isArray(sims)?Math.max(wordBodies[i],Number(sims[i])||0):wordBodies[i]);
  const names=tokenOverlapSims(pool.map(c=>c.who),String(query));
  const focus=focusLabels instanceof Set&&focusLabels.size?focusLabels:null;
  const scored=pool.map((c,i)=>{
    const mine=!!focus&&(focus.has(String(c.rec?.speaker))||focus.has(String(c.rec?.target||'')));
    // 「你自己」不在自动注入里补：人设本来就在 system prompt 里，
    // 再注入一遍只会挤掉「最近发生过的事」（实测问「刻晴」会补上「你自己：画稿/异色瞳」）。
    const self=String(c.rec?.speaker)==='SELF';
    const exactField = strict && c.itemKey?.length >= 2 && query.includes(c.itemKey);
    return {...c,exactField,vectorMatch:Number(sims?.[i])>wordBodies[i],literal:wordBodies[i],bodyScore:bodies[i],keywordScore:bodies[i]*2+names[i]*0.25+(exactField?5:0),mine,self};
  });
  const cap=Math.max(0,Math.min(strict?6:2,Number(limit)||2));
  if(!cap)return [];
  const out=[];
  const broad = /印象|是谁|档案|性格|什么样|怎么样|介绍|喜欢什么/.test(query);
  const ranked = scored.filter(c => !c.self && (!focus || c.mine) &&
    (c.exactField || c.literal > 0 || c.bodyScore > (strict ? 0.32 : 0) || (c.mine && (!strict || broad)) || (!focus && c.keywordScore > 0)))
    .sort((a,b) => b.keywordScore-a.keywordScore || kindRank(b.rec)-kindRank(a.rec) ||
      Number(b.credibility)-Number(a.credibility) || Number(b.rec?.rev||0)-Number(a.rec?.rev||0));
  out.push(...ranked.slice(0,cap));
  return out.map(c=>({...c,line:c.line.length>180?c.line.slice(0,180)+'…':c.line}));
}

// 同一个人被点名时，「他是什么样的人」比「他今天说了什么」更该先给。
const KIND_RANK={speaker_profile:5,trait:4,preference:3,attitude:3,relationship:2,event:1,topic:1};
function kindRank(rec){return KIND_RANK[String(rec?.fact_kind)]||0;}
