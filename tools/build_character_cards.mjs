// 解析《人物卡》文本为结构化 cards.json（供人物详情展示与导入导出作为初始模板）。
// 用法：node tools/build_character_cards.mjs [人物卡.txt] [输出文件 web/graph/cards.json]
import fs from 'node:fs';
import path from 'node:path';
import { applyRenameToCard, loadRenameMap } from './character_rename_lib.mjs';

const SRC = path.resolve(process.argv[2] || 'C:/Users/wekine/Downloads/新建文件夹/人物卡.txt');
const OUT = path.resolve(process.argv[3] || path.join(process.cwd(), 'web/graph/cards.json'));

const raw = fs.readFileSync(SRC, 'utf8').replace(/^\uFEFF/, '');
const lines = raw.split(/\r?\n/);

const blocks = [];
let cur = null;
for (const line of lines) {
  const m = line.match(/^###\s+(\d+)\.\s+(.+?)\s*$/);
  if (m) {
    cur = { order: Number(m[1]), name: m[2].trim(), lines: [] };
    blocks.push(cur);
    continue;
  }
  if (cur) cur.lines.push(line);
}

function parseCard(block) {
  const header = [];
  const sections = [];
  let section = null;
  for (const line of block.lines) {
    const l = line.trim();
    if (!l || /^-{5,}/.test(l)) continue;
    const sm = l.match(/^####\s*[—\-]+\s*(.+?)\s*[—\-]+$/);
    if (sm) {
      section = { title: sm[1].trim(), items: [] };
      sections.push(section);
      continue;
    }
    const hm = l.match(/^>\s*\*\*【(.+?)】\*\*\s*[：:]\s*(.*)$/);
    if (hm) {
      header.push({ label: hm[1].trim(), value: hm[2].trim() });
      continue;
    }
    const im = l.match(/^[*-]\s*\*\*(.+?)\*\*\s*[：:]\s*(.*)$/);
    if (im) {
      if (section) section.items.push({ label: im[1].trim(), value: im[2].trim() });
      continue;
    }
    // 批次标题、花名册等面板文字不属于人物卡内容，直接跳过。
  }
  const idField = header.find((f) => f.label === '角色编号');
  // 所属小队只保留队伍名，不再带「（5人）」这类人数描述。
  for (const f of header) {
    if (f.label === '所属小队') {
      f.value = f.value.replace(/\s*[（(]\s*\d+\s*人\s*[）)]\s*$/, '').trim();
    }
  }
  const id = idField ? idField.value.trim() : '';
  return { order: block.order, id, name: block.name, header, sections };
}

const rename = loadRenameMap();
const cards = blocks.map(parseCard).map((card) => {
  applyRenameToCard(card, rename);
  return card;
});
const missingId = cards.filter((c) => !c.id);
if (missingId.length) throw new Error('人物卡缺少角色编号: ' + missingId.map((c) => c.name).join(', '));
const dup = cards.map((c) => c.id).filter((id, i, arr) => arr.indexOf(id) !== i);
if (dup.length) throw new Error('人物卡角色编号重复: ' + dup.join(', '));

fs.mkdirSync(path.dirname(OUT), { recursive: true });
const payload = {
  version: 1,
  updatedAt: new Date().toISOString(),
  cards,
};
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8');

const sections = {};
for (const c of cards) for (const s of c.sections) sections[s.title] = (sections[s.title] || 0) + 1;
console.log('cards', cards.length, 'sections', JSON.stringify(sections));
console.log('written', OUT, fs.statSync(OUT).size, 'bytes');
