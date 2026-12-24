import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MemoryError } from '../core/durable-log.mjs';

// Cache metadata only. Replacing a file (including a restore) invalidates its entry.
const metadata = new Map();
const names = /^lessons-(?:private|group)-[0-9]{1,24}$/;
const hash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
function check(ok) {
  if (!ok) throw new MemoryError('INVALID_ROLE_MEMORY', 'Invalid role memory request', 400);
}
function validate(rows) {
  check(Array.isArray(rows) && rows.every(r => r && typeof r === 'object' && !Array.isArray(r)));
  check(rows.length <= 200 && rows.every(r => typeof r.id === 'string' && Array.isArray(r.keys) &&
    r.keys.every(k => typeof k === 'string') && typeof r.when === 'string' && typeof r.how === 'string'));
}

// Per-space, private documents. Revisions are content hashes shared with the adapter.
// Only the owning project can load these records, including the manifest.
export function roleMemory(dir, body, save) {
  const filename = key => path.join(dir, key + '.json');
  const load = key => JSON.parse(fs.readFileSync(filename(key), 'utf8'));
  const info = ({revision, rows}) => ({ revision, count: rows.length });
  if (body?.action === 'list') {
    const entries = {};
    if (fs.existsSync(dir)) for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const key = file.slice(0,-5);
      if (!names.test(key)) continue;
      const stat = fs.lstatSync(filename(key), {bigint:true});
      check(stat.isFile());
      const stamp = [stat.ino, stat.mtimeNs, stat.size].join(':');
      let cached = metadata.get(filename(key));
      if (cached?.stamp !== stamp) {
        cached = {stamp, info:info(load(key))};
        if (metadata.size >= 2048) metadata.delete(metadata.keys().next().value);
        metadata.set(filename(key),cached);
      }
      entries[key] = cached.info;
    }
    return { entries };
  }
  const { key, action, expected } = body ?? {};
  check(typeof key === 'string' && names.test(key));
  const file = filename(key);
  if (fs.existsSync(file)) check(fs.lstatSync(file).isFile());
  const prior = fs.existsSync(file) ? load(key) : {revision:null, rows:[]};
  check(Array.isArray(prior.rows) && (prior.revision === null || hash(prior.rows) === prior.revision));
  if (action === 'read') return { ...info(prior), rows:prior.rows };
  check(action === 'replace');
  if (expected !== prior.revision) throw new MemoryError('ROLE_MEMORY_CONFLICT', 'Role memory changed', 409);
  const rows = body.rows;
  validate(rows);
  const revision = hash(rows);
  if (prior.revision !== revision) save(file, {revision, count:rows.length, rows});
  return {revision, count:rows.length};
}
