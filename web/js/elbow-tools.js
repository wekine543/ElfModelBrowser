/* Elbow helpers for ModelBrowser viewer (three.js r147).
 *
 * 1. refineWeights: isolate the elbow hinge from collar motion, then blend
 *    upper/lower arm influences across the bind-pose angle bisector. No
 *    changes to wrist, fingers or other non-arm influences.
 * 2. setupCorrectives: adds elbow corrective morph targets.
 *    - If the asset already ships morph targets named like "elbow_bend_r" /
 *      "elbow_bend_l" (any name with "elbow" and a side token), they are driven
 *      by the elbow bend angle.
 *    - Otherwise a procedural corrective is synthesised per side in rest
 *      space: olecranon, soft tissue in the crook, and a second target for
 *      contact between the upper and lower arm at high flexion.
 */
(function () {
  'use strict';
  var THREE = window.THREE;
  if (!THREE) return;

  var SIDES = [
    { key: 'r', sh: 'rShldr', co: 'rCollar', fo: 'rForeArm', ha: 'rHand' },
    { key: 'l', sh: 'lShldr', co: 'lCollar', fo: 'lForeArm', ha: 'lHand' }
  ];
  // The inner crease has a short path; the outer skin wraps a much longer arc.
  var INNER_BAND = 0.060, OUTER_BAND = 0.090; // half widths at reference scale
  var REF_FOREARM = 0.222;                     // reference forearm length (sarah)
  var BASE_AMP = { outer: 0.005, inner: 0.014, bulge: 0.003 };
  var BEND_POSE = 115, CONTACT_POSE = 160;

  function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }
  function smooth01(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
  // Nearly uniform rotation per unit length, with C1 joins at both ends.
  function hingeWeight(x) {
    var t = Math.min(1, Math.abs(x));
    var y = t < 0.75 ? t : 0.875 - 2 * (1 - t) * (1 - t);
    return 0.5 + (x < 0 ? -y : y) / 1.75;
  }
  function gauss(x, mu, sig) { var d = (x - mu) / sig; return Math.exp(-0.5 * d * d); }
  function isHairMat(m) { return /^hair/i.test((m && m.name) || ''); }

  function sideBones(rig, side) {
    var rest = rig && rig.rest;
    if (!rest) return null;
    if (!rest[side.sh] || !rest[side.fo] || !rest[side.ha]) return null;
    var S = rest[side.sh].p, E = rest[side.fo].p, W = rest[side.ha].p;
    var f = new THREE.Vector3().subVectors(W, E);
    var armLen = f.length();
    if (!(armLen > 1e-4)) return null;
    f.multiplyScalar(1 / armLen);
    var upper = new THREE.Vector3().subVectors(E, S);
    var upperLen = upper.length();
    if (!(upperLen > 1e-4)) return null;
    upper.multiplyScalar(1 / upperLen);
    var axis = upper.clone().add(f).normalize();
    var outer = upper.clone().sub(f);
    if (outer.lengthSq() < 0.01) {
      outer.set(0, 0, -frontSign(rig));
      outer.addScaledVector(axis, -outer.dot(axis));
    }
    outer.normalize();
    // T-pose check: forearm roughly horizontal along +/-X in the rest pose.
    var horizontal = Math.abs(f.y) < 0.35 && Math.abs(f.x) > 0.8;
    return { S: S, E: E, W: W, f: f, upper: upper, axis: axis, outer: outer, armLen: armLen, upperLen: upperLen, horizontal: horizontal,
             k: armLen / REF_FOREARM };
  }

  function findSkeletonSlots(mesh) {
    var names = [], map = {};
    if (!mesh.skeleton || !mesh.skeleton.bones) return null;
    for (var i = 0; i < mesh.skeleton.bones.length; i++) {
      var nm = mesh.skeleton.bones[i].name;
      names.push(nm);
      if (map[nm] === undefined) map[nm] = i;
    }
    return { names: names, map: map };
  }

  // ---------------------------------------------------------------- weights --
  function refineElbowWeights(model, rigState, audit) {
    if (!model || !rigState || !rigState.rig) return 0;
    var rig = rigState.rig;
    var arms = [];
    for (var s = 0; s < SIDES.length; s++) {
      var info = sideBones(rig, SIDES[s]);
      // Near a fully folded bind pose the bisector stops separating the limbs.
      if (info && info.upper.dot(info.f) > -0.5) arms.push({ side: SIDES[s], info: info });
    }
    if (!arms.length) return 0;
    var changedVerts = 0, changedMeshes = 0;
    var tmp = new THREE.Vector3();
    model.traverse(function (mesh) {
      if (!mesh.isSkinnedMesh || !mesh.geometry) return;
      if (isHairMat(mesh.material)) return;
      var sk = findSkeletonSlots(mesh);
      if (!sk) return;
      var g = mesh.geometry;
      var pos = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
      if (!pos || !si || !sw) return;
      var active = [];
      for (var a = 0; a < arms.length; a++) {
        var sd = arms[a].side, mp = sk.map;
        if (mp[sd.sh] === undefined || mp[sd.fo] === undefined) continue;
        active.push({ info: arms[a].info, sh: mp[sd.sh], co: mp[sd.co], fo: mp[sd.fo] });
      }
      if (!active.length) return;
      var meshChanged = 0;
      var n = pos.count;
      for (var v = 0; v < n; v++) {
        var ix = [si.getX(v), si.getY(v), si.getZ(v), si.getW(v)];
        var wt = [sw.getX(v), sw.getY(v), sw.getZ(v), sw.getW(v)];
        for (var c = 0; c < active.length; c++) {
          var ch = active[c], info = ch.info;
          var sh = ix.indexOf(ch.sh), fo = ix.indexOf(ch.fo), co = ix.indexOf(ch.co);
          var wSh = sh < 0 ? 0 : wt[sh], wFo = fo < 0 ? 0 : wt[fo], wCo = co < 0 ? 0 : wt[co];
          if (wSh + wFo < 0.02) continue;
          tmp.fromBufferAttribute(pos, v).sub(info.E);
          var st = tmp.dot(info.axis);
          var along = tmp.dot(st < 0 ? info.upper : info.f);
          // Keep this local to the arm. Fade at sleeve, shoulder and wrist boundaries.
          var radius = Math.sqrt(Math.max(0, tmp.lengthSq() - along * along));
          var mask = 1 - smooth01((radius / info.k - 0.070) / 0.025);
          if (st < 0) mask *= smooth01((along / info.upperLen + 0.85) / 0.52);
          else mask *= 1 - smooth01((along / info.armLen - 0.84) / 0.16);
          if (mask <= 0) continue;
          // A small collar weight acts through the entire upper-arm lever.
          // Transfer it to the hinge instead of keeping it in the upper share.
          var outside = smooth01((tmp.dot(info.outer) / info.k + 0.030) / 0.060);
          // Keep a tight fold only at the hinge. A fixed short inner band
          // switches to rigid skin too early, making both shafts bulge into
          // the crook. Ease out to the full band before either shaft takes over.
          var station = st / info.k;
          var crease = (1 - outside) * (1 - smooth01((Math.abs(station) - 0.010) / 0.075));
          var band = OUTER_BAND - (OUTER_BAND - INNER_BAND) * crease;
          var lower = hingeWeight(station / band);
          var total = wSh + wFo + wCo;
          var nextSh = wSh * (1 - mask) + total * mask * (1 - lower);
          var nextFo = wFo * (1 - mask) + total * mask * lower;
          var nextCo = wCo * (1 - mask);
          if (Math.abs(nextSh - wSh) + Math.abs(nextFo - wFo) < 1e-7) continue;
          // Never evict an unrelated influence to make room for the hinge.
          // A fully retired collar slot may be reused even on a full vertex.
          if (co >= 0) wt[co] = nextCo;
          if (fo >= 0) wt[fo] = nextFo;
          if (sh >= 0) wt[sh] = nextSh;
          if ((sh < 0 && nextSh > 0) || (fo < 0 && nextFo > 0)) {
            var free = wt.indexOf(0);
            if (free < 0) break;
            ix[free] = sh < 0 ? ch.sh : ch.fo;
            wt[free] = sh < 0 ? nextSh : nextFo;
          }
          si.setXYZW(v, ix[0], ix[1], ix[2], ix[3]);
          sw.setXYZW(v, wt[0], wt[1], wt[2], wt[3]);
          meshChanged++; changedVerts++;
          break;
        }
      }
      if (meshChanged > 0) {
        si.needsUpdate = true; sw.needsUpdate = true;
        changedMeshes++;
      }
    });
    if (audit) { audit.refinedVerts = changedVerts; audit.refinedMeshes = changedMeshes; }
    return changedVerts;
  }

  // -------------------------------------------------------------- morphs ----
  function assetMorphIndex(dict, sideKey) {
    if (!dict) return -1;
    var keys = Object.keys(dict);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i], low = key.toLowerCase();
      if (low.indexOf('elbow') < 0) continue;
      var isR = /(^|[_\-\s.])r([_\-\s.]|$)|right/.test(low) || /_r$/.test(low) || /^r_/.test(low);
      var isL = /(^|[_\-\s.])l([_\-\s.]|$)|left/.test(low) || /_l$/.test(low) || /^l_/.test(low);
      if (sideKey === 'r' && isR && !isL) return dict[key];
      if (sideKey === 'l' && isL && !isR) return dict[key];
    }
    return -1;
  }

  // Predict skin rotation relative to the bend bisector. The two bones share
  // the elbow pivot, so DQS reduces to blending rotations about that pivot.
  // Compute corrections in the bent plane, then undo this rotation because
  // Three.js applies morphs BEFORE skinning. No per-frame vertex processing.
  function bendDelta(s, inside, radial, share, bend, deep, out) {
    var half = bend * Math.PI / 360;
    var phi = 2 * Math.atan2(share * Math.sin(half), 1 - share + share * Math.cos(half)) - half;
    var cs = Math.cos(phi), sn = Math.sin(phi);
    var inner = smooth01(inside / radial);
    var fade = 1 - smooth01((Math.abs(s) - 0.09) / 0.065);
    // At full flexion the compressed tissue lies along the two shafts rather
    // than continuing to fill the crook as it does near a right angle.
    var lift = (deep ? 0.004 : BASE_AMP.inner) * gauss(s, 0, 0.036);
    // Draw the two lips of the crease together without crushing its base.
    var slide = -0.35 * s * gauss(s, 0, 0.028) * (0.25 + 0.75 * smooth01(Math.abs(s) / 0.029));
    if (deep) {
      // Keep each side on its own side of the fold, with a rounded transition
      // into contact instead of clipping the surface against a hard plane.
      var side = s < 0 ? -1 : 1;
      var across = side * (s * cs - inside * sn + slide);
      var clearance = 0.0038 * Math.tanh(Math.abs(s) / 0.009);
      var d = clearance - across;
      slide += side * 0.5 * (d + Math.sqrt(d * d + 0.000004)) * smooth01(Math.abs(s) / 0.012);
    }
    slide *= inner;
    lift *= inner;
    if (deep) {
      // DQS keeps each vertex's full distance from the common pivot. When
      // the limbs fold back together this fans both outer flanks into a ball.
      // Taper the span across the bend, leaving the tip and lateral width
      // intact. Use posed depth so the correction dies away along both limbs.
      var span = s * cs - inside * sn;
      var depth = s * sn + inside * cs;
      var flank = smooth01((0.30 - inside / radial) / 1.05);
      slide -= 0.30 * span * gauss(depth, 0, 0.036) * flank;
    }
    out.x = fade * (slide * cs + lift * sn);
    out.y = fade * (lift * cs - slide * sn);
    if (!deep && s > 0 && inner > 0) {
      // Where the hinge gives way to forearm twist, the inside contour
      // forms a small ridge followed by a hollow. Ease the lip and support
      // the hollow along the bind-space radial direction, not along the arm.
      // Only the bend target gets this relief: contact takes over at full flexion.
      var relief = 0.003 * gauss(s, 0.058, 0.014) - 0.0011 * gauss(s, 0.026, 0.011);
      out.y += relief * inner * smooth01(s / 0.025) * fade;
    }
  }

  function elbowDelta(side, info, outer, restAngle, geo, sk) {
    var pos = geo.attributes.position, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight;
    if (!pos || !si || !sw) return null;
    var mp = sk.map;
    if (mp[side.sh] === undefined || mp[side.fo] === undefined || mp[side.ha] === undefined) return null;
    var iSh = mp[side.sh], iFo = mp[side.fo], iHa = mp[side.ha];
    var n = pos.count;
    var delta = new Float32Array(n * 3);
    var contact = new Float32Array(n * 3);
    var correction = new THREE.Vector2();
    var any = 0;
    var k = info.k;
    var f = info.axis, E = info.E;
    var ox = outer.x, oy = outer.y, oz = outer.z;
    var inx = -ox, iny = -oy, inz = -oz;
    for (var v = 0; v < n; v++) {
      // weights of arm bones
      var wSh = 0, wFo = 0, wHa = 0;
      for (var t = 0; t < 4; t++) {
        var ji = t === 0 ? si.getX(v) : (t === 1 ? si.getY(v) : (t === 2 ? si.getZ(v) : si.getW(v)));
        var w = t === 0 ? sw.getX(v) : (t === 1 ? sw.getY(v) : (t === 2 ? sw.getZ(v) : sw.getW(v)));
        if (w <= 0) continue;
        if (ji === iSh) wSh += w;
        else if (ji === iFo) wFo += w;
        else if (ji === iHa) wHa += w;
      }
      var wArm = wSh + wFo + wHa;
      if (wArm < 0.40) continue;
      var px = pos.getX(v) - E.x, py = pos.getY(v) - E.y, pz = pos.getZ(v) - E.z;
      var s = px * f.x + py * f.y + pz * f.z;
      if (s < -0.16 * k || s > 0.16 * k) continue;
      var rx = px - s * f.x, ry = py - s * f.y, rz = pz - s * f.z;
      var rad = Math.sqrt(rx * rx + ry * ry + rz * rz);
      if (rad > 0.09 * k || rad < 1e-5) continue;
      var oc = rx * ox + ry * oy + rz * oz;           // + = back / outer side
      var armMask = smooth01((wArm - 0.45) / 0.35);
      if (armMask <= 0) continue;
      // outer olecranon prominence
      var gOut = gauss(s, -0.004 * k, 0.016 * k) * gauss(oc, 0.030 * k, 0.018 * k);
      // slight upper-arm muscle bulge
      var gMu = gauss(s, -0.062 * k, 0.030 * k) * smooth01(rad / (0.012 * k));
      var aOut = BASE_AMP.outer * k * gOut;
      var aMu = BASE_AMP.bulge * k * gMu;
      var invR = 1 / rad;
      var share = wFo / Math.max(1e-6, wSh + wFo);
      for (var pass = 0; pass < 2; pass++) {
        bendDelta(s / k, -oc / k, rad / k, share, (pass ? CONTACT_POSE : BEND_POSE) - restAngle, pass, correction);
        var axial = correction.x * k, aIn = correction.y * k;
        var dx = armMask * (ox * aOut + inx * aIn + f.x * axial + rx * invR * aMu);
        var dy = armMask * (oy * aOut + iny * aIn + f.y * axial + ry * invR * aMu);
        var dz = armMask * (oz * aOut + inz * aIn + f.z * axial + rz * invR * aMu);
        var target = pass ? contact : delta;
        target[v * 3] = dx; target[v * 3 + 1] = dy; target[v * 3 + 2] = dz;
        any = Math.max(any, Math.abs(dx) + Math.abs(dy) + Math.abs(dz));
      }
    }
    return any > 0.0002 ? [delta, contact] : null;
  }

  function frontSign(rig) {
    var r = rig && rig.rest;
    if (r && r.rToe && r.rFoot) {
      var dz = r.rToe.p.z - r.rFoot.p.z;
      if (Math.abs(dz) > 1e-4) return dz > 0 ? 1 : -1;
    }
    return 1; // VaM / CUA characters face +Z
  }

  function setupCorrectives(model, rigState, audit) {
    var state = { entries: [], sides: [], model: model, rig: rigState && rigState.rig };
    if (!model || !rigState || !rigState.rig) return state;
    var rig = rigState.rig;
    var usable = {};
    for (var s = 0; s < SIDES.length; s++) {
      var info = sideBones(rig, SIDES[s]);
      if (!info) continue;
      var o = info.outer;
      if (o.lengthSq() < 0.25) continue;
      var restA = angleBetween(
        new THREE.Vector3().subVectors(info.E, info.S),
        new THREE.Vector3().subVectors(info.W, info.E));
      usable[SIDES[s].key] = { info: info, outer: o, restAngle: restA };
    }
    state.sides = usable;
    // Synthesised corrections rely on a real T-pose rest; old snapshot-pose
    // models keep their asset behaviour (they can still ship named morphs).
    var bothT = usable.r && usable.l && usable.r.info.horizontal && usable.l.info.horizontal;
    var added = 0, attached = 0;
    model.traverse(function (mesh) {
      if (!mesh.isSkinnedMesh || !mesh.geometry) return;
      if (isHairMat(mesh.material)) return;
      var geo = mesh.geometry;
      if (!geo.attributes.position || !geo.attributes.skinIndex || !geo.attributes.skinWeight) return;
      var sk = findSkeletonSlots(mesh);
      if (!sk) return;
      var entry = { mesh: mesh, r: null, l: null };
      var dict = mesh.morphTargetDictionary || null;
      var infl = mesh.morphTargetInfluences || null;
      var keys = Object.keys(usable);
      if (keys.length && geo.morphAttributes && geo.morphAttributes.position &&
          geo.morphAttributes.position.length && geo.morphTargetsRelative === false) {
        // absolute-position morph stack: leave it to the asset
        keys = [];
      }
      for (var c = 0; c < keys.length; c++) {
        var key = keys[c];
        var ai = assetMorphIndex(dict, key);
        if (ai >= 0 && infl && ai < infl.length) {
          entry[key] = { kind: 'asset', index: ai };
          attached++;
          continue;
        }
        var u = usable[key];
        if (!bothT || !u.info.horizontal) continue;
        var delta = elbowDelta(SIDES[key === 'r' ? 0 : 1], u.info, u.outer, u.restAngle, geo, sk);
        if (!delta) continue;
        if (!geo.morphAttributes) geo.morphAttributes = {};
        if (!geo.morphAttributes.position) geo.morphAttributes.position = [];
        geo.morphTargetsRelative = true;
        if (!mesh.morphTargetDictionary) mesh.morphTargetDictionary = {};
        if (!mesh.morphTargetInfluences) mesh.morphTargetInfluences = [];
        entry[key] = { kind: 'proc', index: geo.morphAttributes.position.length };
        for (var pass = 0; pass < delta.length; pass++) {
          var mi = geo.morphAttributes.position.length;
          geo.morphAttributes.position.push(new THREE.BufferAttribute(delta[pass], 3));
          var nm = (pass ? 'elbow_contact_' : 'elbow_bend_') + key;
          var uniq = nm, un = 1;
          while (mesh.morphTargetDictionary[uniq] !== undefined) { uniq = nm + '_' + (un++); }
          mesh.morphTargetDictionary[uniq] = mi;
          mesh.morphTargetInfluences[mi] = 0;
          added++;
        }
      }
      if (entry.r || entry.l) {
        state.entries.push(entry);
        var mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (var m = 0; m < mats.length; m++) if (mats[m]) mats[m].needsUpdate = true;
      }
    });
    state.added = added; state.attached = attached;
    if (audit) {
      audit.morphAdded = (audit.morphAdded || 0) + added;
      audit.morphAttached = (audit.morphAttached || 0) + attached;
      audit.morphMeshes = state.entries.length;
    }
    return state;
  }

  function angleBetween(a, b, tmpA, tmpB) {
    if (a.lengthSq() < 1e-12 || b.lengthSq() < 1e-12) return 0;
    var c = clamp(a.dot(b) / Math.sqrt(a.lengthSq() * b.lengthSq()), -1, 1);
    return Math.acos(c) * 180 / Math.PI;
  }

  var _S = null, _E = null, _W = null, _U = null, _F = null;
  function update(state) {
    if (!state || !state.entries.length || !state.sides) return;
    if (!_S) { _S = new THREE.Vector3(); _E = new THREE.Vector3(); _W = new THREE.Vector3();
               _U = new THREE.Vector3(); _F = new THREE.Vector3(); }
    var model = state.model;
    var ang = { r: 0, l: 0 }, flex = { r: 0, l: 0 };
    var keys = Object.keys(state.sides);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i], sd = SIDES[key === 'r' ? 0 : 1];
      var bs = model.getObjectByName(sd.sh), be = model.getObjectByName(sd.fo), bw = model.getObjectByName(sd.ha);
      if (!bs || !be || !bw) continue;
      bs.getWorldPosition(_S); be.getWorldPosition(_E); bw.getWorldPosition(_W);
      _U.subVectors(_E, _S); _F.subVectors(_W, _E);
      ang[key] = angleBetween(_U, _F);
      var restA = state.sides[key].restAngle || 0;
      flex[key] = Math.max(0, ang[key] - restA);
    }
    // 0 below 15deg of additional flexion, full corrective at >= 115deg
    var inf = { r: smooth01((flex.r - 15) / 100), l: smooth01((flex.l - 15) / 100) };
    state.angles = ang; state.flexion = flex; state.influences = inf;
    for (var e = 0; e < state.entries.length; e++) {
      var en = state.entries[e], mesh = en.mesh;
      var arr = mesh.morphTargetInfluences;
      if (!arr) continue;
      for (var j = 0; j < keys.length; j++) {
        var side = keys[j], target = en[side];
        if (!target || target.index >= arr.length) continue;
        if (target.kind === 'asset') { arr[target.index] = inf[side]; continue; }
        var start = Math.max(50, state.sides[side].restAngle);
        var amount = smooth01((ang[side] - start) / Math.max(1, BEND_POSE - start));
        // Linear crossfade counteracts the continuing rotation of the two
        // arm segments. Easing here makes the crease close and reopen.
        var deep = clamp((ang[side] - BEND_POSE) / (CONTACT_POSE - BEND_POSE), 0, 1);
        arr[target.index] = amount * (1 - deep);
        arr[target.index + 1] = amount * deep;
      }
    }
  }

  // ---------------------------------------------------- forearm twist helper --
  // The real forearm already contains the full twist. Give proximal vertices
  // a swing-only helper, fading back to full rotation near the wrist.
  function setupTwistHelpers(model, rigState, audit) {
    var state = { model: model, rig: rigState && rigState.rig, sides: {} };
    if (!model || !rigState || !rigState.rig) return state;
    var rig = rigState.rig;
    var addedBones = 0, reassigned = 0;
    var meshes = [];
    model.traverse(function (m) { if (m.isSkinnedMesh && !isHairMat(m.material)) meshes.push(m); });
    // Make sure all skeletons share the same appended bone count per side.
    for (var s = 0; s < SIDES.length; s++) {
      var sd = SIDES[s];
      if (!rig.rest[sd.fo] || !rig.rest[sd.sh] || !rig.rest[sd.ha]) continue;
      var foreBone = model.getObjectByName(sd.fo);
      var shBone = model.getObjectByName(sd.sh);
      var handBone = model.getObjectByName(sd.ha);
      if (!foreBone || !shBone || !handBone) continue;
      var info = sideBones(rig, sd);
      if (!info) continue;
      var helperName = '__twist_' + sd.key;
      var helper = model.getObjectByName(helperName);
      if (!helper) {
        helper = new THREE.Bone();
        helper.name = helperName;
        helper.position.copy(rig.rest[sd.fo].p);
        helper.quaternion.copy(rig.rest[sd.fo].q);
        helper.scale.copy(rig.rest[sd.fo].s);
        model.add(helper);
        addedBones++;
      }
      var helperIndex = -1;
      for (var mi = 0; mi < meshes.length; mi++) {
        var mesh = meshes[mi], skel = mesh.skeleton, geo = mesh.geometry;
        if (!skel || !geo || !skel.bones) continue;
        var foreIdx = skel.bones.indexOf(foreBone);
        if (foreIdx < 0) continue;
        // Append helper + inverse bind on every mesh skeleton, once.
        if (skel.bones.indexOf(helper) < 0) {
          var inv = skel.boneInverses[foreIdx];
          if (!inv) continue;
          skel.bones.push(helper);
          skel.boneInverses.push(inv.clone());
          // Skeleton.init() sized boneMatrices for the old bone count; grow it
          // so the helper's slot is written on the first render (headless
          // thumbnails render a single frame and would otherwise read zeros).
          if (typeof skel.init === 'function') skel.init();
        }
        helperIndex = skel.bones.indexOf(helper);
        if (helperIndex < 0) continue;
        var si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight;
        var pos = geo.attributes.position;
        if (!si || !sw || !pos) continue;
        var n = pos.count, changedMesh = 0;
        var f = info.f, E = info.E;
        for (var v = 0; v < n; v++) {
          var ix = [si.getX(v), si.getY(v), si.getZ(v), si.getW(v)];
          var wt = [sw.getX(v), sw.getY(v), sw.getZ(v), sw.getW(v)];
          var slotFo = -1, freeSlot = -1;
          for (var k = 0; k < 4; k++) {
            if (ix[k] === foreIdx && wt[k] > 0 && (slotFo < 0 || wt[k] > wt[slotFo])) slotFo = k;
            if (wt[k] === 0 && freeSlot < 0) freeSlot = k;
          }
          if (slotFo < 0) continue;
          var sumFo = wt[slotFo];
          if (ix[0] === helperIndex || ix[1] === helperIndex || ix[2] === helperIndex || ix[3] === helperIndex) continue;
          var dx = pos.getX(v) - E.x, dy = pos.getY(v) - E.y, dz = pos.getZ(v) - E.z;
          var st = dx * f.x + dy * f.y + dz * f.z;
          if (st >= 0.84 * info.armLen) continue;
          var rx = dx - st * f.x, ry = dy - st * f.y, rz = dz - st * f.z;
          var rad = Math.sqrt(rx * rx + ry * ry + rz * rz);
          var g = (1 - smooth01(st / (0.84 * info.armLen))) * (1 - smooth01((rad / info.k - 0.07) / 0.025));
          // Avoid catching the upper arm behind the elbow on bent snapshots.
          var axial = dx * info.axis.x + dy * info.axis.y + dz * info.axis.z;
          g *= smooth01((axial / info.k + OUTER_BAND) / 0.015);
          if (g < 1e-6) continue;
          if (g === 1) {
            ix[slotFo] = helperIndex;
          } else {
            if (freeSlot < 0) continue;
            wt[slotFo] = sumFo * (1 - g);
            wt[freeSlot] = sumFo * g;
            ix[freeSlot] = helperIndex;
          }
          si.setX(v, ix[0]); si.setY(v, ix[1]); si.setZ(v, ix[2]); si.setW(v, ix[3]);
          sw.setX(v, wt[0]); sw.setY(v, wt[1]); sw.setZ(v, wt[2]); sw.setW(v, wt[3]);
          changedMesh++; reassigned++;
        }
        if (changedMesh > 0) { si.needsUpdate = true; sw.needsUpdate = true; }
      }
      if (helperIndex >= 0) {
        state.sides[sd.key] = { helper: helper, helperIndex: helperIndex, sd: sd, info: info,
          foreBone: foreBone, shBone: shBone, handBone: handBone };
      }
    }
    state.helperIndexByName = {};
    if (audit) {
      audit.twistBones = (audit.twistBones || 0) + addedBones;
      audit.twistVerts = (audit.twistVerts || 0) + reassigned;
    }
    return state;
  }

  var _tE = null, _tW = null, _qSh = null, _qFo = null, _qPose = null, _qRest = null, _qDelta = null, _qUntwist = null;
  var _axis = null, _fLocal = null;
  function updateTwistHelpers(state) {
    if (!state || !state.sides) return;
    if (!_tE) {
      _tE = new THREE.Vector3(); _tW = new THREE.Vector3();
      _qSh = new THREE.Quaternion(); _qFo = new THREE.Quaternion();
      _qPose = new THREE.Quaternion(); _qRest = new THREE.Quaternion();
      _qDelta = new THREE.Quaternion(); _qUntwist = new THREE.Quaternion();
      _axis = new THREE.Vector3(); _fLocal = new THREE.Vector3();
    }
    var rig = state.rig;
    for (var key in state.sides) {
      var s = state.sides[key], sd = s.sd, rest = rig.rest;
      // Exported bones and helpers are flat siblings. Work in model space so
      // a transform of the whole model cannot be applied twice to the helper.
      _tE.copy(s.foreBone.position);
      _qFo.copy(s.foreBone.quaternion).normalize();
      _tW.copy(s.handBone.position);
      _qSh.copy(s.shBone.quaternion).normalize();
      // relative pose rotation (forearm in shoulder space) vs rest
      _qPose.copy(_qSh).invert().multiply(_qFo);
      _qRest.copy(rest[sd.sh].q).invert().multiply(rest[sd.fo].q);
      _qDelta.copy(_qPose).multiply(_qRest.invert());
      if (_qDelta.w < 0) { _qDelta.x *= -1; _qDelta.y *= -1; _qDelta.z *= -1; _qDelta.w *= -1; }
      // rest forearm direction in shoulder-local frame
      _fLocal.set(s.info.W.x - s.info.E.x, s.info.W.y - s.info.E.y, s.info.W.z - s.info.E.z);
      _fLocal.applyQuaternion(_qRest.copy(rest[sd.sh].q).invert()).normalize();
      var tw = 2 * Math.atan2(
        _qDelta.x * _fLocal.x + _qDelta.y * _fLocal.y + _qDelta.z * _fLocal.z, _qDelta.w);
      // Remove axial twist around the posed axis; adding it would amplify it.
      _axis.set(_tW.x - _tE.x, _tW.y - _tE.y, _tW.z - _tE.z);
      if (_axis.lengthSq() < 1e-12) { tw = 0; } else { _axis.normalize(); }
      _qUntwist.setFromAxisAngle(_axis, -tw);
      s.helper.quaternion.copy(_qUntwist).multiply(_qFo);
      s.helper.position.copy(_tE);
      s.helper.scale.copy(s.foreBone.scale);
      s.twist = tw;
    }
    state.axisReady = true;
  }

  window.MBElbowTools = {
    refineWeights: refineElbowWeights,
    setupCorrectives: setupCorrectives,
    update: update,
    setupTwistHelpers: setupTwistHelpers,
    updateTwistHelpers: updateTwistHelpers,
    BAND_LO: -OUTER_BAND, BAND_HI: OUTER_BAND, BASE_AMP: BASE_AMP
  };
})();
