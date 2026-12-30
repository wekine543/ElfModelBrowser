// 人物改名映射的共享逻辑：关系图生成、人物卡生成与批量改名脚本都走这里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RENAME_MAP_PATH = path.join(HERE, 'character_rename_map.json');

export function loadRenameMap() {
  const data = JSON.parse(fs.readFileSync(RENAME_MAP_PATH, 'utf8'));
  const map = data.characters || {};
  // 英文名按整词匹配，长名字优先，避免短名先命中。
  const tokens = new Map();
  for (const info of Object.values(map)) {
    if (info.oldName !== info.name) tokens.set(info.oldName, info.name);
  }
  const keys = [...tokens.keys()].sort((a, b) => b.length - a.length);
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = keys.length
    ? new RegExp('(?<![A-Za-z])(?:' + keys.map(escape).join('|') + ')(?![A-Za-z])', 'g')
    : null;
  return {
    byId: map,
    tokens,
    replaceEnglish(text) {
      if (!re || typeof text !== 'string') return text;
      return text.replace(re, (m) => (tokens.has(m) ? tokens.get(m) : m));
    },
  };
}

// 对单张人物卡应用改名：
// - 所有正文里的旧英文名整词替换（关系网、社会关系等跨人物引用也要同步）
// - 本人卡的「姓名/称号」中文名、自称对话里的旧中文名一并更新
export function applyRenameToCard(card, rename) {
  const info = rename.byId[card.id];
  let changed = false;
  for (const f of card.header || []) {
    const before = f.value;
    f.value = rename.replaceEnglish(f.value);
    if (f.label === '姓名/称号' && info && info.oldCnName !== info.cnName) {
      const prefix = info.name + '（' + info.oldCnName;
      if (f.value.startsWith(prefix)) f.value = info.name + '（' + info.cnName + f.value.slice(prefix.length);
    }
    if (f.value !== before) changed = true;
  }
  for (const sec of card.sections || []) {
    for (const it of sec.items || []) {
      const before = it.value;
      it.value = rename.replaceEnglish(it.value);
      if (info && info.oldCnName !== info.cnName && it.label === '失谐躁动表现（战损/堕落状态）') {
        it.value = it.value.split(info.oldCnName).join(info.cnName);
      }
      if (it.value !== before) changed = true;
    }
  }
  if (info && card.name !== info.name) {
    card.name = info.name;
    changed = true;
  }
  return changed;
}
