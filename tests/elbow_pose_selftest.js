'use strict';
// Read-only numerical arm audit. Node 18+, no browser or external dependencies.
// node tests/elbow_pose_selftest.js <model.glb> <pose.bin> [...] [--detail] [--check] [--sweep]
// --original skips all elbow helpers. --lbs measures the non-DQS fallback.
// --check applies tolerances for the younghwa regression fixture (metres internally).
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const THREE = require('../web/libs/three.min.js');
const { Vector3: V, Quaternion: Q, Matrix4: M } = THREE;
const js = name => fs.readFileSync(path.join(__dirname, '../web/js', name), 'utf8');
const viewer = js('viewer.js');
const section = (from, to) => {
  const i = viewer.indexOf(from), j = viewer.indexOf(to, i);
  assert.ok(i >= 0 && j > i, from);
  return viewer.slice(i, j);
};
function readPose(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('ascii', 0, 8), 'MBPOSE01');
  let offset = 12;
  const floats = n => Array.from({ length: n }, () => { offset += 4; return b.readFloatLE(offset - 4); });
  const pose = { restHip: floats(3), bones: {} };
  for (let i = 0; i < b.readInt32LE(8); i++) {
    const len = b.readInt32LE(offset); offset += 4;
    const name = b.toString('utf8', offset, offset + len); offset += len;
    const bone = pose.bones[name] = { rot: floats(4) };
    if (b[offset++]) bone.pos = floats(3);
  }
  assert.equal(offset, b.length);
  return pose;
}
function readRig(file, original = false) {
  const data = fs.readFileSync(file);
  assert.equal(data.toString('ascii', 0, 4), 'glTF');
  const end = 20 + data.readUInt32LE(12), json = JSON.parse(data.subarray(20, end));
  function attr(index) {
    const a = json.accessors[index], bv = json.bufferViews[a.bufferView];
    const C = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType];
    const size = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[a.type];
    assert.ok(!bv.byteStride || bv.byteStride === C.BYTES_PER_ELEMENT * size);
    const offset = data.byteOffset + end + 8 + (bv.byteOffset || 0) + (a.byteOffset || 0);
    return new THREE.BufferAttribute(new C(data.buffer, offset, size * a.count), size, !!a.normalized);
  }
  const model = new THREE.Group(), skin = json.skins[0];
  const bones = skin.joints.map(i => {
    const n = json.nodes[i], b = new THREE.Bone();
    b.name = n.name;
    if (n.translation) b.position.fromArray(n.translation);
    if (n.rotation) b.quaternion.fromArray(n.rotation);
    if (n.scale) b.scale.fromArray(n.scale);
    model.add(b);
    return b;
  });
  const ibm = attr(skin.inverseBindMatrices).array;
  const skel = new THREE.Skeleton(bones, bones.map((_, i) => new M().fromArray(ibm, i * 16)));
  const meshes = [];
  for (const p of json.meshes[0].primitives) {
    const name = json.materials[p.material].name;
    if (!/Shoulders|Forearms/i.test(name)) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', attr(p.attributes.POSITION));
    g.setAttribute('skinIndex', attr(p.attributes.JOINTS_0));
    g.setAttribute('skinWeight', attr(p.attributes.WEIGHTS_0));
    g.setIndex(attr(p.indices));
    const mesh = new THREE.SkinnedMesh(g, new THREE.MeshStandardMaterial({ name }));
    model.add(mesh); meshes.push(mesh); mesh.bind(skel, new M());
  }
  assert.ok(meshes.length >= 2, 'expected VaM shoulders and forearms');
  const ctx = vm.createContext({ window: { THREE }, THREE, model, animMixer: null, hairSystem: null,
    bgmFromMotionRecord: () => null, stopBgm: () => {}, isThumb: false });
  vm.runInContext(js('elbow-tools.js'), ctx);
  vm.runInContext([
    section('var MOTION_CENTER =', '  function motionBoneRecorded('),
    section('function motionBoneRecorded(', '\n  }') + '\n  }',
    section('function detectRigState(', 'function findExtMotion('),
    section('function buildExternalMotionClip(', 'function onExtMotionChange('),
    section('function applyPoseSnapshot(', 'function restoreRestPose('),
    section('function setupSkinPipeline()', 'var shaderWarmupPending')
  ].join('\n'), ctx);
  ctx.rigState = ctx.detectRigState({ parser: { json } });
  const rig = ctx.rigState.rig, tools = ctx.window.MBElbowTools;
  if (!original) ctx.setupSkinPipeline();
  function update() {
    tools.updateTwistHelpers(ctx.twistState);
    tools.update(ctx.elbowState);
    model.updateMatrixWorld(true);
  }
  update();
  return { ctx, rig, skel, meshes, update };
}
// CPU equivalent of mbDqQuat/mbDqDual and SKIN_VERTEX (flat exported skeleton).
function skinPoints(scene, lbs = false) {
  const { skel, meshes } = scene;
  const dq = skel.bones.map((bone, i) => {
    const m = new M().multiplyMatrices(bone.matrixWorld, skel.boneInverses[i]);
    const q = new Q().setFromRotationMatrix(m), t = new V().setFromMatrixPosition(m);
    const d = new Q(t.x, t.y, t.z, 0).multiply(q);
    return { q, d, m };
  });
  return meshes.map(mesh => {
    const g = mesh.geometry, { position, skinIndex: si, skinWeight: sw } = g.attributes;
    const vertices = [];
    for (let i = 0; i < position.count; i++) {
      const rest = new V().fromBufferAttribute(position, i), p = rest.clone();
      (g.morphAttributes.position || []).forEach((a, j) => p.addScaledVector(new V().fromBufferAttribute(a, i), mesh.morphTargetInfluences[j]));
      const r = new Q(0, 0, 0, 0), d = new Q(0, 0, 0, 0), out = new V();
      const ref = dq[si.getX(i)].q;
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.array[4 * i + k];
        if (!w) continue;
        assert.ok(w > 0); sum += w;
        const bone = dq[si.array[4 * i + k]];
        if (lbs) { out.addScaledVector(p.clone().applyMatrix4(bone.m), w); continue; }
        const sign = ref.dot(bone.q) < 0 ? -w : w;
        for (const axis of ['x', 'y', 'z', 'w']) {
          r[axis] += bone.q[axis] * sign;
          d[axis] += bone.d[axis] * sign;
        }
      }
      assert.ok(Math.abs(1 - sum) < 2e-5, `weight sum ${sum}`);
      if (!lbs) {
        const len = r.length(); r.normalize();
        d.multiply(r.clone().conjugate());
        out.copy(p).applyQuaternion(r).addScaledVector(new V(d.x, d.y, d.z), 1 / len);
      }
      assert.ok(Number.isFinite(out.length()));
      vertices.push({ rest, out });
    }
    return { vertices, index: g.index.array, mesh };
  });
}
const mm = v => v.toArray().map(x => +(x * 1000).toFixed(2));
const round = x => +x.toFixed(3);
// Cut the *posed* triangles through shoulder, elbow and wrist. Track the two
// sides of the inner contour by bind-space station, even if they intersect.
function creaseProfile(edges, e, a, b, u, f) {
  const T = u.clone().add(f).normalize(), B = f.clone().sub(u).normalize();
  const N = T.clone().cross(B), axis = a.clone().add(b).normalize();
  const inner = b.clone().sub(a).normalize(), line = [], projected = [];
  // In a folded arm B points from the tip into the crook. Cut across both
  // limbs perpendicular to B to catch a spherical cap or a dip at the join.
  const sections = [-20, 0, 20, 40, 60, 80].map(mm => ({ mm, lo: Infinity, hi: -Infinity }));
  let tip = Infinity;
  const seen = new Set();
  function project(vertex, x) {
    if (seen.has(vertex)) return;
    seen.add(vertex);
    const local = vertex.rest.clone().sub(e.p);
    if (local.dot(inner) > 0) projected.push({ s: local.dot(axis) * 1000, across: x.dot(T) * 1000, depth: x.dot(B) * 1000 });
  }
  for (const [p,q] of edges) {
    const x = p.out.clone().sub(e.obj.position), y = q.out.clone().sub(e.obj.position);
    project(p, x);
    project(q, y);
    const bx = 1000 * x.dot(B), by = 1000 * y.dot(B);
    tip = Math.min(tip, bx, by);
    if (bx !== by) {
      const tx = 1000 * x.dot(T), ty = 1000 * y.dot(T);
      for (const section of sections) {
        const fraction = (section.mm - bx) / (by - bx);
        if (fraction < 0 || fraction > 1) continue;
        const across = tx + fraction * (ty - tx);
        section.lo = Math.min(section.lo, across);
        section.hi = Math.max(section.hi, across);
      }
    }
    const d = x.dot(N), h = y.dot(N);
    if ((d < 0) === (h < 0)) continue;
    const t = d / (d - h);
    const r = p.rest.clone().lerp(q.rest, t).sub(e.p);
    if (r.dot(inner) <= 0) continue;
    x.lerp(y, t);
    line.push({ s: 1000 * r.dot(axis), across: 1000 * x.dot(T), depth: 1000 * x.dot(B) });
  }
  line.sort((p,q) => p.s - q.s);
  function at(s) {
    const i = line.findIndex(p => p.s >= s);
    if (i <= 0) return null;
    const lo = line[i - 1], hi = line[i], t = (s - lo.s) / (hi.s - lo.s);
    return { across: lo.across + t * (hi.across - lo.across), depth: lo.depth + t * (hi.depth - lo.depth) };
  }
  const widths = [];
  for (let s = 10; s <= 80; s += 5) {
    const p = at(-s), q = at(s);
    if (p && q) widths.push(round(q.across - p.across));
  }
  const center = at(0);
  // Compare the projected envelope (not just the mid-plane cut) with lines
  // from the crease to the unaffected shafts, past the hinge blend region.
  function protrusion(sign) {
    const end = at(sign * 95);
    // The bend plane is ill-conditioned on a nearly straight arm.
    if (!center || !end || u.dot(f) > 0.94) return null;
    const dx = end.across - center.across, dy = end.depth - center.depth;
    let peak = 0;
    for (const p of projected) {
      if (sign * p.s < 15 || sign * p.s > 85) continue;
      const d = sign * (dx * (p.depth - center.depth) - dy * (p.across - center.across));
      peak = Math.max(peak, d / Math.hypot(dx, dy));
    }
    return round(peak);
  }
  const cap = sections.map(section => round(section.hi - section.lo));
  return { innerMM: center && round(center.depth), widths, upperMM: protrusion(-1), foreMM: protrusion(1),
    cap, tipToCrook: center && round(center.depth - tip) };
}
// A line from the crook to the shaft can miss a short wave below it. Cut
// the posed forearm every 5 mm; compare the inner envelope at each station
// with the chord between its neighbours 15 mm away, in three viewing planes.
function forearmRipple(edges, e, axis, u, f) {
  const normal = u.clone().cross(f).normalize();
  const inner = normal.cross(f).normalize();
  const views = [0, -20, 20].map(angle => ({
    dir: inner.clone().applyAxisAngle(f, angle * Math.PI / 180),
    heights: Array(13).fill(-Infinity) // 50..110 mm from the elbow
  }));
  for (const [p, q] of edges) {
    if (p.rest.clone().sub(e.p).dot(axis) < 0 || q.rest.clone().sub(e.p).dot(axis) < 0) continue;
    const x = p.out.clone().sub(e.obj.position), y = q.out.clone().sub(e.obj.position);
    const a = 1000 * x.dot(f), b = 1000 * y.dot(f);
    if (a === b) continue;
    const start = Math.max(0, Math.ceil((Math.min(a, b) - 50) / 5));
    const end = Math.min(12, Math.floor((Math.max(a, b) - 50) / 5));
    for (let i = start; i <= end; i++) {
      const point = x.clone().lerp(y, (50 + 5 * i - a) / (b - a));
      for (const { dir, heights } of views) heights[i] = Math.max(heights[i], 1000 * point.dot(dir));
    }
  }
  return views.map(({ heights }) => {
    let peak = 0;
    for (let i = 3; i < heights.length - 3; i++) {
      peak = Math.max(peak, Math.abs(heights[i] - (heights[i - 3] + heights[i + 3]) / 2));
    }
    return round(peak);
  });
}
function measure(scene, surfaces, key, detail) {
  const { rig, ctx } = scene;
  const [s, e, w] = ['Shldr','ForeArm','Hand'].map(name => rig.rest[key + name]);
  const [S, E, W] = [s, e, w].map(b => b.obj.position);
  const a = e.p.clone().sub(s.p).normalize(), b = w.p.clone().sub(e.p).normalize();
  const u = E.clone().sub(S).normalize(), f = W.clone().sub(E).normalize();
  const armTransform = joint => joint.obj.matrixWorld.clone().multiply(rig.invRestM4[joint.obj.name]);
  const upper = armTransform(s), fore = armTransform(e);
  const gap = e.p.clone().applyMatrix4(upper).distanceTo(E) * 1000;
  const wristGap = w.p.clone().applyMatrix4(fore).distanceTo(W) * 1000;
  const edges = [], strain = [];
  for (const { vertices, index } of surfaces) {
    const seen = new Set();
    for (let i = 0; i < index.length; i++) {
      const j = index[i], k = index[i % 3 === 2 ? i - 2 : i + 1];
      const id = Math.min(j,k) * vertices.length + Math.max(j,k);
      if (seen.has(id)) continue;
      seen.add(id);
      const A = vertices[j], B = vertices[k];
      const delta = A.rest.clone().sub(e.p);
      if (delta.length() > 0.185) continue;
      const length = A.rest.distanceTo(B.rest);
      if (length < 1e-6) continue;
      edges.push([A,B]);
      if (delta.length() > 0.115) continue;
      const ratio = A.out.distanceTo(B.out) / length;
      strain.push(ratio);
    }
  }
  // Intersect bind-space mesh edges with planes along the two bone axes.
  // Track the same material points after skinning to avoid mixing folded limbs.
  const table = [];
  for (let h = -80; h <= 140; h += 10) {
    const t = Math.min(1, Math.max(0, (h + 40) / 80));
    const normal = a.clone().lerp(b, t).normalize();
    const center = e.p.clone().addScaledVector(h < 0 ? a : b, h / 1000);
    const ring = [];
    for (const [A,B] of edges) {
      const x = A.rest.clone().sub(center).dot(normal), y = B.rest.clone().sub(center).dot(normal);
      if ((x < 0) === (y < 0)) continue;
      ring.push(A.out.clone().lerp(B.out, x / (x - y)));
    }
    if (!ring.length) continue;
    const tangent = u.clone().lerp(f, t).normalize();
    const lateral = new V().crossVectors(u, f).normalize(), bend = new V().crossVectors(lateral, tangent).normalize();
    const mid = E.clone().addScaledVector(h < 0 ? u : f, h / 1000);
    const spans = [bend, lateral, tangent].map(dir => {
      const v = ring.map(p => p.clone().sub(mid).dot(dir) * 1000);
      return [Math.min(...v), Math.max(...v)];
    });
    const [x,y,z] = spans.map(([lo,hi]) => round((lo+hi)/2));
    table.push({ h, x, y, z, diaX: round(spans[0][1] - spans[0][0]), diaY: round(spans[1][1] - spans[1][0]), axialSpread: round(spans[2][1] - spans[2][0]) });
  }
  const ring = h => table.find(row => row.h === h);
  const up = ring(-40), joint = ring(0), down = ring(40);
  assert.ok(up && joint && down && strain.length, 'missing arm cross sections');
  // Compare transverse offsets in co-rotating frames, not raw positions on
  // opposite sides of a bent joint. Positive x points into the bend.
  const drift = Math.hypot(up.x - down.x, up.y - down.y);
  const center = Math.hypot(joint.x, joint.y, joint.z);
  const profile = creaseProfile(edges, e, a, b, u, f);
  const ripples = forearmRipple(edges, e, a.clone().add(b).normalize(), u, f);
  const report = { side: key, poseDeg: round(u.angleTo(f)*180/Math.PI),
    twistDeg: round((ctx.twistState?.sides[key]?.twist || 0)*180/Math.PI), elbowGap: round(gap), wristGap: round(wristGap),
    driftMM: round(drift), centerMM: round(center), innerMM: profile.innerMM,
    gap30: profile.widths[4], minGap: profile.widths.length ? Math.min(...profile.widths) : null,
    upperMM: profile.upperMM, foreMM: profile.foreMM,
    rippleMM: ripples[0], worstViewMM: Math.max(...ripples),
    capMM: profile.cap[1], tipToCrook: profile.tipToCrook,
    taperMM: round(Math.min(...profile.cap.slice(1).map((width, i) => width - profile.cap[i]))),
    edges: strain.length, compressed: strain.filter(r => r < 0.6).length, stretched: strain.filter(r => r > 1.6).length,
    min: round(Math.min(...strain)), max: round(Math.max(...strain)) };
  if (detail) {
    console.log(key, 'shoulder / elbow / wrist (mm)', mm(S), mm(E), mm(W));
    console.log('inner spans at +/-10..80 mm (step 5 mm):', profile.widths);
    console.log('outer spans at -20..80 mm (step 20 mm):', profile.cap);
    console.log('forearm ripple at 0 / -20 / +20 degrees (mm):', ripples);
    console.table(table);
  }
  return report;
}
// On the reference model a deep fold should taper into the elbow, not
// plateau at the tip and neck down again as the shafts separate. Check both
// dimensions: narrowing the crease alone cannot correct a round outer cap.
function checkFold(r, label) {
  if (r.poseDeg >= 75 && r.poseDeg <= 120) {
    assert.ok(r.worstViewMM < 1.2, `${label}: local forearm ripple ${r.worstViewMM} mm`);
  }
  if (r.poseDeg < 110) return;
  const deep = Math.min(1, Math.max(0, (r.poseDeg - 115) / 45));
  const inner = 50 - 10 * deep;
  assert.ok(Math.abs(r.innerMM - inner) < 5, `${label}: hollow or inflated crook`);
  assert.ok(r.minGap > 0 && r.gap30 < 16, `${label}: crossing or excessive opening`);
  if (r.poseDeg >= 145) {
    assert.ok(r.tipToCrook > 74 && r.tipToCrook < 87, `${label}: excessive tip-to-crease depth`);
    assert.ok(r.capMM > 65 && r.capMM < 94 && r.taperMM > 2, `${label}: flattened or bulbous elbow`);
  }
}
const flags = process.argv.slice(2);
const [model, ...files] = flags.filter(arg => !arg.startsWith('--'));
assert.ok(files.length, 'Pass a GLB and at least one pose.bin');
const scene = readRig(model, flags.includes('--original'));
// A change of weights or the addition of helpers must not change the bind pose.
let restError = 0;
for (const { vertices } of skinPoints(scene, flags.includes('--lbs'))) {
  for (const v of vertices) restError = Math.max(restError, v.out.distanceTo(v.rest) * 1000);
}
console.log('max bind pose drift (mm):', restError.toFixed(6));
assert.ok(restError < 0.01, 'bind pose drift');
const reports = [];
for (const file of files) {
  const pose = path.basename(path.dirname(file));
  scene.ctx.applyPoseSnapshot(readPose(file), {});
  scene.update();
  const surfaces = skinPoints(scene, flags.includes('--lbs'));
  for (const key of ['l','r']) {
    const r = measure(scene, surfaces, key, flags.includes('--detail'));
    reports.push({ pose, ...r });
    assert.ok(r.elbowGap < 0.01 && r.wristGap < 0.01, `${pose} ${key}: broken FK`);
    if (scene.ctx.twistState) {
      const helper = scene.ctx.twistState.sides[key];
      assert.ok(helper.helper.position.distanceTo(helper.foreBone.position) < 1e-6);
      // The helper must have the same longitudinal axis as the forearm.
      const local = helper.info.f.clone().applyQuaternion(scene.rig.rest[helper.sd.fo].q.clone().invert());
      const fore = local.clone().applyQuaternion(helper.foreBone.quaternion);
      assert.ok(local.applyQuaternion(helper.helper.quaternion).distanceTo(fore) < 1e-5);
    }
  }
}
console.table(reports);
if (flags.includes('--check')) {
  for (const r of reports) {
    const label = `${r.pose} ${r.side}`;
    assert.ok(r.centerMM < 6 && r.driftMM < 9, `${label}: shifted elbow`);
    assert.ok(r.min > 0.2 && r.max < 2, `${label}: excessive edge strain`);
    if (r.poseDeg <= 60) assert.equal(r.compressed + r.stretched, 0, `${label}: unexpected crease`);
    if (r.poseDeg >= 75) {
      for (const mm of [r.upperMM, r.foreMM]) {
        assert.ok(Number.isFinite(mm) && mm < 2.5, `${label}: inner silhouette protrudes ${mm} mm`);
      }
    }
    checkFold(r, label);
  }
}
if (flags.includes('--sweep')) {
  // Preserve twist and bend plane from the first pose while changing flexion.
  scene.ctx.applyPoseSnapshot(readPose(files[0]), {});
  for (const key of ['l', 'r']) {
    const [s,e,w] = ['Shldr','ForeArm','Hand'].map(name => scene.rig.rest[key + name].obj);
    const u = e.position.clone().sub(s.position), f = w.position.clone().sub(e.position);
    const normal = u.clone().cross(f).normalize(), q = e.quaternion.clone(), h = w.quaternion.clone();
    const sweep = [];
    for (let angle = 55; angle <= 160; angle += 5) {
      const rotation = new Q().setFromAxisAngle(normal, angle * Math.PI / 180 - u.angleTo(f));
      e.quaternion.copy(rotation).multiply(q);
      w.position.copy(f).applyQuaternion(rotation).add(e.position);
      w.quaternion.copy(rotation).multiply(h);
      scene.update();
      const r = measure(scene, skinPoints(scene), key);
      sweep.push(r);
      assert.ok(r.minGap > 0 && r.max < 2 && r.min > 0.15, `${key} ${angle}: ${JSON.stringify(r)}`);
      if (flags.includes('--check')) checkFold(r, `${key} ${angle}: ${JSON.stringify(r)}`);
    }
    console.log(key, '55..160 degrees:', sweep.length, 'samples, minimum inner span (mm):', Math.min(...sweep.map(r => r.minGap)));
    e.quaternion.copy(q); w.position.copy(f).add(e.position); w.quaternion.copy(h);
  }
}
