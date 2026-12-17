// The original cursor always covers a contiguous prefix. A second watermark covers
// fresh traffic during catch-up. Neither a failed fast window nor a replay moves the prefix.
export function scheduleWindows(options, pick, tsOf, range) {
  const {rows,state,now,limit,chatKey} = options;
  const cutoff = now - 86400000;
  const backlog = new Set();
  const recent = [], older = [];
  const empty = {chats:{}};
  for (const row of rows) {
    if (chatKey && row.chatKey !== chatKey) continue;
    const ts = tsOf(row);
    const cur = state.chats[row.chatKey] || {};
    if (range) {
      if (ts >= range.from && ts < range.to && ts > (cur.repairs?.[range.key] || 0) &&
          ts <= (cur.lastTs || 0) && !range.covered(ts)) older.push(row);
      continue;
    }
    if (ts <= (cur.lastTs || 0)) continue;
    if (ts < (cur.freshFrom || cutoff)) {
      older.push(row);
      backlog.add(row.chatKey);
    } else if (ts > (cur.freshTs || 0)) recent.push(row);
  }
  if (range) return pick({...options,rows:older,state:empty}).map(win=>({...win,repair:range.key}));
  const live = pick({...options,rows:recent,state:empty,perChat:true})
    .map(win => backlog.has(win.chatKey)
      ? {...win,freshFrom:state.chats[win.chatKey]?.freshFrom || cutoff} : win);
  // Prefer private conversations within each pass, preserving per-chat chronology.
  const counters = new Map();
  for (const win of live) {
    win.round = counters.get(win.chatKey) || 0;
    counters.set(win.chatKey,win.round+1);
  }
  live.sort((a,b)=>a.round-b.round || Number(b.chatKey.startsWith('private:'))-Number(a.chatKey.startsWith('private:')) || a.fromTs-b.fromTs);
  const archive = pick({...options,rows:older}).map(win=>({...win,archive:true}));
  if (limit===1 && archive.length && live.length && (state.chats[live[0].chatKey]?.liveRuns || 0)>=3) return archive.slice(0,1);
  const reserve = archive.length && limit>1 ? Math.max(1,Math.floor(limit/4)) : 0;
  const n = Math.min(live.length,limit-reserve);
  return [...live.slice(0,n), ...archive, ...live.slice(n)].slice(0,limit);
}

export function advanceLane(cur, win) {
  if (!win.repair) cur.liveRuns = win.archive ? 0 : Math.min(3,(cur.liveRuns || 0)+1);
  if (win.repair) {
    cur.repairs ??= {};
    cur.repairs[win.repair] = Math.max(cur.repairs[win.repair] || 0,win.toTs);
  } else if (win.freshFrom) {
    cur.freshFrom = win.freshFrom;
    cur.freshTs = Math.max(cur.freshTs || 0,win.toTs);
  } else {
    cur.lastTs = Math.max(cur.lastTs || 0,win.toTs);
    if (cur.lastTs >= cur.freshTs) {
      delete cur.freshFrom;
      delete cur.freshTs;
    }
  }
}

export function replyContext(messages, windows, keyOf) {
  const result = new Map();
  const byChat = new Map();
  for (const win of windows) {
    if (!byChat.has(win.chatKey)) byChat.set(win.chatKey,[]);
    byChat.get(win.chatKey).push(win);
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const targets = byChat.get(keyOf(message.scope));
    if (!targets) continue;
    for (const win of targets) {
      if (message.timestamp < win.fromTs || message.timestamp > win.toTs + 120000) continue;
      const list = result.get(win) || [];
      list.push([new Date(message.timestamp).toISOString(),String(message.text).slice(0,240)]);
      result.set(win,list.slice(-12));
    }
  }
  return result;
}
