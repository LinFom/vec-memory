import { randomUUID } from 'node:crypto';
import { MemoryError } from '../core/durable-log.mjs';

const week = 7 * 86400000;
const validText = (s, limit) => typeof s === 'string' && s.trim() && [...s].length <= limit;
function check(ok) {
  if (!ok) throw new MemoryError('INVALID_WORKING_STATE', 'Invalid private working state', 400);
}

// Each slot has its own modification time, including empty slots (deletion markers).
// A delayed retry for one room cannot replace newer state or affect another room.
function normalize(change, now) {
  const { key, at, value } = change ?? {};
  const time = t => Number.isSafeInteger(t) && t > 0 && t <= now + 60000;
  check(time(at));
  if (key === 'thought') {
    check(value === null || (time(value?.at) && validText(value?.text, 400)));
    return { key, at, value: value && { text: value.text, at: value.at } };
  }
  check(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && Array.isArray(value) && value.length <= 3);
  return { key, at, value: value.map(row => {
    check(time(row?.at) && validText(row.topic, 32) && validText(row.text, 600) &&
      Array.isArray(row.ids) && row.ids.length <= 4 && row.ids.every(id => typeof id === 'string' && /^-?\d{1,24}$/.test(id)));
    return { key, at: row.at, topic: row.topic, text: row.text, ids: row.ids };
  }) };
}

export function syncWorkingState(saved, body, save, now = Date.now()) {
  const updates = body?.updates ?? [];
  check(Array.isArray(updates) && updates.length <= 601);
  const slots = new Map();
  let changed = false;
  for (const row of saved?.slots ?? []) {
    if (row.key !== 'thought' && now - row.at >= week) changed = true;
    else slots.set(row.key, row);
  }
  for (const update of updates) {
    const row = normalize(update, now);
    const prior = slots.get(row.key);
    if (prior && (update.seed || prior.at >= row.at)) continue;
    if (row.key !== 'thought' && now - row.at >= week) continue;
    slots.set(row.key, row);
    changed = true;
  }
  if (changed) {
    const recent = [...slots.values()].filter(r => r.key !== 'thought').sort((a,b) => b.at - a.at).slice(0,600);
    if (slots.has('thought')) recent.unshift(slots.get('thought'));
    saved = { revision: randomUUID(), slots: recent };
    save(saved);
  }
  const revision = saved?.revision ?? 'empty';
  return body.revision === revision ? { revision } : { revision, slots: saved?.slots ?? [] };
}
