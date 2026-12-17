import { embedQueries, embedDocuments, checkEndpoint } from '../core/embed.mjs';
import { cosine, tokenOverlapSims } from '../core/inject.mjs';
import { encodingIdentity } from '../core/vector-generation.mjs';

const DOC_VECTOR_CACHE=new Map(),DOC_VECTOR_MAX=20000;
async function documentVectors(texts,ep,rt){
 const key=text=>`${ep.baseURL||''}|${encodingIdentity(rt.settings)}|${text}`;
 const missing=[],seen=new Set();
 for(const text of texts){const k=key(text);if(!DOC_VECTOR_CACHE.has(k)&&!seen.has(k)){seen.add(k);missing.push({k,text});}}
 if(missing.length){
  const got=(await embedDocuments(missing.map(m=>m.text),{...ep,normalizer:rt.normalizer})).vectors;
  got.forEach((v,i)=>{const m=missing[i];if(!m)return;if(DOC_VECTOR_CACHE.size>=DOC_VECTOR_MAX)DOC_VECTOR_CACHE.clear();DOC_VECTOR_CACHE.set(m.k,v);});
 }
 return texts.map(text=>DOC_VECTOR_CACHE.get(key(text))||null);
}

export function fieldSearch(rt, endpoint, query, budget) {
  const ep = {...endpoint, signal:AbortSignal.timeout(budget), retries:0, normalizer:rt.normalizer};
  const q = query && rt.normalizer.normalize(query,{context:'query',register:false}).text;
  let pending;
  const sharedQuery = () => pending ??= embedQueries([q],ep);
  async function score(fields, useVectors, contextual) {
    if (!q || !fields.length) return {sims:null,metric:'none'};
    const kw = tokenOverlapSims(fields.map(c=>c.line),q);
    const fallback = {sims:kw,metric:'keyword'};
    if (!useVectors) return fallback;
    if (!checkEndpoint(ep).ok) return {...fallback,degraded:{code:'EMBED_UNCONFIGURED'}};
    try {
      // Context already limits the pool to the requested people. Do not require a keyword match.
      const order = contextual ? fields.slice(0,64).map((_,i)=>i) :
        kw.map((s,i)=>({s,i})).sort((a,b)=>b.s-a.s).slice(0,10).map(x=>x.i);
      const indices=[],texts=[];
      for (const i of order) {
        try {
          texts.push(rt.normalizer.normalize(fields[i].line,{context:'document',register:false}).text);
          indices.push(i);
        } catch { /* retain keyword scores for unusable rows */ }
      }
      if (!texts.length) return {...fallback,degraded:{code:'EMBED_EMPTY'}};
      const [{vectors},docs] = await Promise.all([sharedQuery(),documentVectors(texts,ep,rt)]);
      const sims = [...kw];
      docs.forEach((v,i)=>{if(v)sims[indices[i]]=Math.max(sims[indices[i]],cosine(vectors[0],v));});
      return {sims,metric:'vector'};
    } catch (e) {return {...fallback,degraded:{code:'EMBED_FAILED',reason:e.message}};}
  }
  return {score,sharedQuery};
}
