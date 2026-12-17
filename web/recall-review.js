const labels = {greeting:'寒暄',history:'回忆往事',portrait:'人物印象','follow-up':'承接前文',
  attribute:'问题点名的属性',source:'历史原话',relationship:'已确认关系',topic:'当前话题',keyword:'词语相关',semantic:'语义相关',state:'本人状态',task:'未完约定',
  profile:'人物资料',subject:'事物印象',recent:'近期经历',vector:'语义相关',identity:'身份提示',reminder:'提醒'};
const label = key => labels[key] || key;
const format = ts => ts ? new Date(ts).toLocaleString('zh-CN') : '暂无';
export function mountRecallReview(root,{space,api,esc}) {
  const field = id => document.getElementById(id).value.trim();
  const route = 'spaces/'+encodeURIComponent(space)+'/';
  const post = (op,body) => api(route+op,'POST',body,{quiet:true});
  const day = new Date();
  day.setMinutes(day.getMinutes()-day.getTimezoneOffset());
  root.innerHTML = `
    <div class="card"><h2>模拟一次自动回忆</h2>
      <p class="field-note">沿用上方会话和问题。同时运行旧协议和带上下文的查询，不消费提醒或强化记忆。启用向量时会调用已配置的模型。</p>
      <div class="toolbar">
        <label class="field">发言人 ID<input id="rr-speaker" class="inp" placeholder="用于识别“我”"></label>
        <label class="field">前一句话<input id="rr-before" class="inp" placeholder="例如，刚才在讨论奶茶甜度"></label>
        <button class="btn primary" type="button" id="rr-compare">对照回忆</button>
      </div>
      <div id="rr-result" role="status" aria-live="polite"></div>
    </div>
    <div class="card"><h2>检查历史整理</h2>
      <p class="field-note">按本地日期查看上方会话。没有事件摘要可能是当时没有值得记录的事。补录每次处理一批，只生成历史事件，会调用整理模型。</p>
      <div class="toolbar">
        <label class="field narrow">日期<input type="date" class="inp" id="rr-day" value="${day.toISOString().slice(0,10)}"></label>
        <button type="button" class="btn" id="rr-check">检查覆盖</button>
        <button type="button" class="btn" id="rr-repair" disabled>补录一批</button>
      </div>
      <div id="rr-coverage" role="status" aria-live="polite"></div>
    </div>`;
  const el = id => root.querySelector('#rr-'+id);
  const scope = () => {
    const id=field('ri');
    if(!id) throw Error('请先填写上方会话 ID。');
    return {kind:field('rk'),id};
  };
  function render(reply,title,elapsed) {
    const stage=reply.debug?.stage;
    const fallback=Object.values(reply.degraded||{}).map(d=>d.code).join('、');
    return `<section style="min-width:0;overflow-wrap:anywhere"><h3>${title} · ${elapsed} ms</h3>
      <p class="field-note">${stage?.intent ? esc(label(stage.intent))+' · '+(stage.usedContext?'已结合前文':'只看本轮')+' · '+stage.candidates+' 条候选' : '仅使用当前问题'}
      ${fallback?' · 降级 '+esc(fallback):''}</p>
      ${reply.items.map((item,i)=>{
        const rank=stage?.ranking?.[i];
        return '<div class="row"><div class="body"><div class="t">'+esc(item.text)+'</div><div class="m">'+
          esc(label(rank?.reason||item.layer))+(rank?' · 排序分 '+Number(rank.score).toFixed(2):'')+
          ' · '+(item.sourceRefs?.length||0)+' 条来源</div></div></div>';
      }).join('')||'<p class="field-note">没有适合带入对话的记忆。</p>'}</section>`;
  }
  const compare=el('compare');
  compare.onclick=async()=>{
    const output=el('result');
    compare.disabled=true;
    output.textContent='正在查询…';
    try {
      const body={query:field('q'),scope:scope(),purpose:'automatic',agentView:true,debug:true,preview:true,suppressReminder:true};
      if(!body.query)throw Error('请先填写上方问题。');
      const context={speakerId:field('rr-speaker'),turnText:body.query,previous:[{role:'user',text:field('rr-before')}]};
      const run=async(extra,title)=>{
        const start=performance.now();
        const reply=await post('recall',{...body,...extra});
        return render(reply,title,Math.round(performance.now()-start));
      };
      const old=await run({limit:3},'原协议');
      if(!root.isConnected)return;
      const current=await run({limit:8,context},'带上下文');
      output.innerHTML='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:18px">'+old+current+'</div>';
    }catch(e){output.textContent=e.message;}finally{compare.disabled=false;}
  };
  const check=el('check'),repair=el('repair'),output=el('coverage');
  let checked='';
  async function coverage(run) {
    check.disabled=repair.disabled=true;
    try {
      const from=new Date(field('rr-day')+'T00:00:00'),end=new Date(from);
      if(!Number.isFinite(+from))throw Error('请填写日期。');
      end.setDate(end.getDate()+1);
      const body={scope:scope(),from:+from,to:+end};
      if(run) {
        if(checked!==JSON.stringify(body))throw Error('会话或日期已更改，请重新检查。');
        const job=await post('jobs',{type:'consolidate',scope:body.scope,repair:{from:+from,to:+end},operationId:crypto.randomUUID()});
        output.textContent='补录已提交，正在等待结果…';
        for(let i=0;i<180 && root.isConnected;i++){
          await new Promise(resolve=>setTimeout(resolve,2000));
          const {job:state}=await api(route+'jobs/'+encodeURIComponent(job.jobId),'GET');
          if(state.status==='failed')throw Error(state.error?.message||state.error||'补录失败');
          if(state.status==='completed')break;
          if(i===179)throw Error('仍在处理，可稍后检查覆盖或在任务列表查看结果。');
        }
      }
      if(!root.isConnected)return;
      const r=await post('coverage',body);
      checked=JSON.stringify(body);
      output.innerHTML=`<p>用户消息 <b>${r.messages}</b> · 事件 <b>${r.events}</b> · 待正常整理 <b>${r.pending}</b> · 可补录消息 <b>${r.eligible}</b></p>
        <p class="field-note">连续整理到 ${format(r.cursor)} · 优先整理到 ${format(r.freshCursor)} · 本次补录到 ${format(r.repairedThrough)}</p>`;
      repair.disabled=!r.eligible;
    }catch(e){output.textContent=e.message;}finally{check.disabled=false;}
  }
  check.onclick=()=>coverage(false);
  repair.onclick=()=>coverage(true);
}
