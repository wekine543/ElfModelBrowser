/* One slice of chains per worker. Only the snapshot buffers change owners. */
'use strict';
importScripts('hair-solver.js');

var solve, pool = [];
self.onmessage = function (ev) {
  var msg = ev.data;
  try {
    if (msg.type === 'init') {
      solve = MBHairSolver.create(msg);
      pool.length = 0;
      self.postMessage({ type: 'ready' });
    } else if (msg.type === 'frame' || msg.type === 'reset') {
      var snap = solve(msg, pool.pop());
      self.postMessage(snap, [snap.pts.buffer, snap.quats.buffer]);
    } else if (msg.type === 'recycle' && pool.length < 2) {
      pool.push(msg.bufs);
    }
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e && e.stack ? e.stack : e) });
  }
};
