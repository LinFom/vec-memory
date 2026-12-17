// 短名前缀登记工具的分类判据（tools/register-short-names.mjs）。
//
// 为什么值得单独锁：这个工具会**改 contacts 级别的资产**（entities.json 的 surface +
// registry 的历史编号）。它的三个分支只需要一次手滑就够出事：
//   · 把「registry 里已属于别人」的前缀当新名字写进去 ⇒ 悄悄改绑，谁的记忆记到谁头上说不清；
//   · 把 `o` / `37` / `【战犯】xx` 这种串当人名 ⇒ 正常文本被大面积替换；
//   · 把 `小红（状态）` 的整串当短名 ⇒ 等于没做，用户说「小红」照样认不出。
// 所以这里用真实 CLI + 临时 fixture 跑**输出文本**，不 import 内部函数（CLI 就是被跑的那个东西）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TOOL = path.resolve(import.meta.dirname, '..', 'tools', 'register-short-names.mjs');

function buildFixture({ registry, entities, normEntities }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shortname-'));
  fs.mkdirSync(path.join(root, 'input'), { recursive: true });
  const norm = path.join(root, 'legacy', 'data', 'memory-vec', 'normalizer');
  fs.mkdirSync(norm, { recursive: true });
  fs.writeFileSync(path.join(root, 'input', 'entities.json'),
    JSON.stringify(entities.map(e => ({ id: e.id, displayName: e.displayName, surfaces: e.surfaces || [] }))));
  fs.writeFileSync(path.join(norm, 'registry.json'), JSON.stringify({ version: 3, entries: registry }));
  // ⚠️ 只有 normalizer/entities.json 带 label —— input/entities.json 没有。
  fs.writeFileSync(path.join(norm, 'entities.json'),
    JSON.stringify({ version: 3, entities: normEntities }));
  return root;
}

function run(root) {
  return execFileSync(process.execPath, [TOOL, '--space', root], { cwd: root, encoding: 'utf8', timeout: 30000 });
}

const ents = [
  { id: 'qq:1', displayName: '小红（状态A）' },
  { id: 'qq:2', displayName: '小蓝（状态B）' },
  { id: 'qq:3', displayName: '小绿' }
];
const normEntities = [
  { id: 'qq:1', label: 'P1', surface: ['小红（状态A）'] },
  { id: 'qq:2', label: 'P2', surface: ['小蓝（状态B）'] },
  { id: 'qq:3', label: 'P3', surface: ['小绿'] }
];

test('长名片的前缀被抽成候选，整串不会被当短名', () => {
  const root = buildFixture({
    entities: ents, normEntities,
    registry: [
      { term: '小红（状态A）', label: 'P1', hitCount: 5000 },
      { term: '小蓝（状态B）', label: 'P2', hitCount: 3000 }
    ]
  });
  const out = run(root);
  assert.match(out, /=== A（≥1000 次/, '命中 ≥1000 应进 A 档');
  assert.match(out, /^\s+5000\s+小红\s+P1/m, '应列出短名「小红」→ P1');
  assert.doesNotMatch(out, /^\s+\d+\s+小红（状态A）/m, '整串昵称不该出现在候选里');
});

test('registry 里已属于别人的前缀 → rebind，不进 ok', () => {
  const root = buildFixture({
    entities: ents, normEntities,
    registry: [
      { term: '小红（状态A）', label: 'P1', hitCount: 5000 },
      // 同一个串已经被登记给了 P3 —— 直接写进去就是把 P3 的名字挪给 P1
      { term: '小红', label: 'P3', hitCount: 9000 }
    ]
  });
  const out = run(root);
  assert.match(out, /rebind 1/, '统计行应报 1 条 rebind');
  assert.match(out, /小红\s+registry=P3 → 名片=P1/, 'rebind 区应写清旧绑定与名片指向');
  // ok 区里不许再出现它（否则 apply 会把它当新名字写）
  const okSection = out.split('=== rebind')[0];
  assert.doesNotMatch(okSection, /^\s+\d+\s+小红\s+P1$/m, 'rebind 项不能同时出现在 A/B 档');
});

test('registry 已绑定同一人 → already，不重复写', () => {
  const root = buildFixture({
    entities: ents, normEntities,
    registry: [
      { term: '小红（状态A）', label: 'P1', hitCount: 5000 },
      { term: '小红', label: 'P1', hitCount: 4000 }
    ]
  });
  const out = run(root);
  assert.match(out, /already 1/, '已经是同一个人的应计入 already');
  assert.doesNotMatch(out, /小红\s+registry=/, 'already 不该出现在 rebind 区');
});

test('单字 / 纯数字 / 装饰括号 / 通用称呼一律 unsafe', () => {
  const root = buildFixture({
    entities: [ents[0]], normEntities: [normEntities[0]],
    registry: [
      { term: '小红（状态A）', label: 'P1', hitCount: 5000 },
      { term: '左（陈粒见过版）', label: 'P9', hitCount: 300 },
      { term: '37（选手）', label: 'P8', hitCount: 700 },
      { term: '【甲级战犯】虚仔（老大真爱粉）', label: 'P7', hitCount: 3000 },
      { term: '帅哥（打老婆版）', label: 'P6', hitCount: 800 }
    ]
  });
  const out = run(root);
  const unsafe = out.split('=== unsafe')[1].split('=== rebind')[0];
  assert.match(unsafe, /左\s+单字/);
  assert.match(unsafe, /37\s+纯数字/);
  assert.match(unsafe, /【甲级战犯】虚仔\s+装饰括号/);
  assert.match(unsafe, /帅哥\s+通用词/);
  // 它们都不许漏到 A/B 档
  const okSection = out.split('=== unsafe')[0];
  assert.doesNotMatch(okSection, /^\s+\d+\s+左\s/m);
  assert.doesNotMatch(okSection, /^\s+\d+\s+帅哥\s/m);
});

test('同一前缀指向多个 label → conflict，须人工裁决', () => {
  const root = buildFixture({
    entities: ents, normEntities,
    registry: [
      { term: '小红（状态A）', label: 'P1', hitCount: 5000 },
      { term: '小红（另一个签名）', label: 'P2', hitCount: 4000 }
    ]
  });
  const out = run(root);
  assert.match(out, /conflict 1/);
  assert.match(out, /小红\s+P1×1,P2×1/);
});
