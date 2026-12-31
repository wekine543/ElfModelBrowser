/* One independent typed-array solver per slice, shared by the viewer and workers. */
var MBHairSolver = (function () {
  'use strict';

  var HAIR_STEP = 1 / 120;
  var HAIR_MAX_SUBSTEPS = 6;
  var HAIR_G = 9.81;
  var HAIR_ANG_RATE = 22;
  var HAIR_MAX_STEP = 0.12;
  var HAIR_CONTACT_MU = 0.55;
  var HAIR_BEND_RATE = 32;
  var HAIR_BEND_BASE = 0.06;
  var HAIR_KINK_ERROR = 0.55; // chord length between predicted and current unit tangents
  var HAIR_KINK_RANGE = 0.45;
  var BUNDLE_RADIUS = 0.045;
  var GUIDE_GAP = 0.010;
  var GUIDE_REPULSION = 900; // s^-2
  var HAIR_CURVE_N = 5;
  var HAIR_CURVE_DEFAULT = [12, 8.5, 5, 2.5, 0];
  var COL_STRIDE = 20;

  function prepCurve(vals) {
    var n = HAIR_CURVE_N, h = 1 / (n - 1);
    var v = [], d = [], m = [];
    for (var i = 0; i < n; i++) {
      v.push(Math.max(0, Math.min(1, (parseFloat(vals[i]) || 0) * 0.01)));
    }
    for (var i2 = 0; i2 < n - 1; i2++) d.push((v[i2 + 1] - v[i2]) / h);
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (var i3 = 1; i3 < n - 1; i3++) {
      if (d[i3 - 1] * d[i3] <= 0) m[i3] = 0;
      else m[i3] = 2 * d[i3 - 1] * d[i3] / (d[i3 - 1] + d[i3]);
    }
    return { v: v, m: m, h: h };
  }

  function curveEval(prep, u) {
    if (u <= 0) return prep.v[0];
    if (u >= 1) return prep.v[prep.v.length - 1];
    var n = prep.v.length, h = prep.h;
    var s = u / h, i = Math.floor(s);
    if (i > n - 2) i = n - 2;
    var t = s - i, t2 = t * t, t3 = t2 * t;
    var val = (2 * t3 - 3 * t2 + 1) * prep.v[i] + (t3 - 2 * t2 + t) * h * prep.m[i] +
      (-2 * t3 + 3 * t2) * prep.v[i + 1] + (t3 - t2) * h * prep.m[i + 1];
    return val < 0 ? 0 : (val > 1 ? 1 : val);
  }

  function driveAlpha(k, h) {
    if (k <= 0) return 0;
    // A position correction enters the next Verlet velocity. Treat it as a
    // spring acceleration (h²), calibrated to the old 120 Hz response.
    var remaining = Math.exp(-HAIR_ANG_RATE * k * h * h / HAIR_STEP);
    if (k <= 0.8) return 1 - remaining;
    var t = (k - 0.8) / 0.2;
    if (t > 1) t = 1;
    var e = t * t * (3 - 2 * t);
    var e2 = e * e * (3 - 2 * e);
    return 1 - remaining * Math.pow(1 - e2, (h / HAIR_STEP) ** 2);
  }

  // Small spatial bundles stay together when the viewer partitions the work.
  // Membership is determined only by the bind pose, never the worker count.
  function bundleChains(chains, scale) {
    var ordered = [], used = new Uint8Array(chains.length), id = 0;
    for (var i = 0; i < chains.length; i++) {
      if (used[i]) continue;
      var seed = chains[i];
      seed.bundle = id++;
      ordered.push(seed);
      if (seed.micro) continue;
      var near = [];
      for (var j = i + 1; j < chains.length; j++) {
        var ch = chains[j];
        if (used[j] || ch.micro || ch.system !== seed.system || ch.rest.length !== seed.rest.length) continue;
        var d = seed.rest[0].distanceToSquared(ch.rest[0]);
        if (d < BUNDLE_RADIUS * BUNDLE_RADIUS * scale * scale) near.push({ index: j, d: d });
      }
      near.sort(function (a, b) { return a.d - b.d; });
      for (var k = 0; k < Math.min(3, near.length); k++) {
        var idx = near[k].index;
        used[idx] = 1;
        chains[idx].bundle = seed.bundle;
        ordered.push(chains[idx]);
      }
    }
    return ordered;
  }

  function create(init) {
    var S = null;
    // Scratch registers belong to this solver, never shared between slices.
    var QX = 0, QY = 0, QZ = 0, QW = 1;
    var HPX = 0, HPY = 0, HPZ = 0;
    var HRX = 0, HRY = 0, HRZ = 0;
    var _ax = 0, _ay = 0, _az = 0;

    function ensureChainProfile(ch) {
      if (ch.profReady) return;
      var sys = String(ch.system);
      var vals = S.curveDefs && S.curveDefs[sys];
      if (!Array.isArray(vals) || vals.length !== HAIR_CURVE_N) vals = HAIR_CURVE_DEFAULT;
      var prep = S.curvePreps[sys];
      if (!prep) prep = S.curvePreps[sys] = prepCurve(vals);
      var n = ch.n, lm = ch.lockM, sp = ch.skProf;
      lm[0] = 1; sp[0] = 1;
      for (var j = 1; j < n; j++) {
        var sk = curveEval(prep, j / (n - 1));
        sp[j] = sk;
        lm[j] = sk >= 0.999 ? 1 : 0;
      }
      ch.profReady = true;
    }

    function ensureCurves(curves) {
      var sig = JSON.stringify(curves || {});
      if (sig === S.curvesSig) return;
      S.curvesSig = sig;
      S.curveDefs = curves || {};
      S.curvePreps = {};
      for (var i = 0; i < S.chains.length; i++) S.chains[i].profReady = false;
    }

    // Rotate (x,y,z) by quaternion q exactly like three.js Vector3.applyQuaternion
    // (same operation order and the same non-unit-q scaling), writing _qrx/y/z.
    var _qrx = 0, _qry = 0, _qrz = 0;
    function qrotate(x, y, z, qx, qy, qz, qw) {
      var l = qw * x + qy * z - qz * y;
      var c = qw * y + qz * x - qx * z;
      var h = qw * z + qx * y - qy * x;
      var u = -qx * x - qy * y - qz * z;
      _qrx = l * qw + u * -qx + c * -qz - h * -qy;
      _qry = c * qw + u * -qy + h * -qx - l * -qz;
      _qrz = h * qw + u * -qz + l * -qy - c * -qx;
    }

    function restFollowSet(rest, ro, cur, prev, oo) {
      qrotate(rest[ro] - HRX, rest[ro + 1] - HRY, rest[ro + 2] - HRZ, QX, QY, QZ, QW);
      var px = HPX + _qrx, py = HPY + _qry, pz = HPZ + _qrz;
      cur[oo] = px; cur[oo + 1] = py; cur[oo + 2] = pz;
      if (prev) { prev[oo] = px; prev[oo + 1] = py; prev[oo + 2] = pz; }
    }

    // Track motion of the contacted material point, not the world origin.
    // Capsules use endpoint velocities blended at the axial contact coordinate.
    function contact(ch, o, co, t, px, py, pz, nx, ny, nz) {
      var cols = S.cols, old = S.oldCols, v = ch.surface, normal = ch.cnorm;
      var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      normal[o] = nx / len; normal[o + 1] = ny / len; normal[o + 2] = nz / len;
      var a = co + 6;
      if (cols[co] === 1) {
        for (var i = 0; i < 3; i++, a++) {
          v[o + i] = (1 - t) * (cols[a] - old[a]) + t * (cols[a + 3] - old[a + 3]);
        }
      } else {
        qrotate(px - cols[a], py - cols[a + 1], pz - cols[a + 2],
          cols[co + 16], cols[co + 17], cols[co + 18], cols[co + 19]);
        qrotate(_qrx, _qry, _qrz, old[co + 12], old[co + 13], old[co + 14], old[co + 15]);
        v[o] = px - old[a] - _qrx;
        v[o + 1] = py - old[a + 1] - _qry;
        v[o + 2] = pz - old[a + 2] - _qrz;
      }
    }

    // Collision push-out for joint j; adds total delta to _ax/_ay/_az.
    function collidePoint(cur, j, ch) {
      var cols = S.cols, nCols = S.nCols, reff = ch.reff;
      var ri = j * nCols;
      var o = j * 3;
      var px = cur[o], py = cur[o + 1], pz = cur[o + 2];
      var ox = px, oy = py, oz = pz;
      var headRad = S.headRad, bodyRad = S.bodyRad;
      for (var it = 0; it < 3; it++) {
        var moved = false;
        for (var c = 0; c < nCols; c++) {
          var bounds = S.bounds, bi = 6 * c;
          if (py < bounds[bi + 1] || py > bounds[bi + 4] || px < bounds[bi] ||
              px > bounds[bi + 3] || pz < bounds[bi + 2] || pz > bounds[bi + 5]) continue;
          var re = reff[ri + c];
          if (re <= 1e-4) continue;
          var co = c * COL_STRIDE;
          var kind = cols[co];
          var rs = cols[co + 1] ? headRad : bodyRad;
          if (kind === 0) {
            var reS = re * rs;
            var dx = px - cols[co + 6], dy = py - cols[co + 7], dz = pz - cols[co + 8];
            var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (d < reS) {
              if (d < 1e-6) { dx = 0; dy = 0; dz = 1; }
              else { var inv = 1 / d; dx *= inv; dy *= inv; dz *= inv; }
              px = cols[co + 6] + dx * reS;
              py = cols[co + 7] + dy * reS;
              pz = cols[co + 8] + dz * reS;
              if (reS - d > 1e-9) contact(ch, o, co, 0, px, py, pz, dx, dy, dz);
              moved = true;
            }
          } else if (kind === 2) {
            var rxS = cols[co + 3] * rs, ryS = cols[co + 4] * rs, rzS = cols[co + 5] * rs;
            var vx = px - cols[co + 6], vy = py - cols[co + 7], vz = pz - cols[co + 8];
            // inverse rotate by a.invDq (same order as three.js applyQuaternion)
            qrotate(vx, vy, vz, cols[co + 16], cols[co + 17], cols[co + 18], cols[co + 19]);
            var lx = _qrx, ly = _qry, lz = _qrz;
            var nx = lx / rxS, ny = ly / ryS, nz = lz / rzS;
            var nn = Math.sqrt(nx * nx + ny * ny + nz * nz);
            var reN = cols[co + 1] ? Math.min(1, re / rs) : re;
            if (nn < reN) {
              var depth = reN - nn;
              if (nn < 1e-6) { nx = 0; ny = 0; nz = -1; nn = 1; }
              var f = reN / nn;
              var ex = nx * f * rxS, ey = ny * f * ryS, ez = nz * f * rzS;
              qrotate(ex, ey, ez, cols[co + 12], cols[co + 13], cols[co + 14], cols[co + 15]);
              px = cols[co + 6] + _qrx;
              py = cols[co + 7] + _qry;
              pz = cols[co + 8] + _qrz;
              if (depth > 1e-9) {
                // The normal of an ellipsoid is its gradient, not the radius.
                qrotate(nx / rxS, ny / ryS, nz / rzS, cols[co + 12], cols[co + 13], cols[co + 14], cols[co + 15]);
                contact(ch, o, co, 0, px, py, pz, _qrx, _qry, _qrz);
              }
              moved = true;
            }
          } else {
            var reC = re * rs;
            var abx = cols[co + 9] - cols[co + 6], aby = cols[co + 10] - cols[co + 7], abz = cols[co + 11] - cols[co + 8];
            var l2 = abx * abx + aby * aby + abz * abz;
            var t = 0;
            if (l2 > 1e-12) {
              t = ((px - cols[co + 6]) * abx + (py - cols[co + 7]) * aby + (pz - cols[co + 8]) * abz) / l2;
              if (t < 0) t = 0; else if (t > 1) t = 1;
            }
            var qx = cols[co + 6] + abx * t, qy = cols[co + 7] + aby * t, qz = cols[co + 8] + abz * t;
            var cdx = px - qx, cdy = py - qy, cdz = pz - qz;
            var dd = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
            if (dd < reC) {
              if (dd < 1e-6) { cdx = 0; cdy = 0; cdz = 1; }
              else { var invd = 1 / dd; cdx *= invd; cdy *= invd; cdz *= invd; }
              px = qx + cdx * reC;
              py = qy + cdy * reC;
              pz = qz + cdz * reC;
              if (reC - dd > 1e-9) contact(ch, o, co, t, px, py, pz, cdx, cdy, cdz);
              moved = true;
            }
          }
        }
        if (!moved) break;
      }
      _ax += px - ox; _ay += py - oy; _az += pz - oz;
      cur[o] = px; cur[o + 1] = py; cur[o + 2] = pz;
    }

    function projectChain(ch) {
      var n = ch.n, lm = ch.lockM, cur = ch.cur, segLen = ch.segLen, segDir = ch.segDir;
      var pass, j;
      for (pass = 0; pass < 2; pass++) {
        for (j = 1; j < n; j++) if (!lm[j]) { _ax = 0; _ay = 0; _az = 0; collidePoint(cur, j, ch); }
        for (j = 1; j < n; j++) {
          if (lm[j]) continue;
          var o = j * 3, op = o - 3;
          var dx = cur[o] - cur[op], dy = cur[o + 1] - cur[op + 1], dz = cur[o + 2] - cur[op + 2];
          var dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (dl > 1e-9) { var inv = 1 / dl; dx *= inv; dy *= inv; dz *= inv; }
          else {
            qrotate(segDir[op], segDir[op + 1], segDir[op + 2], QX, QY, QZ, QW);
            dx = _qrx; dy = _qry; dz = _qrz;
          }
          var sl = segLen[j - 1];
          cur[o] = cur[op] + dx * sl;
          cur[o + 1] = cur[op + 1] + dy * sl;
          cur[o + 2] = cur[op + 2] + dz * sl;
        }
      }
      for (j = 1; j < n; j++) if (!lm[j]) { _ax = 0; _ay = 0; _az = 0; collidePoint(cur, j, ch); }
    }

    // Transport the deformation frame down the strand. First predict the new
    // tangent in the parent frame, then apply only the swing needed to align it.
    // Unlike independent shortest arcs from bind pose, this preserves root roll.
    function transport(dir, o, tx, ty, tz, x, y, z, w) {
      qrotate(dir[o], dir[o + 1], dir[o + 2], x, y, z, w);
      quatFromUnit(_qrx, _qry, _qrz, tx, ty, tz);
      var a = _qx, b = _qy, c = _qz, d = _qw;
      _qx = d * x + a * w + b * z - c * y;
      _qy = d * y - a * z + b * w + c * x;
      _qz = d * z + a * y - b * x + c * w;
      _qw = d * w - a * x - b * y - c * z;
    }

    // Local shape constraint: compare turns in a co-moving frame, not world
    // space. Freeze that frame for one projection and distribute the curvature
    // error over all three particles, respecting locked joints and unequal edges.
    function solveBending(ch, baseA, kinkA) {
      var p = ch.cur, dir = ch.segDir, lm = ch.lockM;
      var x = QX, y = QY, z = QZ, w = QW;
      for (var i = 1; i < ch.m; i++) {
        var b = 3 * i, a = b - 3, c = b + 3;
        var ax = p[b] - p[a], ay = p[b + 1] - p[a + 1], az = p[b + 2] - p[a + 2];
        var bx = p[c] - p[b], by = p[c + 1] - p[b + 1], bz = p[c + 2] - p[b + 2];
        var l1 = Math.sqrt(ax * ax + ay * ay + az * az);
        var l2 = Math.sqrt(bx * bx + by * by + bz * bz);
        if (l1 < 1e-7 || l2 < 1e-7) continue;
        if (lm[i - 1] && lm[i]) {
          x = QX; y = QY; z = QZ; w = QW;
          if (lm[i + 1]) continue;
        } else {
          transport(dir, a, ax / l1, ay / l1, az / l1, x, y, z, w);
          x = _qx; y = _qy; z = _qz; w = _qw;
        }
        qrotate(dir[b], dir[b + 1], dir[b + 2], x, y, z, w);
        var dx = bx / l2 - _qrx, dy = by / l2 - _qry, dz = bz / l2 - _qrz;
        var error = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (error < 1e-7) continue;
        // Penalize folds relative to the authored curl, not the curl itself.
        var kink = Math.min(1, Math.max(0, (error - HAIR_KINK_ERROR) / HAIR_KINK_RANGE));
        var memory = Math.min(1, ch.skProf[i] * 2);
        var strength = baseA + (kinkA - baseA) * Math.max(memory, kink);
        var ga = lm[i - 1] ? 0 : 1 / l1;
        var gb = lm[i] ? 0 : -(1 / l1 + 1 / l2);
        var gc = lm[i + 1] ? 0 : 1 / l2;
        var lambda = strength / (ga * ga + gb * gb + gc * gc);
        lambda = Math.min(lambda, 0.3 * Math.min(l1, l2) / (error * Math.max(ga, -gb, gc)));
        dx *= lambda; dy *= lambda; dz *= lambda;
        p[a] -= ga * dx; p[a + 1] -= ga * dy; p[a + 2] -= ga * dz;
        p[b] -= gb * dx; p[b + 1] -= gb * dy; p[b + 2] -= gb * dz;
        p[c] -= gc * dx; p[c + 1] -= gc * dy; p[c + 2] -= gc * dz;
      }
    }

    function solveLengths(ch) {
      var n = ch.n, m = ch.m;
      if (m <= 0) return;
      var cur = ch.cur, segLen = ch.segLen, dir = ch.segDir, lm = ch.lockM;
      var nx = ch.skNx, ny = ch.skNy, nz = ch.skNz;
      var a = ch.skA, b = ch.skB, c = ch.skC, x = ch.skX;
      for (var it = 0; it < 12; it++) {
        var maxErr = 0;
        for (var i = 0; i < m; i++) {
          var o = 3 * i, o2 = o + 3;
          var dx = cur[o2] - cur[o], dy = cur[o2 + 1] - cur[o + 1], dz = cur[o2 + 2] - cur[o + 2];
          var l = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (l < 1e-9) {
            qrotate(dir[o], dir[o + 1], dir[o + 2], QX, QY, QZ, QW);
            nx[i] = _qrx; ny[i] = _qry; nz[i] = _qrz;
          } else {
            nx[i] = dx / l; ny[i] = dy / l; nz[i] = dz / l;
          }
          var sl = segLen[i];
          b[i] = sl - l;
          var rel = Math.abs(l - sl) / Math.max(sl, 1e-9);
          if (rel > maxErr) maxErr = rel;
        }
        if (maxErr < 2e-4) break;
        for (var i2 = 0; i2 < m; i2++) {
          var m0 = (i2 === 0 || lm[i2]) ? 0 : 1;
          var m1 = lm[i2 + 1] ? 0 : 1;
          var ai = m0 + m1;
          if (ai < 1e-9) {
            a[i2] = 1; b[i2] = 0; c[i2] = 0;
          } else {
            a[i2] = ai;
            if (i2 < m - 1) {
              c[i2] = -m1 * (nx[i2] * nx[i2 + 1] + ny[i2] * ny[i2 + 1] + nz[i2] * nz[i2 + 1]);
            } else c[i2] = 0;
          }
        }
        var ok = true;
        for (var i3 = 1; i3 < m; i3++) {
          var piv = a[i3 - 1];
          if (Math.abs(piv) < 1e-12) { ok = false; break; }
          var f = c[i3 - 1] / piv;
          a[i3] -= f * c[i3 - 1];
          b[i3] -= f * b[i3 - 1];
        }
        if (!ok || Math.abs(a[m - 1]) < 1e-12) break;
        x[m - 1] = b[m - 1] / a[m - 1];
        for (var i4 = m - 2; i4 >= 0; i4--) {
          if (Math.abs(a[i4]) < 1e-12) x[i4] = 0;
          else x[i4] = (b[i4] - c[i4] * x[i4 + 1]) / a[i4];
        }
        for (var j = 1; j < n; j++) {
          if (lm[j]) continue;
          var oo = 3 * j;
          var cx = x[j - 1] * nx[j - 1], cy = x[j - 1] * ny[j - 1], cz = x[j - 1] * nz[j - 1];
          if (j < m) {
            cx -= x[j] * nx[j]; cy -= x[j] * ny[j]; cz -= x[j] * nz[j];
          }
          cur[oo] += cx; cur[oo + 1] += cy; cur[oo + 2] += cz;
        }
      }
    }

    // Soft, short-range guide separation. Use the same pre-integration state for
    // both partners. No attraction, and no expansion of close authored clumps.
    function separateGuides(pair, h) {
      var a = pair.a, b = pair.b;
      for (var j = 1; j < a.n; j++) {
        var o = 3 * j, gap = pair.gap[j];
        var dx = a.cur[o] - b.cur[o], dy = a.cur[o + 1] - b.cur[o + 1], dz = a.cur[o + 2] - b.cur[o + 2];
        var d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= gap * gap || (a.lockM[j] && b.lockM[j])) continue;
        var d = Math.sqrt(d2);
        if (d < 1e-8) {
          qrotate(a.rest[o] - b.rest[o], a.rest[o + 1] - b.rest[o + 1], a.rest[o + 2] - b.rest[o + 2], QX, QY, QZ, QW);
          dx = _qrx; dy = _qry; dz = _qrz;
        }
        var scale = 0.5 * GUIDE_REPULSION * h * h * (gap - d) / Math.max(1e-8, Math.sqrt(dx * dx + dy * dy + dz * dz));
        dx *= scale; dy *= scale; dz *= scale;
        a.push[o] += dx; a.push[o + 1] += dy; a.push[o + 2] += dz;
        b.push[o] -= dx; b.push[o + 1] -= dy; b.push[o + 2] -= dz;
      }
    }

    function stepChain(ch, h, gAcc, keep, kInt, driveScale, maxDisp, bounce, bendBase, bendFull) {
      var n = ch.n;
      if (n < 2) return;
      var lm = ch.lockM, sp = ch.skProf;
      var cur = ch.cur, prev = ch.prev, push = ch.push, vel = ch.vel, cnorm = ch.cnorm;
      var rest = ch.rest, surface = ch.surface;
      if (ch.micro) {
        for (var jm = 0; jm < n; jm++) restFollowSet(rest, jm * 3, cur, prev, jm * 3);
        return;
      }
      // 1. root pinned, free particles integrated (Verlet)
      for (var j = 0; j < n; j++) {
        var o = 3 * j;
        cnorm[o] = 0; cnorm[o + 1] = 0; cnorm[o + 2] = 0;
        surface[o] = 0; surface[o + 1] = 0; surface[o + 2] = 0;
        if (lm[j]) {
          var oldX = cur[o], oldY = cur[o + 1], oldZ = cur[o + 2];
          restFollowSet(rest, o, cur, prev, o);
          vel[o] = cur[o] - oldX; vel[o + 1] = cur[o + 1] - oldY; vel[o + 2] = cur[o + 2] - oldZ;
          continue;
        }
        var dx = (cur[o] - prev[o]) * keep + push[o];
        var dy = (cur[o + 1] - prev[o + 1]) * keep + push[o + 1];
        var dz = (cur[o + 2] - prev[o + 2]) * keep + push[o + 2];
        var dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dl > maxDisp) {
          var sc = maxDisp / dl;
          dx *= sc; dy *= sc; dz *= sc;
        }
        var cx0 = cur[o], cy0 = cur[o + 1], cz0 = cur[o + 2];
        prev[o] = cx0; prev[o + 1] = cy0; prev[o + 2] = cz0;
        dy -= gAcc * h * h;
        cur[o] = cx0 + dx; cur[o + 1] = cy0 + dy; cur[o + 2] = cz0 + dz;
        vel[o] = dx; vel[o + 1] = dy; vel[o + 2] = dz;
      }
      push.fill(0); // reuse the guide force scratch for body contact impulses
      // Symmetric velocity smoothing damps high-frequency wrinkles without
      // damping translation shared by adjacent particles (including the root).
      for (var jd = n - 1; jd >= 1; jd--) {
        if (lm[jd]) continue;
        for (var od = 3 * jd; od < 3 * jd + 3; od++) {
          var next = jd < n - 1 ? od + 3 : od;
          cur[od] += kInt * (vel[od - 3] + vel[next] - 2 * vel[od]);
        }
      }
      // 2. stiffness toward head-rotated rest pose
      for (var j2 = 1; j2 < n; j2++) {
        if (lm[j2]) continue;
        var o2 = 3 * j2;
        var rx = rest[o2] - HRX, ry = rest[o2 + 1] - HRY, rz = rest[o2 + 2] - HRZ;
        qrotate(rx, ry, rz, QX, QY, QZ, QW);
        var tx = HPX + _qrx, ty = HPY + _qry, tz = HPZ + _qrz;
        var sk = sp[j2];
        var kRest = Math.min(1, Math.max(0, sk * driveScale));
        if (kRest > 1e-4) {
          var alpha = driveAlpha(kRest, h);
          cur[o2] += (tx - cur[o2]) * alpha;
          cur[o2 + 1] += (ty - cur[o2 + 1]) * alpha;
          cur[o2 + 2] += (tz - cur[o2 + 2]) * alpha;
        }
      }
      // 2b. bending stiffness
      solveBending(ch, bendBase, bendFull);
      // 3. constraints
      for (var it = 0; it < 3; it++) {
        for (var j3 = 1; j3 < n; j3++) {
          if (lm[j3]) continue;
          _ax = 0; _ay = 0; _az = 0;
          collidePoint(cur, j3, ch);
          var o3 = 3 * j3;
          push[o3] += _ax; push[o3 + 1] += _ay; push[o3 + 2] += _az;
        }
        solveLengths(ch);
      }
      for (var j4 = 1; j4 < n; j4++) {
        if (lm[j4]) continue;
        var o4 = 3 * j4;
        _ax = 0; _ay = 0; _az = 0;
        collidePoint(cur, j4, ch);
        push[o4] += _ax; push[o4 + 1] += _ay; push[o4 + 2] += _az;
      }
      // 4. contact velocity
      for (var j5 = 1; j5 < n; j5++) {
        var o5 = 3 * j5;
        var pl = Math.sqrt(push[o5] * push[o5] + push[o5 + 1] * push[o5 + 1] + push[o5 + 2] * push[o5 + 2]);
        if (pl <= 1e-7) continue;
        var cn = Math.sqrt(cnorm[o5] * cnorm[o5] + cnorm[o5 + 1] * cnorm[o5 + 1] + cnorm[o5 + 2] * cnorm[o5 + 2]);
        var hx, hy, hz;
        if (cn > 1e-9) { hx = cnorm[o5] / cn; hy = cnorm[o5 + 1] / cn; hz = cnorm[o5 + 2] / cn; }
        else { hx = push[o5] / pl; hy = push[o5 + 1] / pl; hz = push[o5 + 2] / pl; }
        var sx = surface[o5], sy = surface[o5 + 1], sz = surface[o5 + 2];
        var dx5 = cur[o5] - prev[o5] - sx, dy5 = cur[o5 + 1] - prev[o5 + 1] - sy, dz5 = cur[o5 + 2] - prev[o5 + 2] - sz;
        var dn = dx5 * hx + dy5 * hy + dz5 * hz;
        var tgx = dx5 - hx * dn, tgy = dy5 - hy * dn, tgz = dz5 - hz * dn;
        var dtl = Math.sqrt(tgx * tgx + tgy * tgy + tgz * tgz);
        if (dtl > 1e-9) {
          var loss = Math.min(dtl, HAIR_CONTACT_MU * pl);
          var lk = (dtl - loss) / dtl;
          tgx *= lk; tgy *= lk; tgz *= lk;
        }
        var vin = (vel[o5] - sx) * hx + (vel[o5 + 1] - sy) * hy + (vel[o5 + 2] - sz) * hz;
        var dnOut = vin < 0 ? -bounce * vin : Math.min(vin, Math.max(0, dn));
        prev[o5] = cur[o5] - sx - tgx - hx * dnOut;
        prev[o5 + 1] = cur[o5 + 1] - sy - tgy - hy * dnOut;
        prev[o5 + 2] = cur[o5 + 2] - sz - tgz - hz * dnOut;
      }
    }

    function stepAll(h) {
      var cfg = S.cfg;
      var s = Math.max(0, cfg.swing);
      var gravK = cfg.gravity;
      var air = Math.max(0.05, cfg.air);
      var bounceRaw = Math.max(0, cfg.collide * 0.01);
      var bounce = Math.max(0, Math.min(1, 0.3 * bounceRaw * bounceRaw));
      var gAcc = HAIR_G * gravK * S.scale;
      var weight = Math.max(0.1, cfg.weight);
      var ratio = h / HAIR_STEP;
      var keep = Math.exp(-(0.45 + 2.1 * air) * weight * h) * h / (S.lastH || h);
      S.lastH = h;
      var friction = Math.min(0.45, (0.075 + 0.03 * air) * (0.5 + 0.5 * weight));
      var kInt = 1 - Math.pow(1 - friction, ratio);
      var driveScale = 1 / (0.6 + 0.4 * s);
      var maxDisp = HAIR_MAX_STEP * S.scale * ratio;
      var bendFull = 1 - Math.exp(-HAIR_BEND_RATE * h * ratio);
      var bendBase = 1 - Math.exp(-HAIR_BEND_RATE * HAIR_BEND_BASE * h * ratio);
      for (var ci = 0; ci < S.chains.length; ci++) {
        ensureChainProfile(S.chains[ci]);
        S.chains[ci].push.fill(0);
      }
      for (var p = 0; p < S.pairs.length; p++) separateGuides(S.pairs[p], h);
      for (var i = 0; i < S.chains.length; i++) {
        stepChain(S.chains[i], h, gAcc, keep, kInt, driveScale, maxDisp, bounce, bendBase, bendFull);
      }
    }

    function resetAll() {
      for (var i = 0; i < S.chains.length; i++) {
        var ch = S.chains[i];
        ensureChainProfile(ch);
        var n = ch.n, cur = ch.cur, prev = ch.prev, rest = ch.rest;
        for (var j = 0; j < n; j++) restFollowSet(rest, j * 3, cur, prev, j * 3);
        if (!ch.micro) projectChain(ch);
        // Projecting the authored pose out of a shoulder isn't a launch impulse.
        prev.set(cur);
      }
    }

    // q = setFromUnitVectors(from, to) -> globals _qx/_qy/_qz/_qw
    var _qx = 0, _qy = 0, _qz = 0, _qw = 1;
    function quatFromUnit(ax, ay, az, bx, by, bz) {
      var r = ax * bx + ay * by + az * bz + 1;
      if (r < Number.EPSILON) {
        r = 0;
        if (Math.abs(ax) > Math.abs(az)) { _qx = -ay; _qy = ax; _qz = 0; _qw = r; }
        else { _qx = 0; _qy = -az; _qz = ay; _qw = r; }
      } else {
        _qx = ay * bz - az * by;
        _qy = az * bx - ax * bz;
        _qz = ax * by - ay * bx;
        _qw = r;
      }
      var l = Math.sqrt(_qx * _qx + _qy * _qy + _qz * _qz + _qw * _qw);
      if (l > 0) { var inv = 1 / l; _qx *= inv; _qy *= inv; _qz *= inv; _qw *= inv; }
      else { _qx = 0; _qy = 0; _qz = 0; _qw = 1; }
    }

    function buildSnapshot(msg, buf) {
      var total = S.totalJoints;
      if (!buf) {
        buf = [new Float64Array(total * 3), new Float64Array(total * 4)];
      }
      var pts = buf[0], quats = buf[1];
      var pi = 0, qi = 0;
      for (var ci = 0; ci < S.chains.length; ci++) {
        var ch = S.chains[ci];
        var cur = ch.cur;
        pts.set(cur, pi);
        pi += cur.length;
        var x = QX, y = QY, z = QZ, w = QW;
        for (var j = 0; j < ch.n; j++) {
          if (j < ch.m) {
            var o = 3 * j;
            var dx = cur[o + 3] - cur[o], dy = cur[o + 4] - cur[o + 1], dz = cur[o + 5] - cur[o + 2];
            var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (ch.micro || (ch.lockM[j] && ch.lockM[j + 1])) {
              x = QX; y = QY; z = QZ; w = QW;
            } else if (len > 1e-9) {
              transport(ch.segDir, o, dx / len, dy / len, dz / len, x, y, z, w);
              x = _qx; y = _qy; z = _qz; w = _qw;
            }
          }
          quats[qi++] = x; quats[qi++] = y; quats[qi++] = z; quats[qi++] = w;
        }
      }
      return { type: 'snap', seq: msg.seq, start: S.sliceStart, end: S.sliceEnd, pts: pts, quats: quats };
    }

    // Shortest-arc slerp; q and -q describe the same animated pose.
    function blendRotation(ax, ay, az, aw, bx, by, bz, bw, t) {
      var dot = ax * bx + ay * by + az * bz + aw * bw;
      var sign = dot < 0 ? -1 : 1;
      dot = Math.abs(dot);
      var a = 1 - t, b = t;
      if (dot < 0.9995) {
        var angle = Math.acos(dot), invSin = 1 / Math.sin(angle);
        a = Math.sin(a * angle) * invSin;
        b = Math.sin(b * angle) * invSin;
      }
      b *= sign;
      var x = a * ax + b * bx, y = a * ay + b * by;
      var z = a * az + b * bz, w = a * aw + b * bw;
      var inv = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
      _qx = x * inv; _qy = y * inv; _qz = z * inv; _qw = w * inv;
    }

    function samplePose(msg, t) {
      // t is the fraction of the *remaining* motion for this substep.
      HPX += (msg.hpx - HPX) * t;
      HPY += (msg.hpy - HPY) * t;
      HPZ += (msg.hpz - HPZ) * t;
      blendRotation(QX, QY, QZ, QW, msg.qdx, msg.qdy, msg.qdz, msg.qdw, t);
      QX = _qx; QY = _qy; QZ = _qz; QW = _qw;
      var cols = S.cols, src = msg.cols, old = S.oldCols;
      old.set(cols);
      for (var o = 0; o < cols.length; o += COL_STRIDE) {
        for (var k = o; k < o + 6; k++) cols[k] = src[k];
        for (; k < o + 12; k++) cols[k] += (src[k] - cols[k]) * t;
        blendRotation(old[k], old[k + 1], old[k + 2], old[k + 3],
          src[k], src[k + 1], src[k + 2], src[k + 3], t);
        cols[k] = _qx; cols[k + 1] = _qy; cols[k + 2] = _qz; cols[k + 3] = _qw;
        cols[k + 4] = -_qx; cols[k + 5] = -_qy; cols[k + 6] = -_qz; cols[k + 7] = _qw;
        // Conservative bounds reject distant body parts before narrow-phase math.
        var r = cols[o] === 2 ? Math.max(cols[o + 3], cols[o + 4], cols[o + 5]) : cols[o + 2];
        r *= cols[o + 1] ? S.headRad : S.bodyRad;
        for (var axis = 0; axis < 3; axis++) {
          var pa = cols[o + 6 + axis], pb = cols[o] === 1 ? cols[o + 9 + axis] : pa;
          var bi = o / COL_STRIDE * 6 + axis;
          S.bounds[bi] = Math.min(pa, pb) - r;
          S.bounds[bi + 3] = Math.max(pa, pb) + r;
        }
      }
    }

    function handleFrame(msg, buf) {
      ensureCurves(msg.curves);
      S.headRad = msg.headRad;
      S.bodyRad = msg.bodyRad;
      S.cfg = msg.cfg;
      if (!S.initialized || msg.type === 'reset') {
        samplePose(msg, 1);
        S.lastH = 0;
        S.initialized = true;
        resetAll();
      }
      if (msg.type !== 'reset') {
        var dt = msg.dt;
        if (!(dt > 0)) dt = 1 / 60;
        if (dt > 0.05) dt = 0.05;
        var n = Math.max(1, Math.ceil(dt / HAIR_STEP - 1e-6));
        if (n > HAIR_MAX_SUBSTEPS) n = HAIR_MAX_SUBSTEPS;
        var h = dt / n;
        for (var i = 0; i < n; i++) {
          samplePose(msg, 1 / (n - i));
          stepAll(h);
        }
      }
      return buildSnapshot(msg, buf);
    }

    function handleInit(msg) {
      S = {
        chains: [], pairs: [], nCols: msg.nCols | 0, scale: +msg.scale || 1,
        sliceStart: msg.start | 0, sliceEnd: msg.end | 0,
        hx: +msg.headRestP[0], hy: +msg.headRestP[1], hz: +msg.headRestP[2],
        cols: new Float64Array((msg.nCols | 0) * COL_STRIDE),
        oldCols: new Float64Array((msg.nCols | 0) * COL_STRIDE),
        bounds: new Float64Array((msg.nCols | 0) * 6),
        curveDefs: null, curvePreps: {}, curvesSig: null,
        headRad: 1, bodyRad: 1, cfg: null, totalJoints: 0
      };
      HRX = S.hx; HRY = S.hy; HRZ = S.hz;
      for (var ci = 0; ci < msg.chains.length; ci++) {
        var d = msg.chains[ci];
        var n = d.n | 0, m = Math.max(0, n - 1);
        // Init arrays are read-only. Only positions and histories need copies.
        var rest = d.rest;
        S.chains.push({
          n: n, m: m, micro: !!d.micro, system: d.system | 0,
          rest: rest, cur: new Float64Array(rest), prev: new Float64Array(rest),
          push: new Float64Array(n * 3), vel: new Float64Array(n * 3), cnorm: new Float64Array(n * 3),
          segLen: d.segLen, segDir: d.segDir, surface: new Float64Array(n * 3),
          reff: d.reff, skProf: new Float32Array(n), lockM: new Uint8Array(n), profReady: false,
          skNx: new Float64Array(Math.max(1, m)), skNy: new Float64Array(Math.max(1, m)),
          skNz: new Float64Array(Math.max(1, m)), skA: new Float64Array(Math.max(1, m)),
          skB: new Float64Array(Math.max(1, m)), skC: new Float64Array(Math.max(1, m)),
          skX: new Float64Array(Math.max(1, m))
        });
        S.totalJoints += n;
        if (d.bundle == null || d.micro) continue;
        for (var k = ci - 1; k >= 0 && msg.chains[k].bundle === d.bundle; k--) {
          var a = S.chains[k], b = S.chains[ci];
          var gap = new Float64Array(n);
          for (var j = 1; j < n; j++) {
            var o = 3 * j;
            var distance = Math.hypot(a.rest[o] - rest[o], a.rest[o + 1] - rest[o + 1], a.rest[o + 2] - rest[o + 2]);
            gap[j] = Math.min(GUIDE_GAP * S.scale, distance * 0.75);
          }
          S.pairs.push({ a: a, b: b, gap: gap });
        }
      }
    }

    handleInit(init);
    return handleFrame;
  }

  return { create: create, bundleChains: bundleChains, prepCurve: prepCurve, curveEval: curveEval, defaultCurve: HAIR_CURVE_DEFAULT };
})();
