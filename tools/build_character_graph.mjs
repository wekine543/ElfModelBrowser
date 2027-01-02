// 生成人物关系图数据集：合并 关系1/关系2 JSON，复制头像并按势力/小队预计算布局。
// 用法：node tools/build_character_graph.mjs [pics目录] [输出目录 web/graph]
import fs from 'node:fs';
import path from 'node:path';
import { loadRenameMap } from './character_rename_lib.mjs';

const SRC = path.resolve(process.argv[2] || 'C:/Users/wekine/Downloads/pics');
const OUT = path.resolve(process.argv[3] || path.join(process.cwd(), 'web/graph'));

// 关系数据里的名字与头像文件名有少量拼写差异，按文件名对应关系映射。
const AVATAR_ALIAS = {
  'elvenan': 'elvena.n',
  'elvenas': 'elvena.s',
  'karlinaa': 'kariinaa',
  'karlinaa (2)': 'kariinaa (2)',
  'liriel': 'lirlel',
  'ivy': 'lvy',
  'reles': 'relas',
  'setsuyu': 'setsuyo',
  'toto galore': 'toto',
  'ishyari': 'ishyani',
  'seoeun': 'seeun',
  'yeonhwa': 'younghwa',
  'yoona': 'yoon',
  'yeri': 'yerin',
};

// 缺图人物与重复头像人物按人物卡形象描述指定头像。
// 键为角色编号，值为源素材目录中的头像文件名。
const AVATAR_BY_ID = {
  'ARC-14-091': 'mei.jpg',      // Mei：乌黑波浪长发、红唇（保留原图）
  'ARC-18-092': 'weena.jpg',    // mei：乌黑长直发、白高领、清纯
  'ARC-31-180': 'susu.jpg',     // yeonhwa：乌黑盘发、成熟干练
  'ARC-31-183': 'younghwa.jpg', // younghwa：盘发配额饰、红唇（保留原图）
  'ARC-29-109': 'nako.jpg',     // neko：栗棕发、齐刘海、猫系大眼
  'ARC-33-152': 'shirou.jpg',   // shiori：深色长发、米白高领、古典温婉
  'ARC-32-153': 'yuruan.jpg',   // sienna：金色半扎长发、耳坠、舞台气质
  'ARC-34-154': 'yyvdb.jpg',    // silvia：银灰金长发、金饰、女伯爵
  'ARC-37-155': 'suzuki.jpg',   // sohee：乌黑薄刘海、发顶束起、元气
  'ARC-34-156': 'soyoun.jpg',   // solene：深棕长卷、年轻千金
  'ARC-38-158': 'mel.jpg',      // sophia：纯白修女头纱、白高领
  'ARC-32-160': 'valentine.jpg',// stella：银白长发、星芒额饰、歌剧女高音
  'ARC-33-162': 'xuan.jpg',     // sumire：深黑齐刘海、小巧发饰、学院
  'ARC-36-164': 'vell.jpg',     // talia：栗棕高马尾、英气锐利
  'ARC-37-165': 'weenter.jpg',  // tamara：赤褐大波浪、明艳大气
  'ARC-37-166': 'tsugumi.jpg',  // tessa：深棕盘发、成熟端庄
  'ARC-33-168': 'villi.jpg',    // tsubaki：乌黑齐刘海、红唇、黑金暗红
  'ARC-38-169': 'yue.jpg',      // una：浅栗棕薄刘海、温柔
  'ARC-34-170': 'xi.jpg',       // valeria：乌黑长发、繁复星芒额饰、红唇
  'ARC-38-171': 'urula.jpg',    // vanessa：深棕中分长发、温柔端庄
  'ARC-35-172': 'Vesper.jpg',   // vera：黑发侧分、冷艳红唇
  'ARC-34-173': 'valerie.jpg',  // vivian：蜜金长发、温柔名媛
  'ARC-38-174': 'zadward.jpg',  // wendy：深棕齐刘海、温柔清秀
  'ARC-35-177': 'siho.jpg',     // xueer：银白长直发、薄刘海、楚楚可怜
  'ARC-33-184': 'suling.jpg',   // yui：齐肩短发
  'ARC-32-186': 'tomoko.jpg',   // yuna：双马尾、舞台偶像妆造
  'ARC-33-187': 'yuan.jpg',     // yuri：乌黑长直发、清纯学妹
  'ARC-31-188': 'soojin.jpg',   // yvonne：蜜金灰棕长卷、金饰
  'ARC-35-190': 'yuzhi.jpg',    // zelda：乌黑长直中分、月牙面纹、冷艳
};

function readRelations(file) {
  let s = fs.readFileSync(path.join(SRC, file), 'utf8').replace(/^\uFEFF/, '');
  s = s.replace(/,\s*([}\]])/g, '$1');
  const j = JSON.parse(s);
  return j.character_relationships || [];
}

const rename = loadRenameMap();
const raw = [...readRelations('关系1.txt'), ...readRelations('关系2.txt')];
// 关系数据里存在仅大小写不同的同名人物（如 Mei / mei），先按原样精确匹配，再退回不区分大小写。
const byExactName = new Map();
const byLowerName = new Map();
for (const c of raw) {
  if (!byExactName.has(c.name)) byExactName.set(c.name, c);
  const key = c.name.toLowerCase();
  if (byLowerName.has(key)) continue;
  byLowerName.set(key, c);
}
const findRawByName = (name) => byExactName.get(name) || byLowerName.get(name.toLowerCase());
const rawChars = raw.map((c) => {
  const relations = (c.relations || c.relationships || []).map((r) => ({
    target: r.target,
    relation: r.relation,
  }));
  const rn = rename.byId[c.character_id];
  return {
    id: c.character_id,
    name: rn ? rn.name : c.name,
    cnName: rn ? rn.cnName : (c.cn_name || c.name),
    title: c.title || '',
    faction: c.faction || '未分类',
    squad: c.squad || '未编组',
    relations,
  };
});

// 势力按世界观家族排序，相近的大势力排在一起；未列出的按出现顺序附后。
const FACTION_ORDER = [
  '城市底层 / 地下互助网络',
  '城市工会',
  '灵压安全署 / 学院派',
  '灵压安全署 / 遮蔽部直属',
  '灵压安全署 / 神秘学外围',
  '灵脉公司 / 文化宣传节点',
  '灵脉公司 / 黑井技术与实验体',
  '灵脉公司 / 黑井叛逃与收容',
  '母系灵脉贵族 / 王室核心',
  '母系灵脉贵族',
  '林地精灵',
  '检疫区',
  '检疫区 / 地下互助网络',
  '男性权利组织 / 地下拆锚派',
];
// 参考战术地图配色：中等饱和度的平涂色块，适合浅灰底图与白色卡片。
const PALETTE = [
  '#5fa9a4', // 城市底层 / 地下互助网络
  '#d38f57', // 城市工会
  '#5f9fca', // 灵压安全署 / 学院派
  '#7f88c8', // 灵压安全署 / 遮蔽部直属
  '#a58ac6', // 灵压安全署 / 神秘学外围
  '#d6ae55', // 灵脉公司 / 文化宣传节点
  '#c98a5a', // 灵脉公司 / 黑井技术与实验体
  '#c97870', // 灵脉公司 / 黑井叛逃与收容
  '#b184c2', // 母系灵脉贵族 / 王室核心
  '#b57bb5', // 母系灵脉贵族
  '#6fa977', // 林地精灵
  '#c97f96', // 检疫区
  '#b7a66c', // 检疫区 / 地下互助网络
  '#b56b6b', // 男性权利组织 / 地下拆锚派
];

const factionNames = [];
for (const n of FACTION_ORDER) if (rawChars.some((c) => c.faction === n)) factionNames.push(n);
for (const c of rawChars) if (!factionNames.includes(c.faction)) factionNames.push(c.faction);

const factions = factionNames.map((name, i) => ({
  id: `F${String(i + 1).padStart(2, '0')}`,
  name,
  color: PALETTE[i % PALETTE.length],
  characters: [],
  squads: [],
}));
const factionByName = new Map(factions.map((f) => [f.name, f]));

const squads = [];
const squadByKey = new Map();
for (const c of rawChars) {
  const f = factionByName.get(c.faction);
  f.characters.push(c);
  const key = f.id + '|' + c.squad;
  let sq = squadByKey.get(key);
  if (!sq) {
    sq = {
      id: `S${String(squads.length + 1).padStart(2, '0')}`,
      name: c.squad,
      shortName: c.squad.includes('·') ? c.squad.split('·').pop() : c.squad,
      factionId: f.id,
      characters: [],
    };
    squadByKey.set(key, sq);
    squads.push(sq);
    f.squads.push(sq);
  }
  sq.characters.push(c);
}

// ------------------------------------------------------------ 布局计算 --
// 正六边形蜂窝：每个人物占一格；小队是相邻的紧凑六边形簇；同一势力的不同小队在
// 六边形网格上紧贴排布，之后在视觉坐标上把整支小队微微推开一条窄缝，方便区分小队；
// 势力之间再隔一圈空格。
// 平顶六边形（flat-top），半径 R：宽 2R，高 √3R，列间距 1.5R，行间距 √3R，奇数列垂直错半格。
const HEX_R = 104;
const HEX_H = Math.sqrt(3) * HEX_R;
const NODE_W = 104;
const NODE_H = 132;
const HEX_NB = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]]; // 与六边形 6 条边一一对应
const K = (q, r) => q + ',' + r;

function axialToXY(q, r) {
  return { x: 1.5 * HEX_R * q, y: HEX_H * (r + q / 2) };
}

// 在 R 为单位下计算一组格子的包围盒（含六边形半宽 1、半高 √3/2）。
function cellBBox(cells) {
  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
  const s3 = Math.sqrt(3);
  for (const [q, r] of cells) {
    const x = 1.5 * q;
    const y = s3 * (r + q / 2);
    if (x < minx) minx = x;
    if (x > maxx) maxx = x;
    if (y < miny) miny = y;
    if (y > maxy) maxy = y;
  }
  const halfW = 1;
  const halfH = s3 / 2;
  return {
    w: maxx - minx + halfW * 2,
    h: maxy - miny + halfH * 2,
  };
}

// 稳定哈希与可复现随机数：种子取自势力/小队名字，重跑生成器得到同一套布局。
function seedFrom(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled(list, rng) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 六边形格的旋转与镜像：把同一形状摆成各种朝向，邻接关系不变。
const rotate60 = ([q, r]) => [q + r, -q];
const mirror = ([q, r]) => [q + r, -r];
function normalizeCells(cells) {
  let minq = Infinity, minr = Infinity;
  for (const [q, r] of cells) { if (q < minq) minq = q; if (r < minr) minr = r; }
  return cells.map(([q, r]) => [q - minq, r - minr]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
function orientationsOf(cells) {
  const out = [];
  const seen = new Set();
  let cur = cells;
  for (let i = 0; i < 6; i++) {
    for (const c of [cur, cur.map(mirror)]) {
      const n = normalizeCells(c);
      const k = n.map(([q, r]) => K(q, r)).join(';');
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(n);
    }
    cur = cur.map(rotate60);
  }
  return out;
}

// 枚举 1..maxN 格的六边形多格骨牌，按旋转/镜像归类后保留若干种紧凑形状及其全部朝向。
// 同一人数的小队不再共用唯一最紧凑形状，而是从候选池里轮换，避免所有小队一个样。
const SHAPE_POOL_MAX = 12;
function buildShapeCatalog(maxN) {
  const keyOf = (cells) => cells.map(([q, r]) => K(q, r)).join(';');
  let current = new Map([['0,0', [[0, 0]]]]);
  const catalog = { 1: [{ score: 0, orientations: [[[0, 0]]] }] };
  for (let n = 2; n <= maxN; n++) {
    const next = new Map();
    for (const cells of current.values()) {
      const set = new Set(cells.map(([q, r]) => K(q, r)));
      for (const [q, r] of cells) {
        for (const [dq, dr] of HEX_NB) {
          const nq = q + dq, nr = r + dr;
          if (set.has(K(nq, nr))) continue;
          const cand = [...cells, [nq, nr]];
          const k = keyOf(normalizeCells(cand));
          if (!next.has(k)) next.set(k, normalizeCells(cand));
        }
      }
    }
    current = next;
    const free = new Map();
    for (const cells of current.values()) {
      const orients = orientationsOf(cells);
      const canon = orients.map(keyOf).sort()[0];
      if (free.has(canon)) continue;
      const set = new Set(cells.map(([q, r]) => K(q, r)));
      let perim = 0;
      for (const [q, r] of cells) for (const [dq, dr] of HEX_NB) if (!set.has(K(q + dq, r + dr))) perim++;
      const bb = cellBBox(cells);
      const aspect = Math.max(bb.w / bb.h, bb.h / bb.w);
      const score = bb.w * bb.h + perim * 1.8 + (aspect - 1) * 40;
      free.set(canon, { score, orientations: orients });
    }
    const sorted = [...free.values()].sort((a, b) => a.score - b.score);
    const cutoff = sorted[0].score * 1.3;
    catalog[n] = sorted.slice(0, SHAPE_POOL_MAX).filter((s, i) => i === 0 || s.score <= cutoff);
  }
  return catalog;
}

const SHAPE_CATALOG = buildShapeCatalog(Math.max(1, ...squads.map((s) => s.characters.length)));

// 给每支小队分配形状与朝向：同人数的小队按稳定哈希排开轮换形状池，
// 再各自挑一种朝向，让每个小队都像单独摆出来的。
function assignSquadShapes() {
  const bySize = new Map();
  for (const sq of squads) {
    if (!bySize.has(sq.characters.length)) bySize.set(sq.characters.length, []);
    bySize.get(sq.characters.length).push(sq);
  }
  for (const [n, list] of bySize) {
    const pool = SHAPE_CATALOG[n];
    if (!pool || !pool.length) throw new Error('no hex shape for squad size ' + n);
    const ordered = list.slice().sort((a, b) =>
      seedFrom(a.factionId + '|' + a.name) - seedFrom(b.factionId + '|' + b.name));
    ordered.forEach((sq, i) => {
      const entry = pool[i % pool.length];
      const orients = entry.orientations;
      const pick = (seedFrom(sq.id + '|' + sq.name) + Math.floor(i / pool.length)) % orients.length;
      sq._shape = orients[pick];
    });
  }
}
assignSquadShapes();

// 候选与已占格子的接触方向须集中在同一侧（最多跨两个相邻方向），
// 不让小队被塞进两面或多面夹击的凹槽里——那种摆法后续留缝时互相顶住推不开。
function contactSpanOk(cells, occupied) {
  const dirs = new Set();
  for (const [q, r] of cells) {
    for (let d = 0; d < 6; d++) {
      if (occupied.has(K(q + HEX_NB[d][0], r + HEX_NB[d][1]))) dirs.add(d);
    }
  }
  if (dirs.size <= 1) return true;
  const sorted = [...dirs].sort((a, b) => a - b);
  let maxGap = 0;
  for (let i = 0; i < sorted.length; i++) {
    const next = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + 6;
    maxGap = Math.max(maxGap, next - sorted[i]);
  }
  return 6 - maxGap <= 2;
}

// 把势力里的小队簇拼成一块紧凑的六边形领地（小队紧贴、共享六边形边）。
// 人数相同的小队顺序打散，每个小队在贴边候选里按权重挑一个靠前位置而非总是最优，
// 目标长宽比也按势力微调，让各势力的领地轮廓不重样。
function packSquadsIntoFaction(f) {
  const rng = seededRng(seedFrom('pack|' + f.id + '|' + f.name));
  const baseAspect = 0.9 + rng() * 0.45;
  const occupied = new Set();
  let allCells = [];
  const bySize = new Map();
  for (const sq of f.squads) {
    if (!bySize.has(sq.characters.length)) bySize.set(sq.characters.length, []);
    bySize.get(sq.characters.length).push(sq);
  }
  const order = [];
  for (const n of [...bySize.keys()].sort((a, b) => b - a)) order.push(...shuffled(bySize.get(n), rng));
  for (const sq of order) {
    const shape = sq._shape;
    if (!occupied.size) {
      sq._cells = shape.map(([q, r]) => [q, r]);
    } else {
      const boundary = new Set();
      for (const k of occupied) {
        const [q, r] = k.split(',').map(Number);
        for (const [dq, dr] of HEX_NB) {
          const bk = K(q + dq, r + dr);
          if (!occupied.has(bk)) boundary.add(bk);
        }
      }
      const targetAspect = baseAspect + (rng() - 0.5) * 0.2;
      const candidates = [];
      const seen = new Set();
      for (const bk of boundary) {
        const [aq, ar] = bk.split(',').map(Number);
        for (const [s0q, s0r] of shape) {
          const offq = aq - s0q, offr = ar - s0r;
          const cells = shape.map(([q, r]) => [q + offq, r + offr]);
          if (cells.some(([q, r]) => occupied.has(K(q, r)))) continue;
          const pk = cells.map(([q, r]) => K(q, r)).sort().join(';');
          if (seen.has(pk)) continue;
          seen.add(pk);
          let adj = 0;
          for (const [q, r] of cells) for (const [dq, dr] of HEX_NB) if (occupied.has(K(q + dq, r + dr))) adj++;
          if (!adj || !contactSpanOk(cells, occupied)) continue;
          const comb = [...allCells, ...cells];
          const bb = cellBBox(comb);
          const aspect = bb.w / bb.h;
          const score = -adj * 10000 + bb.w * bb.h * 30 + Math.abs(Math.log(aspect / targetAspect)) * 3000;
          candidates.push({ score, cells });
        }
      }
      if (!candidates.length) throw new Error('pack squad failed: ' + f.name + ' / ' + sq.name);
      candidates.sort((a, b) => a.score - b.score);
      const best = candidates[0].score;
      const near = candidates.slice(0, 6).filter((c) => c.score <= best + 260);
      sq._cells = near[Math.floor(Math.pow(rng(), 1.8) * near.length)].cells;
    }
    for (const [q, r] of sq._cells) {
      occupied.add(K(q, r));
      allCells.push([q, r]);
    }
  }
  let minq = Infinity, minr = Infinity;
  for (const [q, r] of allCells) { if (q < minq) minq = q; if (r < minr) minr = r; }
  for (const sq of f.squads) sq._cells = sq._cells.map(([q, r]) => [q - minq, r - minr]);
  f._cells = allCells.map(([q, r]) => [q - minq, r - minr]);
  // 队内成员在格子里随机落位，避免每位人物在簇里的相对位置也千篇一律。
  for (const sq of f.squads) {
    const memberRng = seededRng(seedFrom('members|' + sq.id + '|' + sq.name));
    const cells = shuffled(sq._cells, memberRng);
    sq.characters.forEach((c, i) => {
      c.q = cells[i][0];
      c.r = cells[i][1];
    });
  }
}

for (const f of factions) packSquadsIntoFaction(f);

// 势力按大势力家族顺序依次摆放，相关分支紧挨着；势力之间保留一圈空格作为分隔。
const PLACE_ORDER = [
  '灵压安全署 / 学院派', '灵压安全署 / 遮蔽部直属', '灵压安全署 / 神秘学外围',
  '灵脉公司 / 文化宣传节点', '灵脉公司 / 黑井技术与实验体', '灵脉公司 / 黑井叛逃与收容',
  '母系灵脉贵族', '母系灵脉贵族 / 王室核心',
  '城市底层 / 地下互助网络', '城市工会',
  '林地精灵', '检疫区', '检疫区 / 地下互助网络', '男性权利组织 / 地下拆锚派',
];
const order = [];
for (const name of PLACE_ORDER) {
  const f = factions.find((x) => x.name === name);
  if (f && !order.includes(f)) order.push(f);
}
for (const f of factions) if (!order.includes(f)) order.push(f);

const occupied = new Set();
const blocked = new Set();
let placedCells = [];
let qMin = Infinity, qMax = -Infinity, rMin = Infinity, rMax = -Infinity;
const RANGE_PAD = 10;

function markOccupied(cells) {
  for (const [q, r] of cells) {
    occupied.add(K(q, r));
    blocked.add(K(q, r));
    for (const [dq, dr] of HEX_NB) blocked.add(K(q + dq, r + dr));
  }
}

for (const f of order) {
  if (!placedCells.length) {
    f._off = [2, 2];
    f._cells = f._cells.map(([q, r]) => [q + 2, r + 2]);
    qMin = 2; qMax = 2; rMin = 2; rMax = 2;
    for (const [q, r] of f._cells) {
      qMin = Math.min(qMin, q); qMax = Math.max(qMax, q);
      rMin = Math.min(rMin, r); rMax = Math.max(rMax, r);
    }
    placedCells = placedCells.concat(f._cells);
    markOccupied(f._cells);
    continue;
  }
  let best = null;
  const maxAbs = 40;
  const q0 = Math.max(-maxAbs, qMin - RANGE_PAD);
  const q1 = Math.min(maxAbs, qMax + RANGE_PAD);
  const r0 = Math.max(-maxAbs, rMin - RANGE_PAD);
  const r1 = Math.min(maxAbs, rMax + RANGE_PAD);
  for (let offq = q0; offq <= q1; offq++) {
    for (let offr = r0; offr <= r1; offr++) {
      const cells = f._cells.map(([q, r]) => [q + offq, r + offr]);
      let clash = false;
      for (const [q, r] of cells) if (blocked.has(K(q, r))) { clash = true; break; }
      if (clash) continue;
      const comb = placedCells.concat(cells);
      const bb = cellBBox(comb);
      const aspect = bb.w / bb.h;
      // 紧贴既有领地、整体接近 1.55 的长宽比、包围面积尽量小。
      const score = bb.w * bb.h + Math.abs(Math.log(aspect / 1.55)) * 2600 * (bb.w * bb.h) / 60;
      if (!best || score < best.score) best = { score, cells, offq, offr };
    }
  }
  if (!best) throw new Error('place faction failed: ' + f.name);
  f._off = [best.offq, best.offr];
  f._cells = best.cells;
  placedCells = placedCells.concat(f._cells);
  markOccupied(f._cells);
  for (const [q, r] of f._cells) {
    qMin = Math.min(qMin, q); qMax = Math.max(qMax, q);
    rMin = Math.min(rMin, r); rMax = Math.max(rMax, r);
  }
}

for (const f of factions) {
  const [oq, orr] = f._off;
  f.characters.forEach((c) => { c.q += oq; c.r += orr; });
  f.squads.forEach((sq) => { sq._cells = sq._cells.map(([q, r]) => [q + oq, r + orr]); });
}

// 统一转换到世界坐标并加边距（顶部多留一点给势力标题）。
const M = 170;
let rawMinX = Infinity, rawMaxX = -Infinity, rawMinY = Infinity, rawMaxY = -Infinity;
for (const f of factions) {
  for (const [q, r] of f._cells) {
    const p = axialToXY(q, r);
    rawMinX = Math.min(rawMinX, p.x - HEX_R); rawMaxX = Math.max(rawMaxX, p.x + HEX_R);
    rawMinY = Math.min(rawMinY, p.y - HEX_H / 2); rawMaxY = Math.max(rawMaxY, p.y + HEX_H / 2);
  }
}
const shiftX = M - rawMinX;
const shiftY = M + 60 - rawMinY;
const worldW = (rawMaxX - rawMinX) + M * 2;
const worldH = (rawMaxY - rawMinY) + M * 2 + 60;

for (const f of factions) {
  f.characters.forEach((c) => {
    const p = axialToXY(c.q, c.r);
    c.x = Math.round((p.x + shiftX) * 10) / 10;
    c.y = Math.round((p.y + shiftY) * 10) / 10;
  });
}

// 同一势力的不同小队在视觉上留一条窄缝：小队内部格子仍严格对齐六边形网格（整支小队刚性平移），
// 只把相邻小队沿格子连线方向推开 SQUAD_GAP 像素，让小队划分更清楚；q/r 邻接与势力轮廓保持原样。
const SQUAD_GAP = 8;
function spreadSquadsApart() {
  const TOUCH = HEX_H; // 相邻格子中心距 √3R（六边形贴边时的中心距）
  const TARGET = TOUCH + SQUAD_GAP;
  for (const f of factions) {
    if (f.squads.length < 2) continue;
    const list = f.squads;
    const offs = list.map(() => ({ dx: 0, dy: 0 }));
    for (let iter = 0; iter < 200; iter++) {
      let maxNeed = 0;
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const A = list[i].characters, B = list[j].characters;
          for (const a of A) {
            for (const b of B) {
              const dx = (b.x + offs[j].dx) - (a.x + offs[i].dx);
              const dy = (b.y + offs[j].dy) - (a.y + offs[i].dy);
              const dist = Math.hypot(dx, dy);
              const deficit = TARGET - dist;
              if (deficit <= 0.01) continue;
              const ux = dx / (dist || 1), uy = dy / (dist || 1);
              const half = deficit / 2;
              offs[i].dx -= ux * half; offs[i].dy -= uy * half;
              offs[j].dx += ux * half; offs[j].dy += uy * half;
              if (deficit > maxNeed) maxNeed = deficit;
            }
          }
        }
      }
      if (maxNeed < 0.05) break;
    }
    list.forEach((sq, i) => {
      for (const c of sq.characters) {
        c.x = Math.round((c.x + offs[i].dx) * 10) / 10;
        c.y = Math.round((c.y + offs[i].dy) * 10) / 10;
      }
    });
  }
}
spreadSquadsApart();

// 每个势力的包围盒（六边形格子的外接矩形）。
for (const f of factions) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of f.characters) {
    minX = Math.min(minX, c.x - HEX_R); maxX = Math.max(maxX, c.x + HEX_R);
    minY = Math.min(minY, c.y - HEX_H / 2); maxY = Math.max(maxY, c.y + HEX_H / 2);
  }
  f.x = minX; f.y = minY;
  f.w = maxX - minX; f.h = maxY - minY;
  f.cx = (minX + maxX) / 2; f.cy = (minY + maxY) / 2;
}

// 每个小队的包围盒。
for (const sq of squads) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of sq.characters) {
    minX = Math.min(minX, c.x - HEX_R); maxX = Math.max(maxX, c.x + HEX_R);
    minY = Math.min(minY, c.y - HEX_H / 2); maxY = Math.max(maxY, c.y + HEX_H / 2);
  }
  sq.ax = (minX + maxX) / 2; sq.ay = (minY + maxY) / 2;
  sq.w = maxX - minX; sq.h = maxY - minY;
  sq._bbox = { minX, minY, maxX, maxY };
}

// ---------------------------------------------------------- 头像与输出 --
const files = fs.readdirSync(SRC);
const imgByLower = new Map();
for (const fn of files) {
  if (!/\.(jpg|jpeg|png|webp)$/i.test(fn)) continue;
  imgByLower.set(fn.replace(/\.[^.]+$/, '').toLowerCase(), fn);
}
fs.mkdirSync(path.join(OUT, 'avatars'), { recursive: true });
for (const fn of fs.readdirSync(path.join(OUT, 'avatars'))) fs.unlinkSync(path.join(OUT, 'avatars', fn));

const characters = [];
const missingAvatar = [];
const outChars = [];
for (const c of rawChars) {
  const key = c.name.toLowerCase();
  const want = AVATAR_ALIAS[key] || key;
  const img = AVATAR_BY_ID[c.id] || imgByLower.get(want);
  let avatar = null;
  if (img && fs.existsSync(path.join(SRC, img))) {
    const ext = path.extname(img).toLowerCase();
    avatar = `avatars/${c.id}${ext}`;
    fs.copyFileSync(path.join(SRC, img), path.join(OUT, avatar));
  } else {
    missingAvatar.push(c.name);
  }
  const sq = squads.find((s) => s.characters.includes(c));
  const f = factionByName.get(c.faction);
  outChars.push({
    id: c.id,
    name: c.name,
    cnName: c.cnName,
    title: c.title || '',
    factionId: f.id,
    squadId: sq.id,
    avatar,
    q: c.q,
    r: c.r,
    x: c.x,
    y: c.y,
    relations: c.relations.map((r) => {
      const t = findRawByName(r.target);
      return {
        targetId: t?.character_id || null,
        target: t ? (rename.byId[t.character_id]?.name || t.name) : r.target,
        label: r.relation,
      };
    }),
  });
  characters.push(c);
}

// 无向边合并双向关系：labels 以人物 id 为键保存“以该人物为中心”的关系名。
const edgeMap = new Map();
for (const c of rawChars) {
  for (const r of c.relations) {
    const t = findRawByName(r.target);
    if (!t) continue;
    const tid = t.character_id;
    const key = [c.id, tid].sort().join('|');
    let e = edgeMap.get(key);
    if (!e) { e = { source: [c.id, tid].sort()[0], target: [c.id, tid].sort()[1], labels: {} }; edgeMap.set(key, e); }
    e.labels[c.id] = r.relation;
  }
}

const out = {
  version: 1,
  layout: {
    width: Math.round(worldW),
    height: Math.round(worldH),
    nodeW: NODE_W,
    nodeH: NODE_H,
    hexR: HEX_R,
    hexH: Math.round(HEX_H * 100) / 100,
  },
  factions: factions.map((f) => ({
    id: f.id,
    name: f.name,
    color: f.color,
    cx: Math.round(f.cx * 10) / 10,
    cy: Math.round(f.cy * 10) / 10,
    w: Math.round(f.w * 10) / 10,
    h: Math.round(f.h * 10) / 10,
    characterCount: f.characters.length,
    squadCount: f.squads.length,
  })),
  squads: squads.map((s) => ({
    id: s.id,
    name: s.name,
    shortName: s.shortName,
    factionId: s.factionId,
    cx: Math.round(s.ax * 10) / 10,
    cy: Math.round(s.ay * 10) / 10,
    w: Math.round(s.w * 10) / 10,
    h: Math.round(s.h * 10) / 10,
    characterCount: s.characters.length,
  })),
  characters: outChars,
  edges: [...edgeMap.values()],
  stats: {
    characters: outChars.length,
    factions: factions.length,
    squads: squads.length,
    edges: edgeMap.size,
    withAvatar: outChars.filter((c) => c.avatar).length,
    missingAvatar,
  },
};
fs.writeFileSync(path.join(OUT, 'characters.json'), JSON.stringify(out, null, 2), 'utf8');

console.log('world', Math.round(worldW), 'x', Math.round(worldH));
console.log('characters', out.stats.characters, 'factions', out.stats.factions, 'squads', out.stats.squads, 'edges', out.stats.edges);
console.log('withAvatar', out.stats.withAvatar, 'missing', missingAvatar.length, missingAvatar.join(', '));
for (const f of out.factions) console.log(f.id, f.name, 'at', Math.round(f.cx), Math.round(f.cy), f.w + 'x' + f.h, 'squads', f.squadCount, 'chars', f.characterCount);
