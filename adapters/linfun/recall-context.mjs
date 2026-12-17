// Only the delivery that triggered this turn can identify the speaker.
export function recallContext(ctx, store) {
  const visible = row => row && !row.recalled && row.senderId !== 'mv-inject';
  const triggers = (ctx.triggerEntries || []).filter(row => visible(row) && !row.self);
  const last = triggers.at(-1);
  if (!last) return {};
  const actor = row => String(row.senderId ?? row.sender?.id ?? '');
  const speakerId = actor(last);
  const mentions = [...String(last.text || '').matchAll(/\[CQ:at,qq=(\d+)\]/g)].map(m => m[1]).filter(id => id !== String(ctx.selfId || ''));
  const previous = [];
  try {
    const rows = store?.recent?.(ctx.chatKey, { limit: 16, includeSelf: true }) || [];
    const start = Number(triggers[0].id);
    for (const row of rows.filter(visible).sort((a,b) => a.id - b.id)) {
      if (!(Number(row.id) < start) || (!row.self && actor(row) !== speakerId)) continue;
      if (last.ts && row.ts && (last.ts - row.ts > 1800000 || row.ts > last.ts)) continue;
      const text = String(row.text || '').replace(/\[CQ:[^\]]+\]/g, '').trim().slice(-140);
      if (text) previous.push({ role: row.self ? 'assistant' : 'user', text });
    }
  } catch { /* a host without chat history still supplies the trigger */ }
  for (const row of triggers.slice(0,-1)) {
    if (actor(row)===speakerId && row.text) previous.push({role:'user',text:String(row.text).slice(-140)});
  }
  return { speakerId, mentions, previous: previous.slice(-4),
    turnText: String(last.text || '').replace(/\[CQ:[^\]]+\]/g,'').slice(-600) };
}
