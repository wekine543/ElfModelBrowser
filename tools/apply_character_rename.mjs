// 批量执行人物改名：以 tools/character_rename_map.json 为准，重新生成关系网与人物卡，
// 并同步发布目录与已持久化的人物卡副本。可重复运行，已改过的数据不会再次替换。
// 用法：node tools/apply_character_rename.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRenameMap } from './character_rename_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web', 'graph');
const PUB = path.join(ROOT, 'publish');
const PUB_WEB = path.join(PUB, 'web', 'graph');
const PUB_CARDS = path.join(PUB, 'data', 'characters', 'cards.json');

function runGenerator(script) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', script)], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (r.status !== 0) throw new Error(`${script} failed with code ${r.status}`);
}

const rename = loadRenameMap();
console.log('开始按映射重新生成人物关系网与人物卡…');
runGenerator('build_character_graph.mjs');
runGenerator('build_character_cards.mjs');

// 发布目录中的 Web 数据直接同步最新生成结果。
fs.mkdirSync(PUB_WEB, { recursive: true });
for (const name of ['characters.json', 'cards.json']) {
  fs.copyFileSync(path.join(WEB, name), path.join(PUB_WEB, name));
}
if (fs.existsSync(path.join(WEB, 'avatars'))) {
  const src = path.join(WEB, 'avatars');
  const dst = path.join(PUB_WEB, 'avatars');
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

// 运行时持久化副本：以最新种子为底重建人物卡内容，保留已有的章节标题调整（如去掉「R18专属档案」）。
let persistedChanged = 0;
const freshCards = JSON.parse(fs.readFileSync(path.join(WEB, 'cards.json'), 'utf8'));
if (fs.existsSync(PUB_CARDS)) {
  const oldStore = JSON.parse(fs.readFileSync(PUB_CARDS, 'utf8'));
  const oldById = new Map((oldStore.cards || []).map((c) => [c.id, c]));
  const nextCards = structuredClone(freshCards.cards);
  for (const card of nextCards) {
    const old = oldById.get(card.id);
    if (!old || !Array.isArray(old.sections) || old.sections.length !== card.sections.length) continue;
    card.sections.forEach((sec, i) => { sec.title = old.sections[i].title; });
  }
  const oldJson = JSON.stringify(oldStore.cards || []);
  const nextJson = JSON.stringify(nextCards);
  if (oldJson !== nextJson) {
    fs.writeFileSync(PUB_CARDS, JSON.stringify({ ...oldStore, updatedAt: new Date().toISOString(), cards: nextCards }, null, 2) + '\n', 'utf8');
    persistedChanged = nextCards.length;
  }
}

// ---------------- 校验 ----------------
const graph = JSON.parse(fs.readFileSync(path.join(WEB, 'characters.json'), 'utf8'));
const cards = JSON.parse(fs.readFileSync(path.join(WEB, 'cards.json'), 'utf8'));
const errors = [];
if (graph.characters.length !== 191) errors.push('characters count ' + graph.characters.length);
if (cards.cards.length !== 191) errors.push('cards count ' + cards.cards.length);

const nameSet = new Map();
const cnSet = new Map();
const renamedIds = new Set(Object.keys(rename.byId));
const preexistingCnDup = new Set(['艾拉']);
for (const c of graph.characters) {
  const key = c.name.toLowerCase();
  if (nameSet.has(key)) errors.push(`重名英文名 ${c.name}: ${nameSet.get(key)} / ${c.id}`);
  nameSet.set(key, c.id);
  if (cnSet.has(c.cnName)) {
    const other = cnSet.get(c.cnName);
    const allowedOldDup = preexistingCnDup.has(c.cnName) && !renamedIds.has(other) && !renamedIds.has(c.id);
    if (!allowedOldDup) errors.push(`重名中文名 ${c.cnName}: ${other} / ${c.id}`);
  } else {
    cnSet.set(c.cnName, c.id);
  }
}

const byId = new Map(graph.characters.map((c) => [c.id, c]));
for (const [id, info] of Object.entries(rename.byId)) {
  const c = byId.get(id);
  if (!c) { errors.push('missing character ' + id); continue; }
  if (c.name !== info.name || c.cnName !== info.cnName) errors.push(`未更新 ${id}: ${c.name}/${c.cnName}`);
  if (!c.avatar || !fs.existsSync(path.join(WEB, c.avatar))) {
    errors.push(`头像文件缺失 ${id}: ${c.avatar}`);
  }
}
for (const c of graph.characters) {
  for (const r of c.relations) {
    if (!r.targetId) continue;
    const t = byId.get(r.targetId);
    if (!t || t.name !== r.target) errors.push(`关系目标名不一致 ${c.id}->${r.targetId}: ${r.target} vs ${t && t.name}`);
  }
}

for (const [id, info] of Object.entries(rename.byId)) {
  const card = cards.cards.find((c) => c.id === id);
  if (!card) { errors.push('missing card ' + id); continue; }
  if (card.name !== info.name) errors.push(`人物卡 name 未更新 ${id}: ${card.name}`);
  const title = card.header.find((f) => f.label === '姓名/称号');
  if (!title || !title.value.startsWith(info.name + '（' + info.cnName + ' /')) {
    errors.push(`人物卡姓名/称号未更新 ${id}: ${title && title.value}`);
  }
}

// 旧英文名（除已被某个新角色沿用的 mei 外）不应再出现在人物卡文本中。
const reused = new Set(Object.values(rename.byId).map((x) => x.name));
for (const oldName of rename.tokens.keys()) {
  if (reused.has(oldName)) continue;
  const re = new RegExp('(?<![A-Za-z])' + oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z])');
  for (const card of cards.cards) {
    const vals = [...card.header.map((f) => f.value)];
    for (const s of card.sections) for (const it of s.items) vals.push(it.value);
    if (vals.some((v) => re.test(v))) { errors.push(`残留旧英文名 ${oldName} in ${card.id}`); break; }
  }
}

// mei 同时是 ARC-14-091 的新英文名，单独确认 ARC-18-092 的旧称呼已被替换。
const oldMeiRef = cards.cards.some((card) => {
  const vals = card.header.map((f) => f.value);
  for (const s of card.sections) for (const it of s.items) vals.push(it.value);
  return vals.some((v) => v.includes('mei（陪护员）'));
});
if (oldMeiRef) errors.push('残留旧称呼 mei（陪护员）');

if (errors.length) {
  console.error('校验失败：');
  for (const e of errors) console.error(' - ' + e);
  process.exit(1);
}

console.log('人物关系网：', graph.characters.length, '人，', graph.stats.edges, '对关系');
console.log('人物卡：', cards.cards.length, '张；发布目录持久化副本更新', persistedChanged, '张');
console.log('校验通过：英文名/中文名无重复，关系目标与人物卡姓名均已同步，旧英文名无残留。');
