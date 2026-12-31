'use strict';
// node tests/hair_physics_selftest.js [model.glb ...]  (Node 18+, no npm install)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const js = name => fs.readFileSync(path.join(__dirname, '../web/js', name), 'utf8');

if (!isMainThread) {
  // Exercise the actual classic-worker adapter, including buffer transfers.
  global.self = global;
  global.importScripts = name => vm.runInThisContext(js(name), { filename: name });
  global.postMessage = (msg, transfer) => parentPort.postMessage(msg, transfer);
  importScripts('hair-worker.js');
  parentPort.on('message', data => self.onmessage({ data }));
  return;
}

const THREE = require('../web/libs/three.min.js');
const solver = vm.runInThisContext(js('hair-solver.js') + '\nMBHairSolver;');
const { Vector3, Quaternion } = THREE;
const down = i => [0, -0.025 * i, 0];
const zero = [0, 0, 0, 0, 0];
const rigid = [100, 100, 100, 100, 100];
function guide(n, point = down, system = 0) {
  const points = Array.from({ length: n }, (_, i) => point(i));
  const segLen = [], segDir = [];
  for (let j = 1; j < n; j++) {
    const v = new Vector3(...points[j]).sub(new Vector3(...points[j - 1]));
    segLen.push(v.length());
    segDir.push(...v.normalize().toArray());
  }
  return { n, system, rest: points.flat(), segLen, segDir, reff: [] };
}
function init(chains, nCols = 0) {
  return { type: 'init', start: 0, end: chains.length, chains, headRestP: [0, 0, 0], nCols, scale: 1 };
}
function frame(dt, x = 0, yaw = 0, curves = {}) {
  return { type: dt ? 'frame' : 'reset', dt, cols: [], headRad: 1, bodyRad: 1, curves,
    cfg: { gravity: 1, swing: 1, air: 1, weight: 1, collide: 0 },
    hpx: x, hpy: 0, hpz: 0, qdx: 0, qdy: Math.sin(yaw / 2), qdz: 0, qdw: Math.cos(yaw / 2) };
}
function close(a, b, eps = 1e-9) {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < eps, `component ${i}: ${a[i]} vs ${b[i]}`);
}
function checkSnapshot(snap, chains, stretch = 0.00021) {
  let pi = 0, qi = 0;
  for (const ch of chains) {
    const p = new Vector3(), prev = new Vector3();
    for (let j = 0; j < ch.n; j++, pi += 3, qi += 4) {
      p.fromArray(snap.pts, pi);
      const q = new Quaternion().fromArray(snap.quats, qi);
      assert.ok(Number.isFinite(p.length()) && Math.abs(q.length() - 1) < 1e-8);
      if (j) assert.ok(Math.abs(p.distanceTo(prev) / ch.segLen[j - 1] - 1) < stretch);
      prev.copy(p);
    }
  }
  assert.equal(pi, snap.pts.length);
  assert.equal(qi, snap.quats.length);
}

function physics() {
  const chains = [guide(16), { ...guide(3, i => [0, -0.01 * i, 0], 1), micro: true }];
  const solve = solver.create(init(chains));
  const f = frame(1 / 30, 0.1, 1.8, { 0: rigid });
  solve(frame(0));
  const locked = solve(f);
  for (let j = 0; j < locked.pts.length / 3; j++) {
    close(locked.quats.slice(4 * j, 4 * j + 4), [0, f.qdy, 0, f.qdw]);
    close(locked.pts.slice(3 * j, 3 * j + 3), [0.1, j < 16 ? -0.025 * j : -0.01 * (j - 16), 0]);
  }
  const curl = guide(20, i => [0.04 * Math.cos(i * 0.4), -0.018 * i, 0.04 * Math.sin(i * 0.4)]);
  function sequence(fps) {
    const run = solver.create(init([curl]));
    run(frame(0));
    let snap;
    for (let i = 1; i <= fps; i++) {
      const t = Math.min(i / fps, 0.5);
      const input = frame(1 / fps, 0.18 * t, 1.7 * t);
      if (i % 2) { input.qdy *= -1; input.qdw *= -1; }
      snap = run(input);
      checkSnapshot(snap, [curl]);
    }
    return snap.pts;
  }
  const reference = sequence(120);
  for (const fps of [20, 30, 60]) close(sequence(fps), reference, 1e-6);
  close(sequence(144), reference, 0.008);
  const free = solver.create(init([chains[0]]));
  free(frame(0));
  let snap = free(frame(1 / 30, 0.035, 0, { 0: zero }));
  assert.ok(Math.abs(snap.pts.at(-3)) < 0.01, 'tip should lag');
  for (let i = 0; i < 500; i++) snap = free(frame(i % 2 ? 1 / 144 : 1 / 55, 0.035, 0, { 0: zero }));
  assert.ok(Math.abs(snap.pts.at(-3) - 0.035) < 0.002, 'tip should settle');
  checkSnapshot(snap, [chains[0]]);
  close(free(frame(0)).pts, chains[0].rest);
  console.log('OK: rigid roll, short hair, curl, timestep consistency, lag, damping, reset');
}

function contacts() {
  for (const kind of [0, 1, 2]) {
    const g = guide(16, i => [0.052, -0.025 * i, 0]);
    g.reff = Array(g.n).fill(kind === 2 ? 1 : 0.05);
    const run = solver.create(init([g], 1));
    let snap;
    for (let i = 0; i <= 60; i++) {
      const f = frame(i ? 1 / 60 : 0);
      const x = 0.025 * Math.min(i / 30, 1);
      f.cols = [kind, 0, 0.05, 0.05, 0.08, 0.04, x, -0.2, 0, x, -0.15, 0, 0, 0, 0, 1, 0, 0, 0, 1];
      snap = run(f);
      checkSnapshot(snap, [g], 0.04);
      for (let j = 1; j < g.n; j++) {
        const px = snap.pts[3 * j] - x, py = snap.pts[3 * j + 1], pz = snap.pts[3 * j + 2];
        const y = kind === 1 ? Math.min(-0.15, Math.max(-0.2, py)) : -0.2;
        assert.ok(Math.hypot(px / 0.05, (py - y) / (kind === 2 ? 0.08 : 0.05), pz / (kind === 2 ? 0.04 : 0.05)) >= 1 - 1e-8);
      }
    }
    assert.ok(snap.pts[24] > 0.07);
  }
  console.log('OK: moving sphere, capsule and ellipsoid');
}

function separation() {
  // Two guides fan out at rest, then gravity pulls their tips together.
  function gap(paired) {
    const chains = [-1, 1].map(sign => guide(12, j => [sign * (0.001 + j * 0.002), -0.025 * j, 0]));
    if (paired) chains.forEach(ch => { ch.bundle = 0; });
    const run = solver.create(init(chains));
    const reset = run(frame(0));
    close(reset.pts, chains.flatMap(ch => ch.rest));
    let snap;
    for (let i = 0; i < 360; i++) snap = run(frame(1 / 120, 0, 0, { 0: zero }));
    checkSnapshot(snap, chains);
    return snap.pts.at(-3) - snap.pts[33];
  }
  const single = gap(false), paired = gap(true);
  assert.ok(paired > single + 0.003 && paired < 0.013, `tip separation: ${single} -> ${paired}`);
  console.log(`OK: neighboring guides, tip separation ${(single * 1000).toFixed(2)} -> ${(paired * 1000).toFixed(2)} mm`);
}

class BrowserWorker {
  constructor(url) {
    assert.equal(url, '/js/hair-worker.js');
    this.thread = new Worker(__filename);
    this.thread.on('message', data => this.onmessage?.({ data }));
    this.thread.on('error', e => this.onerror?.(e));
  }
  postMessage(msg, transfer) { this.thread.postMessage(msg, transfer); }
  terminate() { this.thread.terminate(); }
}
function loadNodes(file) {
  if (!file) {
    const chains = Array.from({ length: 16 }, (_, chain) => ({ system: 0, chain,
      joints: Array.from({ length: 16 }, (_, i) => [0.13 + 0.012 * chain, -0.025 * i, 0.02 * Math.sin(0.4 * i)]) }));
    return [{ name: 'head', extras: { mbHair: { chains } } }, ...chains.flatMap(ch => ch.joints.map((translation, i) =>
      ({ name: 'hair00_c' + String(ch.chain).padStart(3, '0') + '_b' + i, translation })))];
  }
  const fd = fs.openSync(file, 'r');
  try {
    const h = Buffer.alloc(20);
    fs.readSync(fd, h);
    assert.equal(h.toString('ascii', 0, 4), 'glTF');
    const chunk = Buffer.alloc(h.readUInt32LE(12));
    fs.readSync(fd, chunk);
    return JSON.parse(chunk).nodes;
  } finally { fs.closeSync(fd); }
}
// Execute the viewer's real hair integration without the renderer, DOM or user data.
function viewer(nodes, workers, thumb = false) {
  const model = new THREE.Group();
  for (const n of nodes) {
    const b = new THREE.Bone();
    b.name = n.name || '';
    if (n.translation) b.position.fromArray(n.translation);
    if (n.rotation) b.quaternion.fromArray(n.rotation);
    model.add(b);
  }
  const ctx = vm.createContext({ THREE, model, window: {}, $: () => null, performance, MBHairSolver: solver,
    Worker: BrowserWorker, hairWorkerAllowed: !!workers, hairWorkerSetting: workers, isThumb: thumb,
    params: new URLSearchParams('debug=hair') });
  const src = js('viewer.js');
  vm.runInContext(src.slice(src.indexOf('  var hairSystem = null;'), src.indexOf('  (function bindHairCfgUi()')), ctx);
  ctx.setupHairSystem({ parser: { json: { nodes } } });
  return ctx;
}
async function waitBatch(ctx) {
  const s = ctx.hairWorkerState, start = performance.now();
  while (!s.ready || s.inFlight) {
    assert.ok(!s.failed && performance.now() - start < 10000, s.error || 'worker timeout');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}
async function integration(file) {
  const nodes = loadNodes(file), local = viewer(nodes, 0), parallel = viewer(nodes, 3);
  const a = local.hairSystem, b = parallel.hairSystem;
  try {
    await waitBatch(parallel);
    assert.ok(parallel.hairWorkerState.workers.length > 1);
    for (const [start] of parallel.hairWorkerState.slices) {
      if (start) assert.notEqual(b.chains[start].bundle, b.chains[start - 1].bundle);
    }
    const axis = new Vector3(0, 1, 0), rot = new Quaternion();
    for (let i = 0; i < 36; i++) {
      for (const ctx of [local, parallel]) {
        const hs = ctx.hairSystem;
        hs.head.position.x = hs.headRestP.x + Math.sin(i / 8) * 0.028;
        hs.head.quaternion.copy(rot.setFromAxisAngle(axis, 0.45 * Math.sin(i / 9))).multiply(hs.headRestQ);
        if (i === 16) ctx.hairCfg.curves[0] = [100, 100, 20, 10, 2];
        ctx.updateHairPhysics(i % 3 ? 1 / 60 : 1 / 95);
      }
      await waitBatch(parallel);
    }
    let count = 0;
    for (let i = 0; i < a.chains.length; i++) {
      const ca = a.chains[i], cb = b.chains[i];
      for (let j = 0; j < ca.cur.length; j++) {
        assert.ok(ca.cur[j].distanceTo(cb.cur[j]) < 1e-10);
        // Some GLBs contain guides rooted far from the scalp. Inextensibility
        // bounds distance from the guide's own anchor, not from the head bone.
        assert.ok(ca.cur[j].distanceTo(ca.cur[0]) < ca.totalLen * 1.01 + 0.005,
          `chain ${i}:${j} reach ${ca.cur[j].distanceTo(ca.cur[0])}, length ${ca.totalLen}`);
        if (!ca.bones[j]) continue;
        close(ca.bones[j].quaternion.toArray(), cb.bones[j].quaternion.toArray());
        assert.ok(Math.abs(ca.bones[j].quaternion.length() - 1) < 1e-8);
        count++;
      }
    }
    assert.ok(count > 0);
    parallel.updateHairPhysics(1 / 60);
    parallel.hairPhysicsOn = false;
    parallel.resetHairToHead();
    await waitBatch(parallel);
    const ch = b.chains[0];
    close(ch.cur.at(-1).toArray(), ch.rest.at(-1).clone().sub(b.headRestP).applyQuaternion(b.qd).add(b.head.position).toArray());
    close(ch.bones[0].quaternion.toArray(), b.qd.toArray());
    const thumb = viewer(nodes, 3, true);
    assert.equal(thumb.hairWorkerState, null);
    assert.ok(thumb.hairSystem.chains.length === a.chains.length);
    console.log(`OK: ${file || 'synthetic'}: ${count} bones identical, ${parallel.hairWorkerState.framesApplied} worker snapshots, physics off, thumbnail setup`);
  } finally { local.clearHairSystem(); parallel.clearHairSystem(); }
}
(async () => {
  physics();
  contacts();
  separation();
  await integration();
  for (const file of process.argv.slice(2)) await integration(file);
})().catch(e => { console.error(e); process.exitCode = 1; });
