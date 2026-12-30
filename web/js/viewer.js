(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  var isThumb = params.get('thumb') === '1';
  // Embedded read-only card used by the character graph: hide editing
  // controls while keeping state/motion/POSE viewing.
  var isEmbed = params.get('embed') === '1';
  // 720x900 thumbnails fill their 4:5 card more tightly with a safe margin.
  var THUMB_FIT_MARGIN = 1.08;
  var CAMERA_FULL_FIT = 1.12; // 全身镜头：略小于窗口高度
  var CAMERA_HALF_FIT = 1.06; // 半身镜头：头到上腹部占据窗口
  var thumbProfile = isThumb ? { startMs: Math.round(performance.now()), marks: {} } : null;
  function thumbMark(name) {
    if (thumbProfile) thumbProfile.marks[name] = Math.round(performance.now() - thumbProfile.startMs);
  }
  if (thumbProfile) window.__MB_THUMB_PROFILE = thumbProfile;
  // 720p texture LOD is sufficient for the 720x900 thumbnail (and avoids
  // decoding/uploading full-resolution textures that are downscaled anyway).
  var hasLod = window.__MB_HAS_LOD__ === true;
  window.__MB_DQS = params.get('dqs') !== '0';
  var hairFreeze = params.get('hairfreeze') === '1';
  var hairWorkerAllowed = params.get('hairworker') !== '0';
  // User thread count for hair physics: 0 = auto. Cached in localStorage for
  // the first frames, authoritative value comes from server settings below.
  var hairWorkerSetting = (function () {
    try {
      var v = parseInt(localStorage.getItem('mb_hair_workers') || '0', 10);
      return v >= 1 ? Math.min(64, v) : 0;
    } catch (e) { return 0; }
  })();
  var token = window.__MB_TOKEN__ || params.get('t') || '';
  var pathMatch = location.pathname.match(/^\/view\/([^\/]+)\/?$/);
  var modelId = pathMatch ? decodeURIComponent(pathMatch[1]) : (params.get('id') || '');
  if (isThumb) document.body.classList.add('thumb');
  if (isEmbed) document.body.classList.add('embed');

  var $ = function (id) { return document.getElementById(id); };
  var ID_RX = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

  function showErr(msg) {
    var el = $('err');
    if (!el) return;
    el.textContent = String(msg || '未知错误');
    el.classList.add('show');
  }
  function hideErr() {
    var el = $('err');
    if (el) el.classList.remove('show');
  }

  if (!ID_RX.test(modelId)) {
    showErr('无效的模型地址');
    return;
  }

  // ---- loading veil --------------------------------------------------------
  // 对齐后的缩略图作为半透明遮罩 + 纯色/渐变底色与等待提示，模型首帧渲染后淡出。
  // 仅用于首次进入查看页；页面内切换模型走下面的冻结画面衔接层。
  var loadVeil = null;
  var veilThumb = null;
  var veilRevealed = false;
  var veilGoneTimer = 0;
  var veilFitScale = 1;
  function setVeilThumb(id) {
    if (!veilThumb) return;
    veilFitScale = 1;
    veilThumb.classList.remove('in');
    veilThumb.style.display = '';
    veilThumb.style.transform = 'translate(-50%, -50%) scale(1.045)';
    veilThumb.src = '/api/models/' + encodeURIComponent(id) + '/thumb?t=' + encodeURIComponent(token) +
      '&r=' + Date.now();
  }
  if (!isThumb) {
    loadVeil = $('loadVeil');
    veilThumb = $('loadThumb');
    var hideVeilImgs = function () {
      if (veilThumb) veilThumb.style.display = 'none';
    };
    if (veilThumb) {
      veilThumb.addEventListener('load', function () {
        veilThumb.classList.add('in');
        veilThumb.style.transform = 'translate(-50%, -50%) scale(' + (veilFitScale || 1) + ')';
      });
      veilThumb.addEventListener('error', hideVeilImgs);
      setVeilThumb(modelId);
    }
  }
  function veilProgress(pct, label) {
    if (isThumb) return;
    var text = $('loadText');
    var barWrap = $('loadBarWrap');
    var bar = $('loadBar');
    if (text && label) text.textContent = label;
    if (pct != null && barWrap && bar) {
      barWrap.classList.add('on');
      bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
    }
  }
  function veilAlignScale(size) {
    if (!veilThumb || !veilThumb.naturalWidth) return 1;
    var tanH = Math.tan(camera.fov * Math.PI / 360);
    var aThumb = veilThumb.naturalWidth / Math.max(1, veilThumb.naturalHeight);
    var aView = window.innerWidth / Math.max(1, window.innerHeight);
    var dy = (size.y * 0.5) / tanH;
    var dxThumb = (size.x * 0.5) / tanH / aThumb;
    var dxView = (size.x * 0.5) / tanH / aView;
    var dThumb = Math.max(dy, dxThumb * THUMB_FIT_MARGIN) * THUMB_FIT_MARGIN;
    var dView = Math.max(dy, dxView) * CAMERA_FULL_FIT;
    return (dThumb > 0 && dView > 0) ? dThumb / dView : 1;
  }
  function revealVeil() {
    if (isThumb || veilRevealed) return;
    veilRevealed = true;
    controls.enabled = true;
    if (window.__MB_SWITCH && !window.__MB_SWITCH.revealedMs) {
      window.__MB_SWITCH.revealedMs = Math.round(performance.now() - window.__MB_SWITCH.startMs);
    }
    if (lodUpgrade) scheduleLodSwap();
    if (freezeActive) { revealSwitchFreeze(); return; }
    if (!loadVeil) return;
    loadVeil.classList.add('reveal');
    if (veilGoneTimer) clearTimeout(veilGoneTimer);
    veilGoneTimer = setTimeout(function () {
      veilGoneTimer = 0;
      if (!loadVeil) return;
      // Hide the node completely so the transparent overlay does not sit over the canvas.
      loadVeil.classList.remove('reveal');
      loadVeil.classList.add('gone');
    }, 720);
  }
  function applyVeilBackground(color) {
    if (isThumb) return;
    var v = $('loadVeil');
    if (!v) return;
    // Same priority as the viewer: model colour > global default > builtin gradient.
    if (color) {
      v.style.setProperty('--lv-bg', color);
      v.classList.add('has-bg');
    } else {
      v.style.removeProperty('--lv-bg');
      v.classList.remove('has-bg');
    }
  }

  // ---- in-page model switch bridge -----------------------------------------
  // 切换模型时旧模型立即释放，先把当前画面冻结成覆盖层，底部显示细进度条；
  // 新模型首帧渲染后整层淡出，避免用缩略图遮罩和空屏衔接。
  var freezeActive = false;
  var freezeGoneTimer = 0;
  function freezeSnapshot() {
    var fc = $('freezeCanvas');
    var src = renderer && renderer.domElement;
    if (!fc || !src || !src.width || !src.height) return false;
    fc.width = src.width;
    fc.height = src.height;
    try {
      var cx = fc.getContext('2d');
      cx.clearRect(0, 0, fc.width, fc.height);
      cx.drawImage(src, 0, 0);
      return true;
    } catch (e) { return false; }
  }
  function freezeProgress(pct, label) {
    if (isThumb) return;
    var nm = $('sfName'), pctEl = $('sfPct'), bar = $('sfBar');
    if (nm && label) nm.textContent = label;
    if (pct != null && bar) {
      var v = Math.max(0, Math.min(100, pct));
      bar.style.width = v + '%';
      if (pctEl) pctEl.textContent = Math.round(v) + '%';
    }
  }
  function armSwitchFreeze(label) {
    if (isThumb) return;
    veilRevealed = false;
    if (loadVeil) {
      if (veilGoneTimer) { clearTimeout(veilGoneTimer); veilGoneTimer = 0; }
      loadVeil.classList.remove('reveal');
      loadVeil.classList.add('gone');
    }
    var fz = $('switchFreeze');
    if (!fz) return;
    if (!freezeActive) {
      // Copy the outgoing page background so the frozen frame is opaque and
      // covers the panels/toasts that are being rebuilt underneath.
      var bg = '';
      try { bg = window.getComputedStyle(document.body).background; } catch (e) { bg = ''; }
      fz.style.background = bg || '#12151b';
      freezeSnapshot();
      freezeActive = true;
    }
    if (freezeGoneTimer) { clearTimeout(freezeGoneTimer); freezeGoneTimer = 0; }
    fz.classList.remove('out');
    fz.hidden = false;
    freezeProgress(0, label || '正在切换模型…');
  }
  function revealSwitchFreeze() {
    if (!freezeActive) return;
    freezeActive = false;
    var fz = $('switchFreeze');
    if (!fz) return;
    fz.classList.add('out');
    if (freezeGoneTimer) clearTimeout(freezeGoneTimer);
    freezeGoneTimer = setTimeout(function () {
      freezeGoneTimer = 0;
      if (fz.classList.contains('out')) fz.hidden = true;
      var fc = $('freezeCanvas');
      if (fc) { fc.width = 0; fc.height = 0; }
    }, 380);
  }

  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'X-MB-Token': token }, opts.headers || {});
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        if (!r.ok) {
          var e = new Error((j && j.error) || ('HTTP ' + r.status));
          e.status = r.status;
          throw e;
        }
        return j;
      });
    });
  }

  // ---- viewer UI state: hidden materials, saved visibility states, panel fold
  // Stored next to the model on disk (models/<id>/viewer.json) because the
  // page origin (127.0.0.1:<random port>) changes on every launch, so browser
  // localStorage would lose the states on restart. localStorage stays as an
  // in-run cache / fallback when the server cannot be reached.
  var UI_KEY = 'mb_viewer_cfg_v1';
  var viewerCfg = { hidden: {}, collapsed: false, states: {} };
  try {
    var savedUi = JSON.parse(localStorage.getItem(UI_KEY) || 'null');
    if (savedUi && typeof savedUi === 'object') {
      if (savedUi.hidden && typeof savedUi.hidden === 'object') viewerCfg.hidden = savedUi.hidden;
      if (savedUi.states && typeof savedUi.states === 'object') viewerCfg.states = savedUi.states;
      viewerCfg.collapsed = !!savedUi.collapsed;
    }
  } catch (e) { /* storage blocked */ }
  var saveTimer = 0;
  function flushViewerCfg() {
    saveTimer = 0;
    try { localStorage.setItem(UI_KEY, JSON.stringify(viewerCfg)); } catch (e) { /* ignore */ }
    if (isThumb || isEmbed) return;
    var payload = {
      hidden: [],
      states: (viewerCfg.states && viewerCfg.states[modelId]) || [],
      collapsed: !!viewerCfg.collapsed,
      initialPoseId: initialPoseId || ''
    };
    if (hairSystem) payload.hair = hairCfg;
    api('/api/models/' + encodeURIComponent(modelId) + '/viewer-state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(function () { /* keep the localStorage copy */ });
  }
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushViewerCfg, 250);
  }
  window.addEventListener('pagehide', function () {
    if (saveTimer) {
      clearTimeout(saveTimer);
      flushViewerCfg();
    }
  });

  // ---- renderer / scene ---------------------------------------------------
  var renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: $('c'), antialias: true, alpha: true, preserveDrawingBuffer: true });
  } catch (e) {
    showErr('WebGL 不可用：' + e.message);
    return;
  }
  renderer.setPixelRatio(isThumb ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.94;

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(30, 1, 0.005, 200);
  camera.position.set(0, 1, 3.2);

  var controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.85;
  controls.zoomSpeed = 0.9;
  controls.panSpeed = 0.8;
  controls.autoRotateSpeed = 1.2;
  controls.screenSpacePanning = true;
  controls.enabled = false; // enabled once the loading veil is revealed

  // ---- soft studio environment (procedural equirect) ----------------------
  function buildEnvironment() {
    var c = document.createElement('canvas');
    c.width = 1024; c.height = 512;
    var g = c.getContext('2d');
    var grd = g.createLinearGradient(0, 0, 0, 512);
    grd.addColorStop(0.00, '#3f4860');
    grd.addColorStop(0.36, '#7d8698');
    grd.addColorStop(0.49, '#d9d2c8');
    grd.addColorStop(0.54, '#6d7079');
    grd.addColorStop(0.72, '#4a4e58');
    grd.addColorStop(1.00, '#1f2228');
    g.fillStyle = grd; g.fillRect(0, 0, 1024, 512);
    function blob(x, y, rx, ry, a) {
      var rg = g.createRadialGradient(x, y, 0, x, y, rx);
      rg.addColorStop(0, 'rgba(255,255,255,' + a + ')');
      rg.addColorStop(0.55, 'rgba(255,255,255,' + (a * 0.55) + ')');
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      g.save(); g.translate(x, y); g.scale(1, ry / rx); g.translate(-x, -y);
      g.fillStyle = rg; g.beginPath(); g.arc(x, y, rx, 0, Math.PI * 2); g.fill(); g.restore();
    }
    blob(250, 120, 190, 105, 0.95);   // key softbox, front-left-high
    blob(520, 150, 220, 70, 0.45);    // top strip
    blob(800, 170, 130, 95, 0.55);    // fill, front-right
    blob(640, 120, 90, 70, 0.5);      // rim behind-right
    var tex = new THREE.CanvasTexture(c);
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.encoding = THREE.sRGBEncoding;
    var pm = new THREE.PMREMGenerator(renderer);
    var env = pm.fromEquirectangular(tex).texture;
    pm.dispose();
    tex.dispose();
    return env;
  }
  // PMREM environment is built on demand once the model request has started,
  // so its setup overlaps the GLB download instead of delaying it.
  var envBuilt = false;
  function ensureEnvironment() {
    if (envBuilt) return;
    envBuilt = true;
    scene.environment = buildEnvironment();
  }

  // ---- four-point studio rig: key + fill + back rim + top ----------------
  var keyLight = new THREE.DirectionalLight(0xfff0dc, 2.05);
  keyLight.position.set(2.4, 3.6, 3.2);
  scene.add(keyLight);

  var fillLight = new THREE.DirectionalLight(0xb9d0ff, 0.52);
  fillLight.position.set(-3.2, 1.2, 2.6);
  scene.add(fillLight);

  var rimLight = new THREE.DirectionalLight(0xd8e5ff, 1.65);
  rimLight.position.set(-1.9, 2.9, -3.3);
  scene.add(rimLight);

  var kickLight = new THREE.DirectionalLight(0xffe6cc, 0.7);
  kickLight.position.set(2.8, 1.9, -2.7);
  scene.add(kickLight);

  var topLight = new THREE.DirectionalLight(0xfff7ec, 0.72);
  topLight.position.set(0.3, 5.0, -0.5);
  scene.add(topLight);

  var hemiBase = 0.26;
  var hemiLight = new THREE.HemisphereLight(0xd2e0f7, 0x2a2724, hemiBase);
  scene.add(hemiLight);
  var envIntensity = 0.5;
  var ambientMult = 1;

  var lightRig = [
    { id: 'key', name: '主光', lights: [keyLight], base: [2.05], baseColor: [0xfff0dc] },
    { id: 'fill', name: '补光', lights: [fillLight], base: [0.52], baseColor: [0xb9d0ff] },
    { id: 'rim', name: '轮廓光', lights: [rimLight, kickLight], base: [1.65, 0.7], baseColor: [0xd8e5ff, 0xffe6cc] },
    { id: 'top', name: '顶光', lights: [topLight], base: [0.72], baseColor: [0xfff7ec] }
  ];

  // Matches the server-side builtin preset (LightingStore.CreateBuiltin).
  var BUILTIN = {
    version: 1,
    ambient: 1,
    exposure: 0.94,
    lights: [
      { id: 'key', m: 1, c: '#fff0dc' },
      { id: 'fill', m: 1, c: '#b9d0ff' },
      { id: 'rim', m: 1, c: '#d8e5ff' },
      { id: 'top', m: 1, c: '#fff7ec' }
    ]
  };

  function cloneCfg(c) {
    c = c || BUILTIN;
    return {
      version: 1,
      ambient: c.ambient,
      exposure: c.exposure,
      lights: (c.lights || []).map(function (l) { return { id: l.id, m: l.m, c: l.c }; })
    };
  }
  function round2(v) { return Math.round(v * 100) / 100; }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function findLight(cfg, id) {
    var lights = (cfg && cfg.lights) || [];
    for (var i = 0; i < lights.length; i++) if (lights[i].id === id) return lights[i];
    return null;
  }
  function defaultColorHex(g) { return '#' + new THREE.Color(g.baseColor[0]).getHexString(); }

  function applyGroupIntensity(g, m) {
    m = clamp(m, 0, 3);
    for (var i = 0; i < g.lights.length; i++) g.lights[i].intensity = g.base[i] * m;
  }
  // A rim colour equal to the default means "not customised": the two rim
  // lights keep their distinct cool / warm colours.
  function applyGroupColor(g, hex) {
    var def = defaultColorHex(g);
    if (g.id === 'rim' && String(hex).toLowerCase() === def.toLowerCase()) {
      for (var i = 0; i < g.lights.length; i++) g.lights[i].color.setHex(g.baseColor[i]);
    } else {
      for (var j = 0; j < g.lights.length; j++) g.lights[j].color.set(hex);
    }
  }

  var model = null;

  // ---- animation controls (old-format body motion embedded in GLB, plus
  //      Timeline motions retargeted from other old-format CUA models) -------
  var animClips = null;
  var animLabels = [];
  var animBgms = [];
  var animMotionIds = [];
  var bgmAudio = null;
  var bgmUrl = '';
  var bgmBlocked = false;
  var bgmGestureBound = false;
  var animMixer = null;
  var animAction = null;
  var animClipIndex = -1;
  var animPlaying = false;
  var animSeeking = false;
  var animPointerSeeking = false;
  var animSeekHoldTimer = 0;
  var animProgressPaintAt = 0;
  var rigState = null;
  var elbowState = null;
  var twistState = null;
  var extMotions = null;
  var extMotionCache = {};
  var extMotionPending = false;
  var extPoses = null;
  var extPosePending = false;
  var posePayloadCache = {};
  var initialPoseId = '';
  var appliedPoseId = '';
  var poseCaptureBusy = false;
  var pendingInitialPoseId = '';
  var poseInitialBusy = false;

  var MOTION_CENTER = { hip: 1, pelvis: 1, abdomen: 1, abdomen2: 1, chest: 1, neck: 1, head: 1 };
  var MOTION_LIMB = {
    Collar: 1, Shldr: 1, ForeArm: 1, Hand: 1, Thigh: 1, Shin: 1, Foot: 1, Toe: 1,
    Thumb1: 1, Thumb2: 1, Thumb3: 1, Index1: 1, Index2: 1, Index3: 1,
    Mid1: 1, Mid2: 1, Mid3: 1, Ring1: 1, Ring2: 1, Ring3: 1,
    Pinky1: 1, Pinky2: 1, Pinky3: 1, Carpal1: 1, Carpal2: 1,
    BigToe: 1, SmallToe1: 1, SmallToe2: 1, SmallToe3: 1, SmallToe4: 1
  };
  function motionBoneRecorded(name) {
    return !!MOTION_CENTER[name] ||
      (name.length > 1 && (name.charAt(0) === 'l' || name.charAt(0) === 'r') &&
        !!MOTION_LIMB[name.slice(1)]);
  }

  // ---- hair physics: ragdoll-style particle chains ----
  // The GLB exporter parents short bone chains to the head (node names
  // hairNN_cXX_bY, rest joints in nodes[0].extras.mbHair) and skins the hair
  // ribbons to the two nearest joints along each chain. Each chain is a
  // ragdoll joint chain: a root-pinned string of point masses integrated
  // with Verlet (gravity + air drag + inertia inherited from the head), held
  // together by exact segment-length constraints (no stretching), with an
  // optional angular joint drive toward the authored rest direction scaled by
  // the stiffness sliders (0 = no drive at all, the lock hangs freely) and
  // pushed out of the body colliders. All tuning is saved per model in
  // viewer.json (hair field).
  var hairSystem = null;
  var hairDriver = null;
  var hairWorkerState = null;
  var hairColsBuf = null;
  var hairPhysicsOn = true;
  var HAIR_STEP = 1 / 120;
  var HAIR_MAX_SUBSTEPS = 4;
  var HAIR_HANG_INIT_DOWN = 0.55;
  var HAIR_ROOT_INIT_SEGS = 2;
  var HAIR_SKIN = 0.002;
  var HAIR_AIR_DRAG = 1.4;
  var HAIR_G = 9.81;
  var HAIR_ANG_RATE = 22;      // joint drive rate (1/s) at full stiffness
  var HAIR_SOLVER_ITERS = 3;
  var HAIR_MAX_STEP = 0.12;    // max particle displacement per substep (m)
  var HAIR_CONTACT_MU = 0.55;  // Coulomb friction between hair and body/clothes
  var HAIR_BEND_RATE = 32;     // Cosserat-rod-like curvature stiffness rate (1/s)
  var HAIR_BEND_BASE = 0.06;   // weak permanent bending memory (keeps free locks from ringing/knotting)
  var HAIR_KINK_ANGLE = 0.55;  // local bend angle (rad) above which a sharp kink is resisted
  var HAIR_KINK_RANGE = 0.45;  // extra angle (rad) to reach full anti-kink strength
  // Per-hair-material stiffness profile along the length: 5 control points
  // at root, 25%, 50%, 75%, tip (percent). Curves are stored per hair system
  // (`hairCfg.curves["0"]`, ["1"], ...) and edited from each hair material's
  // own "调" panel. PCHIP interpolation: smooth, never overshoots, sampled
  // uniformly along chain arc length.
  var HAIR_CURVE_N = 5;
  var HAIR_CURVE_DEFAULT = [12, 8.5, 5, 2.5, 0];
  var HAIR_DEFAULTS = { gravity: 1.0, weight: 1.0, air: 1.0, swing: 1.0, collide: 0, headRadius: 1.0, bodyRadius: 1.0 };
  var hairCfg = { gravity: 1.0, weight: 1.0, air: 1.0, swing: 1.0, collide: 0, headRadius: 1.0, bodyRadius: 1.0, curves: {} };
  var hairCurveEditors = [];
  // Slider upper bounds are not fixed: each slider has an x2 button that
  // doubles its adjustable range upper bound on demand (persisted viewer-side).
  var HAIR_SLIDER_MAX_DEF = { gravity: 3, weight: 3, air: 4, collide: 100, swing: 2, headRadius: 2, bodyRadius: 2 };
  var hairSliderMax = (function () {
    var out = {};
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem('mb_hair_slider_max') || 'null'); } catch (e) { saved = null; }
    Object.keys(HAIR_SLIDER_MAX_DEF).forEach(function (k) {
      var d = HAIR_SLIDER_MAX_DEF[k];
      var v = saved && typeof saved[k] === 'number' ? saved[k] : NaN;
      if (isFinite(v) && v >= d) v = Math.min(1e9, v); else v = d;
      // migrate the previous single-slider weight preference if present
      if (k === 'weight') {
        try {
          var oldW = parseFloat(localStorage.getItem('mb_hair_weight_max'));
          if (!saved && isFinite(oldW) && oldW > v) v = Math.min(1e9, oldW);
        } catch (e2) { /* ignore */ }
      }
      out[k] = v;
    });
    return out;
  })();
  var HAIR_SLIDER_UI = [
    ['gravity', 'hpGravity', 'hpGravityX2', 'hpGravityVal', '重力'],
    ['weight', 'hpWeight', 'hpWeightX2', 'hpWeightVal', '重量'],
    ['air', 'hpAir', 'hpAirX2', 'hpAirVal', '空气阻力'],
    ['collide', 'hpCollide', 'hpCollideX2', 'hpCollideVal', '碰撞反弹'],
    ['swing', 'hpSwing', 'hpSwingX2', 'hpSwingVal', '刘海摆幅'],
    ['headRadius', 'hpHeadRadius', 'hpHeadRadiusX2', 'hpHeadRadiusVal', '头部碰撞半径'],
    ['bodyRadius', 'hpBodyRadius', 'hpBodyRadiusX2', 'hpBodyRadiusVal', '身体碰撞半径']
  ];
  function hairHardwareConcurrency() {
    return (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  }
  function hairAutoWorkerCount() {
    return Math.min(6, Math.max(2, Math.round(hairHardwareConcurrency() / 2)));
  }
  function hairWorkerCount() {
    var fromUrl = parseInt(params.get('hairworkers') || '', 10);
    if (fromUrl >= 1) return fromUrl;
    if (hairWorkerSetting >= 1) return hairWorkerSetting;
    return hairAutoWorkerCount();
  }
  function syncHairWorkerUi() {
    var sel = $('hpWorkers');
    if (!sel) return;
    var maxW = Math.min(32, Math.max(8, hairHardwareConcurrency(), hairWorkerSetting));
    if (sel.options.length !== maxW + 1) {
      var html = '<option value="0">自动（' + hairAutoWorkerCount() + ' 线程）</option>';
      for (var i = 1; i <= maxW; i++) html += '<option value="' + i + '">' + i + ' 线程</option>';
      sel.innerHTML = html;
    }
    sel.value = String(hairWorkerSetting);
    if (sel.selectedIndex < 0) sel.selectedIndex = 0;
  }
  var _hv1 = new THREE.Vector3();
  var _hv2 = new THREE.Vector3();
  var _hv3 = new THREE.Vector3();
  var _hv4 = new THREE.Vector3();
  var _hv5 = new THREE.Vector3();
  var _hc1 = new THREE.Vector3();
  var _hSdfPush = new THREE.Vector3();
  var _hPre = new THREE.Vector3();
  var _hqc = new THREE.Quaternion();
  var _hq1 = new THREE.Quaternion();
  var _hq2 = new THREE.Quaternion();
  var _hqW = new THREE.Quaternion();
  var _hsQ = new THREE.Quaternion();

  function hairClamp(v, lo, hi, fb) {
    v = parseFloat(v);
    if (!isFinite(v)) v = fb;
    return Math.max(lo, Math.min(hi, v));
  }

  // Stiffness curve for one hair system (lazy default).
  function hairCurveOf(sys) {
    var key = String(sys);
    var arr = hairCfg.curves[key];
    if (!Array.isArray(arr) || arr.length !== HAIR_CURVE_N) {
      arr = HAIR_CURVE_DEFAULT.slice();
      hairCfg.curves[key] = arr;
    }
    return arr;
  }

  // Monotone cubic Hermite (PCHIP) coefficients for a 5-point stiffness
  // curve. 100% is full rigidity.
  function hairCurvePrep(vals) {
    var n = HAIR_CURVE_N, h = 1 / (n - 1);
    var v = [], d = [], m = [];
    for (var i = 0; i < n; i++) v.push(Math.max(0, Math.min(1, (parseFloat(vals[i]) || 0) * 0.01)));
    for (var i2 = 0; i2 < n - 1; i2++) d.push((v[i2 + 1] - v[i2]) / h);
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (var i3 = 1; i3 < n - 1; i3++) {
      if (d[i3 - 1] * d[i3] <= 0) m[i3] = 0;
      else m[i3] = 2 * d[i3 - 1] * d[i3] / (d[i3 - 1] + d[i3]);
    }
    return { v: v, m: m, h: h };
  }
  function hairCurveEval(prep, u) {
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
  // Per-chain stiffness profile + hard-lock mask: joints whose curve value
  // reaches 100% (and the pinned root) are treated as truly rigid -- zero
  // inverse mass in the length solver, zero bending weight, no gravity /
  // inertia integration and no collision push. A plateau at 100% near the
  // root therefore stays exactly in the authored pose rotated with the head,
  // completely unaffected by the physics of the lower (softer) segments.
  function hairLockMask(ch, curvePrep) {
    var n = ch.rest.length;
    if (!ch.lockM || ch.lockM.length !== n) {
      ch.lockM = new Uint8Array(n);
      ch.skProf = new Float32Array(n);
    }
    var lm = ch.lockM, sp = ch.skProf;
    lm[0] = 1;
    sp[0] = 1;
    for (var j = 1; j < n; j++) {
      var sk = hairCurveEval(curvePrep, j / (n - 1));
      sp[j] = sk;
      lm[j] = sk >= 0.999 ? 1 : 0;
    }
    return lm;
  }
  // Joint-drive strength for this substep. For 0..80% it is the usual
  // exponential spring (1 - exp(-RATE*k*h)). Above 80% the remaining
  // compliance is smoothly driven to zero with a double smoothstep, so the
  // approach to full rigidity is continuous: 95% is already very stiff and
  // 99% is practically rigid (tiny residual), instead of jumping abruptly
  // between 99% (soft spring) and 100% (hard lock).
  function hairDriveAlpha(k, h) {
    if (k <= 0) return 0;
    var base = 1 - Math.exp(-HAIR_ANG_RATE * k * h);
    if (k <= 0.8) return base;
    var t = (k - 0.8) / 0.2;
    if (t > 1) t = 1;
    var e = t * t * (3 - 2 * t);
    var e2 = e * e * (3 - 2 * e);
    return 1 - (1 - base) * (1 - e2);
  }
  function hairCurveFmt(v) {
    v = Math.round(v * 10) / 10;
    return (Math.abs(v - Math.round(v)) < 1e-6) ? String(Math.round(v)) : v.toFixed(1);
  }
  function hairCurveTextFor(vals) {
    var parts = [];
    for (var i = 0; i < HAIR_CURVE_N; i++) parts.push(hairCurveFmt(vals[i]));
    return parts.join(' / ') + ' %';
  }
  function drawHairCurveCanvas(cv, vals, dragIdx) {
    if (!cv || !cv.getContext) return;
    var cssW = cv.clientWidth || 240, cssH = cv.clientHeight || 120;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var bw = Math.max(1, Math.round(cssW * dpr)), bh = Math.max(1, Math.round(cssH * dpr));
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    var padL = 10, padR = 10, padT = 20, padB = 10;
    var w = cssW - padL - padR, h = cssH - padT - padB;
    if (w < 10 || h < 10) return;
    ctx.strokeStyle = 'rgba(140,165,205,.14)';
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var x = padL + w * g / 4;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + h); ctx.stroke();
    }
    for (var gy = 0; gy <= 4; gy++) {
      var y = padT + h * gy / 4;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + w, y); ctx.stroke();
    }
    var prep = hairCurvePrep(vals), N = 72;
    ctx.beginPath();
    for (var i = 0; i <= N; i++) {
      var u = i / N, val = hairCurveEval(prep, u);
      var px = padL + w * u, py = padT + h * (1 - val);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#6ea8ff';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.lineTo(padL + w, padT + h); ctx.lineTo(padL, padT + h); ctx.closePath();
    ctx.fillStyle = 'rgba(110,168,255,.12)';
    ctx.fill();
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    for (var k = 0; k < HAIR_CURVE_N; k++) {
      var kx = padL + w * k / 4;
      var kv = Math.max(0, Math.min(1, (parseFloat(vals[k]) || 0) / 100));
      var ky = padT + h * (1 - kv);
      ctx.beginPath();
      ctx.arc(kx, ky, dragIdx === k ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = dragIdx === k ? '#ffffff' : '#8fc0ff';
      ctx.fill();
      ctx.strokeStyle = '#22314d';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      var lx = Math.max(16, Math.min(cssW - 16, kx));
      var ly = Math.max(11, ky - 9);
      ctx.fillStyle = '#cfe0ff';
      ctx.fillText(hairCurveFmt(vals[k]) + '%', lx, ly);
    }
  }
  function refreshHairCurveEditors() {
    for (var i = 0; i < hairCurveEditors.length; i++) {
      var ed = hairCurveEditors[i];
      var vals = hairCurveOf(ed.sys);
      if (ed.val) ed.val.textContent = hairCurveTextFor(vals);
      drawHairCurveCanvas(ed.cv, vals, ed.drag);
    }
  }
  // Build a 5-point stiffness curve editor block for one hair material /
  // hair system (inserted into that material's "调" panel).
  function createHairCurveBlock(sys) {
    var wrap = document.createElement('div');
    wrap.className = 'mp-curve';
    var head = document.createElement('div');
    head.className = 'mp-curve-head';
    var lb = document.createElement('span');
    lb.textContent = '刚性曲线';
    lb.title = '该头发材质沿长度（发根→25%→50%→75%→发尾）的刚性曲线，拖动 5 个控制点调整；点间平滑单调插值，100% 为硬锁定';
    var val = document.createElement('span');
    val.className = 'mp-curve-val';
    head.appendChild(lb); head.appendChild(val);
    var cv = document.createElement('canvas');
    cv.className = 'mp-curve-canvas';
    cv.height = 120;
    cv.title = '拖动控制点（从左到右：发根、25%、50%、75%、发尾）调整该头发材质的刚性；向上更硬，向下更软';
    var axis = document.createElement('div');
    axis.className = 'mp-curve-axis';
    ['发根', '25%', '50%', '75%', '发尾'].forEach(function (t) {
      var sp = document.createElement('span');
      sp.textContent = t;
      axis.appendChild(sp);
    });
    wrap.appendChild(head); wrap.appendChild(cv); wrap.appendChild(axis);
    var editor = { sys: sys, cv: cv, val: val, drag: -1 };
    function posOf(ev) {
      var r = cv.getBoundingClientRect();
      var padL = 10, padR = 10, padT = 20, padB = 10;
      return {
        fx: (ev.clientX - r.left - padL) / Math.max(1, r.width - padL - padR),
        fy: (ev.clientY - r.top - padT) / Math.max(1, r.height - padT - padB)
      };
    }
    function apply(ev) {
      if (editor.drag < 0) return;
      var pos = posOf(ev);
      var v = (1 - Math.max(0, Math.min(1, pos.fy))) * 100;
      v = Math.round(v * 5) / 5; // 0.2% steps
      var vals = hairCurveOf(sys);
      vals[editor.drag] = Math.max(0, Math.min(100, v));
      refreshHairCurveEditors();
      scheduleSave();
    }
    cv.addEventListener('pointerdown', function (ev) {
      var p = posOf(ev);
      if (p.fx < -0.08 || p.fx > 1.08) return;
      var best = 0, bd = 1e9;
      for (var k = 0; k < HAIR_CURVE_N; k++) {
        var d = Math.abs(p.fx - k / 4);
        if (d < bd) { bd = d; best = k; }
      }
      editor.drag = best;
      try { cv.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      ev.preventDefault();
      apply(ev);
    });
    cv.addEventListener('pointermove', function (ev) {
      if (editor.drag < 0) return;
      ev.preventDefault();
      apply(ev);
    });
    function end(ev) {
      if (editor.drag < 0) return;
      editor.drag = -1;
      try { cv.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      refreshHairCurveEditors();
    }
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    hairCurveEditors.push(editor);
    return wrap;
  }

  // Reflect hairCfg into the sliders, value labels and per-slider range.
  function syncHairCfgUi() {
    var pct = { collide: 1 };
    for (var i = 0; i < HAIR_SLIDER_UI.length; i++) {
      var d = HAIR_SLIDER_UI[i], key = d[0];
      var inp = $(d[1]), lab = $(d[3]), v = hairCfg[key], mx = hairSliderMax[key];
      if (inp) { inp.max = String(mx); inp.value = String(v); }
      if (lab) lab.textContent = pct[key] ? (Math.round(v) + '%') : (v.toFixed(2) + '×');
      var xb = $(d[2]);
      if (xb) xb.title = '把' + d[4] + '可调上限乘 2（当前上限 ' + (Math.round(mx * 100) / 100) + (pct[key] ? '%' : '×') + '）';
    }
    refreshHairCurveEditors();
  }

  function normalizeHairCfg(src) {
    src = src || {};
    hairCfg.gravity = hairClamp(src.gravity, 0, hairSliderMax.gravity, 1.0);
    hairCfg.weight = hairClamp(src.weight, 0.1, hairSliderMax.weight, 1.0);
    hairCfg.air = hairClamp(src.air, 0, hairSliderMax.air, 1.0);
    hairCfg.swing = hairClamp(src.swing, 0, hairSliderMax.swing, 1.0);
    hairCfg.collide = hairClamp(src.collide, 0, hairSliderMax.collide, 0);
    hairCfg.headRadius = hairClamp(src.headRadius, 0.2, hairSliderMax.headRadius, 1.0);
    hairCfg.bodyRadius = hairClamp(src.bodyRadius, 0.2, hairSliderMax.bodyRadius, 1.0);
    // Per hair-material curves (keyed by hair system index). Missing entries
    // fall back to HAIR_CURVE_DEFAULT via hairCurveOf().
    var curves = {};
    if (src.curves && typeof src.curves === 'object' && !Array.isArray(src.curves)) {
      Object.keys(src.curves).forEach(function (k) {
        var arr = src.curves[k];
        if (!Array.isArray(arr) || arr.length !== HAIR_CURVE_N) return;
        var out = [];
        for (var ci = 0; ci < HAIR_CURVE_N; ci++) {
          out.push(hairClamp(arr[ci], 0, 100, HAIR_CURVE_DEFAULT[ci]));
        }
        curves[String(k)] = out;
      });
    }
    hairCfg.curves = curves;
  }

  function hairBoneRecord(o) {
    return {
      obj: o, restP: o.position.clone(), restQ: o.quaternion.clone(),
      dq: new THREE.Quaternion(), invDq: new THREE.Quaternion()
    };
  }

  function clearHairSystem() {
    stopHairWorkers();
    hairDriver = null;
    hairColsBuf = null;
    hairSystem = null;
    hairCurveEditors = [];
    if ($('hpRow')) $('hpRow').hidden = true;
  }

  // ---- body signed-distance fields (fitted to real body mesh) -----------
  // The torso/shoulders/hips hulls are baked from the actual clothed body
  // mesh into a small voxel SDF (1.2% of body scale voxels). Hair collides
  // against the real shoulder / chest / hip silhouette, so strands wrap
  // around the shoulder and drape down instead of being shoved around by a
  // fat generic capsule or wedged by per-joint rest-clearance hacks.
  function hairPtTriDist2(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
    var abx = bx - ax, aby = by - ay, abz = bz - az;
    var acx = cx - ax, acy = cy - ay, acz = cz - az;
    var apx = px - ax, apy = py - ay, apz = pz - az;
    var d1 = abx * apx + aby * apy + abz * apz;
    var d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
    var bpx = px - bx, bpy = py - by, bpz = pz - bz;
    var d3 = abx * bpx + aby * bpy + abz * bpz;
    var d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;
    var vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      var v = d1 / (d1 - d3);
      var qx = apx - v * abx, qy = apy - v * aby, qz = apz - v * abz;
      return qx * qx + qy * qy + qz * qz;
    }
    var cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    var d5 = abx * cpx + aby * cpy + abz * cpz;
    var d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;
    var vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      var w = d2 / (d2 - d6);
      var qx2 = apx - w * acx, qy2 = apy - w * acy, qz2 = apz - w * acz;
      return qx2 * qx2 + qy2 * qy2 + qz2 * qz2;
    }
    var va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      var w2 = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      var qx3 = bpx - w2 * (bpx - cpx), qy3 = bpy - w2 * (bpy - cpy), qz3 = bpz - w2 * (bpz - cpz);
      return qx3 * qx3 + qy3 * qy3 + qz3 * qz3;
    }
    var denom = 1 / (va + vb + vc);
    var v2 = vb * denom, w3 = vc * denom;
    var qx4 = apx - v2 * abx - w3 * acx;
    var qy4 = apy - v2 * aby - w3 * acy;
    var qz4 = apz - v2 * abz - w3 * acz;
    return qx4 * qx4 + qy4 * qy4 + qz4 * qz4;
  }

  function hairEdt1d(n, f, out, v, z) {
    var k = 0;
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
    for (var q = 1; q < n; q++) {
      var s;
      while (true) {
        var p0 = v[k];
        s = ((f[q] + q * q) - (f[p0] + p0 * p0)) / (2 * q - 2 * p0);
        if (s <= z[k] && k > 0) k--; else break;
      }
      if (s <= z[k]) {
        // degenerate: replace the only parabola
        v[k] = q; z[k] = -Infinity; z[k + 1] = Infinity;
      } else {
        k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
      }
    }
    k = 0;
    for (var q2 = 0; q2 < n; q2++) {
      while (z[k + 1] < q2) k++;
      var p2 = v[k], diff = q2 - p2;
      out[q2] = diff * diff + f[p2];
    }
  }

  function hairEdt3d(size, initF) {
    var N = size[0] * size[1] * size[2];
    var a = new Float64Array(N), b = new Float64Array(N);
    for (var i = 0; i < N; i++) a[i] = initF(i);
    var maxD = Math.max(size[0], size[1], size[2]) + 2;
    var fLine = new Float64Array(maxD), oLine = new Float64Array(maxD);
    var vArr = new Int32Array(maxD), zArr = new Float64Array(maxD + 1);
    var nx = size[0], ny = size[1], nz = size[2];
    var x, y, z, idx, t;
    // z axis
    for (x = 0; x < nx; x++) for (y = 0; y < ny; y++) {
      for (z = 0; z < nz; z++) fLine[z] = a[(x * ny + y) * nz + z];
      hairEdt1d(nz, fLine, oLine, vArr, zArr);
      for (z = 0; z < nz; z++) b[(x * ny + y) * nz + z] = oLine[z];
    }
    // y axis
    for (x = 0; x < nx; x++) for (z = 0; z < nz; z++) {
      for (y = 0; y < ny; y++) fLine[y] = b[(x * ny + y) * nz + z];
      hairEdt1d(ny, fLine, oLine, vArr, zArr);
      for (y = 0; y < ny; y++) a[(x * ny + y) * nz + z] = oLine[y];
    }
    // x axis
    for (y = 0; y < ny; y++) for (z = 0; z < nz; z++) {
      for (x = 0; x < nx; x++) fLine[x] = a[(x * ny + y) * nz + z];
      hairEdt1d(nx, fLine, oLine, vArr, zArr);
      for (x = 0; x < nx; x++) b[(x * ny + y) * nz + z] = oLine[x];
    }
    return b;
  }

  function buildBodySdf(tris, cell, pad) {
    var nt = tris.length / 9;
    if (nt < 100) return null;
    var minX = Infinity, minY = Infinity, minZ = Infinity;
    var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (var i = 0; i < tris.length; i += 3) {
      var vx = tris[i], vy = tris[i + 1], vz = tris[i + 2];
      if (vx < minX) minX = vx; if (vx > maxX) maxX = vx;
      if (vy < minY) minY = vy; if (vy > maxY) maxY = vy;
      if (vz < minZ) minZ = vz; if (vz > maxZ) maxZ = vz;
    }
    var x0 = minX - pad + cell * 0.5;
    var y0 = minY - pad + cell * 0.5;
    var z0 = minZ - pad + cell * 0.5;
    var nx = Math.max(3, Math.ceil((maxX + pad - x0) / cell) + 1);
    var ny = Math.max(3, Math.ceil((maxY + pad - y0) / cell) + 1);
    var nz = Math.max(3, Math.ceil((maxZ + pad - z0) / cell) + 1);
    var N = nx * ny * nz;
    if (N > 700000) return null;
    var mask = new Uint8Array(N);
    var thr2 = (0.95 * cell) * (0.95 * cell);
    var invC = 1 / cell;
    for (var t = 0; t < nt; t++) {
      var o = t * 9;
      var ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
      var bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
      var cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
      var tminX = Math.min(ax, bx, cx), tmaxX = Math.max(ax, bx, cx);
      var tminY = Math.min(ay, by, cy), tmaxY = Math.max(ay, by, cy);
      var tminZ = Math.min(az, bz, cz), tmaxZ = Math.max(az, bz, cz);
      var i0 = Math.max(0, Math.floor((tminX - x0) * invC) - 1);
      var i1 = Math.min(nx - 1, Math.ceil((tmaxX - x0) * invC) + 1);
      var j0 = Math.max(0, Math.floor((tminY - y0) * invC) - 1);
      var j1 = Math.min(ny - 1, Math.ceil((tmaxY - y0) * invC) + 1);
      var k0 = Math.max(0, Math.floor((tminZ - z0) * invC) - 1);
      var k1 = Math.min(nz - 1, Math.ceil((tmaxZ - z0) * invC) + 1);
      for (var ix = i0; ix <= i1; ix++) {
        var px = x0 + ix * cell;
        for (var iy = j0; iy <= j1; iy++) {
          var py = y0 + iy * cell;
          for (var iz = k0; iz <= k1; iz++) {
            var pz = z0 + iz * cell;
            var d2 = hairPtTriDist2(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz);
            if (d2 <= thr2) mask[(ix * ny + iy) * nz + iz] = 1;
          }
        }
      }
    }
    // flood fill exterior empty cells from the grid boundary
    var queue = new Int32Array(N);
    var head = 0, tail = 0;
    function pushCell(idx) {
      if (mask[idx] === 0) { mask[idx] = 2; queue[tail++] = idx; }
    }
    for (var bx2 = 0; bx2 < nx; bx2++) for (var by2 = 0; by2 < ny; by2++) {
      pushCell((bx2 * ny + by2) * nz);
      pushCell((bx2 * ny + by2) * nz + nz - 1);
    }
    for (var bxx = 0; bxx < nx; bxx++) for (var bz2 = 0; bz2 < nz; bz2++) {
      pushCell((bxx * ny) * nz + bz2);
      pushCell((bxx * ny + ny - 1) * nz + bz2);
    }
    for (var byy = 0; byy < ny; byy++) for (var bz3 = 0; bz3 < nz; bz3++) {
      pushCell(byy * nz + bz3);
      pushCell(((nx - 1) * ny + byy) * nz + bz3);
    }
    while (head < tail) {
      var cur = queue[head++];
      var cz = cur % nz;
      var cy = Math.floor(cur / nz) % ny;
      var cx = Math.floor(cur / (nz * ny));
      if (cx > 0) pushCell(cur - ny * nz);
      if (cx < nx - 1) pushCell(cur + ny * nz);
      if (cy > 0) pushCell(cur - nz);
      if (cy < ny - 1) pushCell(cur + nz);
      if (cz > 0) pushCell(cur - 1);
      if (cz < nz - 1) pushCell(cur + 1);
    }
    // mask: 1 = solid, 2 = exterior air, 0 = interior solid
    for (var i2 = 0; i2 < N; i2++) {
      if (mask[i2] === 2) mask[i2] = 0; else mask[i2] = 1;
    }
    var INF = 1e12;
    var dSolid = hairEdt3d([nx, ny, nz], function (i3) { return mask[i3] ? 0 : INF; });
    var dAir = hairEdt3d([nx, ny, nz], function (i3) { return mask[i3] ? INF : 0; });
    var sdf = new Float32Array(N);
    var half = 0.5 * cell;
    for (var i4 = 0; i4 < N; i4++) {
      if (mask[i4]) {
        var d = Math.sqrt(dAir[i4]) * cell - half;
        sdf[i4] = -(d > 0 ? d : 0);
      } else {
        var d2 = Math.sqrt(dSolid[i4]) * cell - half;
        sdf[i4] = d2 > 0 ? d2 : 0;
      }
    }
    return { x0: x0, y0: y0, z0: z0, cell: cell, nx: nx, ny: ny, nz: nz, sdf: sdf };
  }

  // Query the rest-space SDF: returns true and writes the world-space push
  // vector (into out) if p_rest is within margin of / inside the body.
  function hairSdfPush(grid, pRest, margin, out) {
    var nx = grid.nx, ny = grid.ny, nz = grid.nz, cell = grid.cell;
    var ux = (pRest.x - grid.x0) / cell;
    var uy = (pRest.y - grid.y0) / cell;
    var uz = (pRest.z - grid.z0) / cell;
    if (ux < 0 || uy < 0 || uz < 0 || ux > nx - 1 || uy > ny - 1 || uz > nz - 1) return false;
    var ix = Math.floor(ux), iy = Math.floor(uy), iz = Math.floor(uz);
    if (ix > nx - 2) ix = nx - 2;
    if (iy > ny - 2) iy = ny - 2;
    if (iz > nz - 2) iz = nz - 2;
    var fx = ux - ix, fy = uy - iy, fz = uz - iz;
    var s = grid.sdf, nynz = ny * nz, base = ix * nynz + iy * nz + iz;
    var i000 = base, i100 = base + nynz;
    var i010 = base + nz, i110 = base + nynz + nz;
    var i001 = base + 1, i101 = base + nynz + 1;
    var i011 = base + nz + 1, i111 = base + nynz + nz + 1;
    var c000 = s[i000], c100 = s[i100], c010 = s[i010], c110 = s[i110];
    var c001 = s[i001], c101 = s[i101], c011 = s[i011], c111 = s[i111];
    var x00 = c000 + (c100 - c000) * fx, x10 = c010 + (c110 - c010) * fx;
    var x01 = c001 + (c101 - c001) * fx, x11 = c011 + (c111 - c011) * fx;
    var y0v = x00 + (x10 - x00) * fy, y1v = x01 + (x11 - x01) * fy;
    var val = y0v + (y1v - y0v) * fz;
    if (val >= margin) return false;
    var gx = ((c100 - c000) * (1 - fy) * (1 - fz) + (c110 - c010) * fy * (1 - fz) +
              (c101 - c001) * (1 - fy) * fz + (c111 - c011) * fy * fz) / cell;
    var gy = ((c010 - c000) * (1 - fx) * (1 - fz) + (c110 - c100) * fx * (1 - fz) +
              (c011 - c001) * (1 - fx) * fz + (c111 - c101) * fx * fz) / cell;
    var gz = ((c001 - c000) * (1 - fx) * (1 - fy) + (c101 - c100) * fx * (1 - fy) +
              (c011 - c010) * (1 - fx) * fy + (c111 - c110) * fx * fy) / cell;
    var gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (gl < 1e-7) return false;
    var push = (margin - val) / gl;
    out.set(gx * push, gy * push, gz * push);
    return true;
  }

  // Body colliders riding on the skeleton. Only the Torso cloth (whose skin
  // weights are dominated by `chest`) is baked into a voxel SDF anchored to
  // the chest bone. The Shoulders mesh is skinned ~96% to the collar/shoulder
  // bones (lCollar/rCollar/lShldr/rShldr) and the Hips mesh to pelvis/thighs/
  // abdomen, so baking them into a chest-/hip-rigid SDF left an invisible
  // wall behind whenever the arms or legs moved: hair was shoved sideways
  // above the shoulder instead of sliding down it. Shoulder/sleeve/arm
  // collisions now follow the real arm bones (collar->shoulder->elbow->hand
  // capsules) and hips use a capsule, like the head uses an ellipsoid. A
  // small skin margin keeps ribbons from clipping into the body at rest.
  function buildHairColliders(root, bones) {
    var cols = [], animBones = [];
    var head = bones.head, chest = bones.chest, hip = bones.hip;
    if (!head) return null;
    var dist = head.restP.distanceTo((hip || chest || head).restP);
    var scale = Math.max(0.5, Math.min(2.0, dist / 0.553));
    function addAnim(b) { if (b && animBones.indexOf(b) < 0) animBones.push(b); }
    function addSphere(ra, p, r, grp) {
      addAnim(ra);
      cols.push({ kind: 0, a: ra, ao: p.clone().sub(ra.restP), r: r, grp: grp || 'body', rpa: p.clone(), pa: new THREE.Vector3() });
    }
    function addCapsule(ra, pa, rb, pb, r, grp) {
      addAnim(ra); addAnim(rb);
      cols.push({
        kind: 1, a: ra, ao: pa.clone().sub(ra.restP), b: rb, bo: pb.clone().sub(rb.restP),
        r: r, grp: grp || 'body', rpa: pa.clone(), rpb: pb.clone(), pa: new THREE.Vector3(), pb: new THREE.Vector3()
      });
    }
    function addEllipsoid(ra, c, rx, ry, rz, grp) {
      addAnim(ra);
      cols.push({
        kind: 2, a: ra, ao: c.clone().sub(ra.restP), rx: rx, ry: ry, rz: rz, r: Math.min(rx, ry, rz),
        grp: grp || 'body', rpa: c.clone(), pa: new THREE.Vector3()
      });
    }
    var hp = head.restP;
    var cx = chest ? chest.restP.x : hp.x;
    if (bones.lShldr && bones.rShldr) {
      var mid = (bones.lShldr.restP.x + bones.rShldr.restP.x) * 0.5;
      cx = chest ? (mid + chest.restP.x) * 0.5 : mid;
    }
    // Analytic body colliders fitted to the real clothed silhouette and
    // riding on the real bones. The mesh-SDF experiments either stayed rigid
    // on chest/hip while the shoulders (skinned to collar/arm bones) moved
    // away, or used an unsigned distance field of open cloth shells: once a
    // lock crossed the thin cloth shell it was pushed INWARD (through the
    // shoulder) instead of out. Volumetric ellipsoids / capsules bound to the
    // actual skeleton cannot be tunnelled through and always follow the pose.
    // Sizes are fitted from the Torso / Shoulders / Hips vertex bounds with
    // only a 5 mm skin margin.
    var fit = { clouds: [], samples: [] };
    addEllipsoid(head,
      new THREE.Vector3(hp.x, hp.y + 0.058 * scale, hp.z + 0.004 * scale),
      0.099 * scale, 0.105 * scale, 0.095 * scale, 'head');
    // Chest / back (Torso upper: x±0.145, y 1.36..1.68, z center -0.105)
    if (chest) {
      addEllipsoid(chest,
        new THREE.Vector3(chest.restP.x - 0.023 * scale, chest.restP.y + 0.088 * scale, chest.restP.z + 0.032 * scale),
        0.140 * scale, 0.157 * scale, 0.143 * scale);
    }
    // Midriff / waist (Torso lower, follows abdomen2)
    var abRec = bones.abdomen2 || bones.abdomen || null;
    if (abRec) {
      addEllipsoid(abRec,
        new THREE.Vector3(abRec.restP.x - 0.005 * scale, abRec.restP.y + 0.032 * scale, abRec.restP.z + 0.014 * scale),
        0.130 * scale, 0.105 * scale, 0.135 * scale);
    }
    // Hips / skirt (Hips mesh: x±0.195, y 0.88..1.30, z center -0.145)
    if (hip) {
      addEllipsoid(hip,
        new THREE.Vector3(hip.restP.x - 0.005 * scale, hip.restP.y - 0.030 * scale, hip.restP.z - 0.018 * scale),
        0.185 * scale, 0.155 * scale, 0.140 * scale);
    }
    // Neck: short capsule from neck to head base.
    if (bones.neck) addCapsule(bones.neck, bones.neck.restP.clone(), head, head.restP.clone(), 0.040 * scale, 'head');
    // Shoulders / sleeves / arms: collar->shoulder->elbow->hand capsules plus
    // a shoulder cap sphere. Radii fitted to the Shoulders cloth mesh
    // (vertex distance to the shoulder->elbow line: p50 4.6 cm, p90 5.6 cm).
    function armCapsule(a, b, r) {
      if (bones[a] && bones[b]) addCapsule(bones[a], bones[a].restP.clone(), bones[b], bones[b].restP.clone(), r * scale);
    }
    function armSphere(a, r) {
      if (bones[a]) addSphere(bones[a], bones[a].restP.clone(), r * scale);
    }
    armCapsule('lCollar', 'lShldr', 0.044);
    armCapsule('rCollar', 'rShldr', 0.044);
    armSphere('lShldr', 0.052);
    armSphere('rShldr', 0.052);
    armCapsule('lShldr', 'lForeArm', 0.050);
    armCapsule('rShldr', 'rForeArm', 0.050);
    armCapsule('lForeArm', 'lHand', 0.042);
    armCapsule('rForeArm', 'rHand', 0.042);
    // Skin margin so ribbons do not visibly clip into the body at rest.
    var pad = 0.005 * scale;
    var padBody = 0.005 * scale;
    for (var pc = 0; pc < cols.length; pc++) {
      var pcol = cols[pc];
      if (pcol.kind === 2) {
        pcol.rx += padBody; pcol.ry += padBody; pcol.rz += padBody;
        pcol.r = Math.min(pcol.rx, pcol.ry, pcol.rz);
      } else {
        pcol.r += pad;
      }
    }
    return { cols: cols, animBones: animBones, scale: scale, clouds: fit.clouds, samples: fit.samples };
  }

  function hairCollidePoint(p, hs, ch, j, acc) {
    var cols = hs.colliders;
    var reff = ch.reff[j];
    var ox = p.x, oy = p.y, oz = p.z;
    var headRad = Math.max(0.05, Math.min(hairSliderMax.headRadius, hairCfg.headRadius));
    var bodyRad = Math.max(0.05, Math.min(hairSliderMax.bodyRadius, hairCfg.bodyRadius));
    for (var it = 0; it < 3; it++) {
      var moved = false;
      for (var c = 0; c < cols.length; c++) {
        var re = reff[c];
        if (re <= 1e-4) continue;
        var col = cols[c];
        var rs = col.grp === 'head' ? headRad : bodyRad;
        if (col.kind === 0) {
          var reS = re * rs;
          _hv4.copy(p).sub(col.pa);
          var d = _hv4.length();
          if (d < reS) {
            if (d < 1e-6) _hv4.set(0, 0, 1); else _hv4.multiplyScalar(1 / d);
            p.copy(col.pa).addScaledVector(_hv4, reS);
            moved = true;
          }
        } else if (col.kind === 2) {
          // ellipsoid: normalized distance in the anchor bone's rest frame.
          // Radii are scaled by the group's radius slider; for the head the
          // rest-depth allowance is kept relative to the un-scaled head
          // surface (re / rs) so scalp roots stay put whatever the radius.
          var rxS = col.rx * rs, ryS = col.ry * rs, rzS = col.rz * rs;
          _hv4.copy(p).sub(col.pa).applyQuaternion(col.a.invDq);
          var nx = _hv4.x / rxS, ny = _hv4.y / ryS, nz = _hv4.z / rzS;
          var n = Math.sqrt(nx * nx + ny * ny + nz * nz);
          var reN = col.grp === 'head' ? Math.min(1, re / rs) : re;
          if (n < reN) {
            if (n < 1e-6) { nx = 0; ny = 0; nz = -1; n = 1; }
            var f = reN / n;
            _hv4.set(nx * f * rxS, ny * f * ryS, nz * f * rzS)
              .applyQuaternion(col.a.dq).add(col.pa);
            p.copy(_hv4);
            moved = true;
          }
        } else {
          var reC = re * rs;
          _hv4.copy(col.pb).sub(col.pa);
          var l2 = _hv4.lengthSq();
          var t = l2 > 1e-12 ? _hv3.copy(p).sub(col.pa).dot(_hv4) / l2 : 0;
          if (t < 0) t = 0; else if (t > 1) t = 1;
          _hv3.copy(col.pa).addScaledVector(_hv4, t);
          _hv4.copy(p).sub(_hv3);
          var dd = _hv4.length();
          if (dd < reC) {
            if (dd < 1e-6) _hv4.set(0, 0, 1); else _hv4.multiplyScalar(1 / dd);
            p.copy(_hv3).addScaledVector(_hv4, reC);
            moved = true;
          }
        }
      }
      var clouds = hs.clouds;
      if (clouds && clouds.length) {
        for (var cl = 0; cl < clouds.length; cl++) {
          var cld = clouds[cl];
          var ca = ch.cloudAnchor ? ch.cloudAnchor[j] : null;
          if (!ca) ca = hs.cloudFallback || null;
          if (!ca) continue;
          _hqc.copy(ca.obj.quaternion).invert();
          _hv4.copy(p).sub(ca.obj.position).applyQuaternion(_hqc);
          if (hairSdfPush(cld.grid, _hv4, cld.margin, _hSdfPush)) {
            _hSdfPush.applyQuaternion(ca.obj.quaternion);
            p.add(_hSdfPush);
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
    if (acc) {
      acc.x += p.x - ox;
      acc.y += p.y - oy;
      acc.z += p.z - oz;
    }
  }

  // Collision-only relaxation for styled chains and for physics-off poses.
  function hairProjectChain(hs, ch) {
    var n = ch.rest.length;
    var lm = ch.lockM;
    var pass, j;
    for (pass = 0; pass < 2; pass++) {
      for (j = 1; j < n; j++) if (!lm || !lm[j]) hairCollidePoint(ch.cur[j], hs, ch, j);
      for (j = 1; j < n; j++) {
        if (lm && lm[j]) continue;
        _hv1.copy(ch.cur[j]).sub(ch.cur[j - 1]);
        var dl = _hv1.length();
        if (dl > 1e-9) _hv1.multiplyScalar(1 / dl);
        else _hv1.copy(ch.seg[j - 1].tdir);
        ch.cur[j].copy(ch.cur[j - 1]).addScaledVector(_hv1, ch.seg[j - 1].len);
      }
    }
    for (j = 1; j < n; j++) if (!lm || !lm[j]) hairCollidePoint(ch.cur[j], hs, ch, j);
  }

  // Cosserat-rod-like bending stiffness: project the curvature vector
  // (t[i] - t[i-1]) of every interior joint toward the rest curvature
  // rotated with the head, using a mass-weighted 3x3 linear solve.
  // baseA is the weak permanent bending memory of a free lock (prevents
  // zero-energy rings/knots after collisions); kinkA is applied with weight
  // growing from 0 to 1 as the local bend angle crosses minAng..minAng+0.45,
  // giving hair a minimum bend radius so a lock cannot fold flat onto a
  // shoulder edge and stay there. Pass minAng = 0 for full shape memory
  // (styled short locks keep the old behaviour).
  function hairSolveBending(ch, qd, baseA, kinkA, minAng) {
    var n = ch.rest.length;
    if (n < 3) return;
    var cur = ch.cur, seg = ch.seg;
    for (var i = 1; i < n - 1; i++) {
      var p1 = cur[i - 1], p2 = cur[i], p3 = cur[i + 1];
      var ax = p2.x - p1.x, ay = p2.y - p1.y, az = p2.z - p1.z;
      var bx = p3.x - p2.x, by = p3.y - p2.y, bz = p3.z - p2.z;
      var l1 = Math.sqrt(ax * ax + ay * ay + az * az);
      var l2 = Math.sqrt(bx * bx + by * by + bz * bz);
      if (l1 < 1e-7 || l2 < 1e-7) continue;
      var t1x = ax / l1, t1y = ay / l1, t1z = az / l1;
      var t2x = bx / l2, t2y = by / l2, t2z = bz / l2;
      var sd1 = seg[i - 1].tdir, sd2 = seg[i].tdir;
      var cx = (t2x - t1x) - (sd2.x - sd1.x);
      var cy = (t2y - t1y) - (sd2.y - sd1.y);
      var cz = (t2z - t1z) - (sd2.z - sd1.z);
      if (cx * cx + cy * cy + cz * cz < 1e-12) continue;
      var lmB = ch.lockM;
      var w1 = (i - 1 === 0 || (lmB && lmB[i - 1])) ? 0 : 1;
      var w2 = (lmB && lmB[i]) ? 0 : 1;
      var w3 = (lmB && lmB[i + 1]) ? 0 : 1;
      if (w1 + w2 + w3 === 0) continue;
      var c12 = t1x * t2x + t1y * t2y + t1z * t2z;
      var aUse = kinkA;
      if (minAng > 0) {
        var ang = Math.acos(Math.max(-1, Math.min(1, c12)));
        if (ang <= minAng) aUse = baseA;
        else aUse = baseA + (kinkA - baseA) * Math.min(1, (ang - minAng) / HAIR_KINK_RANGE);
      }
      var k1 = (w1 + w2) / (l1 * l1);
      var k2 = (w3 + w2) / (l2 * l2);
      var kA = w2 / (l1 * l2);
      // M = k1*P1 + k2*P2 + kA*(P1P2+P2P1), P = I - t t^T
      var m00 = k1 * (1 - t1x * t1x) + k2 * (1 - t2x * t2x) +
        kA * (2 * (1 - t1x * t1x - t2x * t2x) + 2 * c12 * t1x * t2x) + 1e-6;
      var m01 = -k1 * t1x * t1y - k2 * t2x * t2y +
        kA * (2 * (-t1x * t1y - t2x * t2y) + c12 * (t1x * t2y + t2x * t1y));
      var m02 = -k1 * t1x * t1z - k2 * t2x * t2z +
        kA * (2 * (-t1x * t1z - t2x * t2z) + c12 * (t1x * t2z + t2x * t1z));
      var m11 = k1 * (1 - t1y * t1y) + k2 * (1 - t2y * t2y) +
        kA * (2 * (1 - t1y * t1y - t2y * t2y) + 2 * c12 * t1y * t2y) + 1e-6;
      var m12 = -k1 * t1y * t1z - k2 * t2y * t2z +
        kA * (2 * (-t1y * t1z - t2y * t2z) + c12 * (t1y * t2z + t2y * t1z));
      var m22 = k1 * (1 - t1z * t1z) + k2 * (1 - t2z * t2z) +
        kA * (2 * (1 - t1z * t1z - t2z * t2z) + 2 * c12 * t1z * t2z) + 1e-6;
      var i00 = m11 * m22 - m12 * m12;
      var i01 = -(m01 * m22 - m12 * m02);
      var i02 = m01 * m12 - m11 * m02;
      var i11 = m00 * m22 - m02 * m02;
      var i12 = -(m00 * m12 - m01 * m02);
      var i22 = m00 * m11 - m01 * m01;
      var det = m00 * i00 + m01 * i01 + m02 * i02;
      if (Math.abs(det) < 1e-12) continue;
      var rx = -cx, ry = -cy, rz = -cz;
      var lamx = (i00 * rx + i01 * ry + i02 * rz) / det;
      var lamy = (i01 * rx + i11 * ry + i12 * rz) / det;
      var lamz = (i02 * rx + i12 * ry + i22 * rz) / det;
      var d1 = t1x * lamx + t1y * lamy + t1z * lamz;
      var d2 = t2x * lamx + t2y * lamy + t2z * lamz;
      var vx = (lamx - t1x * d1) / l1, vy = (lamy - t1y * d1) / l1, vz = (lamz - t1z * d1) / l1;
      var ux = (lamx - t2x * d2) / l2, uy = (lamy - t2y * d2) / l2, uz = (lamz - t2z * d2) / l2;
      // Per-joint correction (unscaled by alpha yet).
      var d1x = w1 * vx * aUse, d1y = w1 * vy * aUse, d1z = w1 * vz * aUse;
      var d2x = -w2 * (ux + vx) * aUse, d2y = -w2 * (uy + vy) * aUse, d2z = -w2 * (uz + vz) * aUse;
      var d3x = w3 * ux * aUse, d3y = w3 * uy * aUse, d3z = w3 * uz * aUse;
      // The Newton step is linearised; for a large curvature error (fast
      // animation pose jump, mm-sized segments on short styled locks) it can
      // overshoot and pump energy until the chain explodes (metres per
      // substep). Clamp the joint displacement per substep to a fraction of
      // the shorter segment: the bend still converges, just over a few
      // substeps instead of one giant leap.
      var maxMove = 0.30 * (l1 < l2 ? l1 : l2);
      var mx2 = d1x * d1x + d1y * d1y + d1z * d1z;
      var m2 = d2x * d2x + d2y * d2y + d2z * d2z;
      var m3 = d3x * d3x + d3y * d3y + d3z * d3z;
      var mm = mx2 > m2 ? mx2 : m2; if (m3 > mm) mm = m3;
      var cap = 1;
      if (mm > maxMove * maxMove) cap = maxMove / Math.sqrt(mm);
      p1.x += d1x * cap; p1.y += d1y * cap; p1.z += d1z * cap;
      p2.x += d2x * cap; p2.y += d2y * cap; p2.z += d2z * cap;
      p3.x += d3x * cap; p3.y += d3y * cap; p3.z += d3z * cap;
    }
  }

  // Distance-constraint solve for one chain: linearized SHAKE projection
  // (tridiagonal system, O(n) per Newton sweep) with the root pinned at
  // infinite mass. It computes the minimum-norm correction, so the centre of
  // mass never rises and the solver cannot pump energy into high-frequency
  // folds even with 20-32 bones per chain (unlike a root->tip "follow the
  // leader" pass, which became unstable once bones per chain were raised).
  function hairSolveLengths(ch) {
    var n = ch.rest.length, m = n - 1;
    if (m <= 0) return;
    var cur = ch.cur, seg = ch.seg;
    var nx = ch.skNx, ny = ch.skNy, nz = ch.skNz;
    var a = ch.skA, b = ch.skB, c = ch.skC, x = ch.skX;
    var lm = ch.lockM;
    for (var it = 0; it < 12; it++) {
      var maxErr = 0;
      for (var i = 0; i < m; i++) {
        var p0 = cur[i], p1 = cur[i + 1];
        var dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
        var l = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (l < 1e-9) {
          var td = seg[i].tdir;
          dx = td.x; dy = td.y; dz = td.z; l = 1;
        }
        nx[i] = dx / l; ny[i] = dy / l; nz[i] = dz / l;
        var sl = seg[i].len;
        b[i] = sl - l;
        var rel = Math.abs(l - sl) / Math.max(sl, 1e-9);
        if (rel > maxErr) maxErr = rel;
      }
      if (maxErr < 2e-4) break;
      for (var i2 = 0; i2 < m; i2++) {
        // inverse mass: root and hard-locked joints are fixed (0), free = 1
        var m0 = (i2 === 0 || (lm && lm[i2])) ? 0 : 1;
        var m1 = (lm && lm[i2 + 1]) ? 0 : 1;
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
        if (lm && lm[j]) continue;
        var cx = x[j - 1] * nx[j - 1], cy = x[j - 1] * ny[j - 1], cz = x[j - 1] * nz[j - 1];
        if (j < m) {
          cx -= x[j] * nx[j]; cy -= x[j] * ny[j]; cz -= x[j] * nz[j];
        }
        cur[j].x += cx; cur[j].y += cy; cur[j].z += cz;
      }
    }
  }

  // ---- Web Worker hair physics driver --------------------------------------
  // Hair chains are flat root bones. Worker threads run the same solver as
  // stepHair() and send back joint positions + local bone rotations; the main
  // thread writes them into the bones exactly like writeHairBones() does, so
  // the scene graph and skinning stay on the stock three.js path.
  function setupHairBoneDriver() {
    hairDriver = null;
    var hs = hairSystem;
    var empty = { disabled: true, joints: [], totalJoints: 0 };
    if (!hs || !model) { hairDriver = empty; return; }
    var joints = [];
    for (var ci = 0; ci < hs.chains.length; ci++) {
      var ch = hs.chains[ci];
      for (var j = 0; j < ch.rest.length; j++) {
        joints.push({ bone: ch.bones[j] || null, chain: ci, joint: j });
      }
    }
    if (!joints.length) { hairDriver = empty; return; }
    hairDriver = { disabled: false, joints: joints, totalJoints: joints.length };
  }

  function stopHairWorkers() {
    var st = hairWorkerState;
    if (!st) return;
    if (st.workers) {
      for (var i = 0; i < st.workers.length; i++) {
        try {
          st.workers[i].onmessage = null;
          st.workers[i].onerror = null;
          st.workers[i].terminate();
        } catch (e) { /* ignore */ }
      }
    }
    hairWorkerState = null;
  }

  function hairWorkerInfo() {
    var st = hairWorkerState;
    if (!st) return { available: false, mode: 'none', workers: 0 };
    return {
      available: true,
      allowed: !!st.allowed,
      mode: st.active ? 'worker' : (st.failed ? 'fallback' : 'starting'),
      workers: st.workers ? st.workers.length : 0,
      ready: !!st.ready,
      failed: !!st.failed,
      error: st.error || '',
      totalJoints: st.totalJoints,
      framesSent: st.framesSent,
      framesApplied: st.framesApplied,
      readyMs: st.readyMs,
      lastFrameMs: st.lastFrameMs
    };
  }

  function hairWorkerFail(message) {
    var st = hairWorkerState;
    if (!st || st.failed) return;
    st.failed = true;
    st.active = false;
    st.error = String(message || 'worker failed');
    st.pendingReset = false;
    st.inFlight = false;
    if (st.workers) {
      for (var i = 0; i < st.workers.length; i++) {
        try {
          st.workers[i].onmessage = null;
          st.workers[i].onerror = null;
          st.workers[i].terminate();
        } catch (e) { /* ignore */ }
      }
    }
    st.workers = [];
    if (hairSystem && hairDriver && !hairDriver.disabled) resetHairToHead();
  }

  function buildHairWorkerInit(hs, c0, c1) {
    var nCols = hs.colliders.length;
    var chains = [];
    for (var ci = c0; ci < c1; ci++) {
      var ch = hs.chains[ci];
      var n = ch.rest.length, m = Math.max(0, n - 1);
      var rest = new Float64Array(n * 3);
      var segLen = new Float64Array(m);
      var segDir = new Float64Array(m * 3);
      var reff = new Float64Array(n * nCols);
      var restDir = new Float64Array(n * 3);
      for (var j = 0; j < n; j++) {
        rest[j * 3] = ch.rest[j].x;
        rest[j * 3 + 1] = ch.rest[j].y;
        rest[j * 3 + 2] = ch.rest[j].z;
        var row = ch.reff && ch.reff[j];
        if (row) for (var c = 0; c < nCols; c++) reff[j * nCols + c] = row[c] || 0;
        var dx, dy, dz;
        if (j < n - 1) {
          dx = ch.rest[j + 1].x - ch.rest[j].x;
          dy = ch.rest[j + 1].y - ch.rest[j].y;
          dz = ch.rest[j + 1].z - ch.rest[j].z;
        } else {
          dx = ch.rest[j].x - ch.rest[j - 1].x;
          dy = ch.rest[j].y - ch.rest[j - 1].y;
          dz = ch.rest[j].z - ch.rest[j - 1].z;
        }
        var dl2 = dx * dx + dy * dy + dz * dz;
        if (dl2 > 1e-12) { var dinv = 1 / Math.sqrt(dl2); dx *= dinv; dy *= dinv; dz *= dinv; } else { dx = 0; dy = -1; dz = 0; }
        restDir[j * 3] = dx; restDir[j * 3 + 1] = dy; restDir[j * 3 + 2] = dz;
      }
      for (var s = 0; s < m; s++) {
        segLen[s] = ch.seg[s].len;
        segDir[s * 3] = ch.seg[s].dir.x;
        segDir[s * 3 + 1] = ch.seg[s].dir.y;
        segDir[s * 3 + 2] = ch.seg[s].dir.z;
      }
      chains.push({
        n: n, system: ch.system | 0, micro: !!ch.micro,
        rest: rest, segLen: segLen, segDir: segDir, reff: reff,
        restDir: restDir
      });
    }
    return {
      type: 'init', scale: hs.scale, nCols: nCols, start: c0, end: c1,
      headRestP: [hs.headRestP.x, hs.headRestP.y, hs.headRestP.z],
      chains: chains
    };
  }

  function packHairCols(hs, buf) {
    var cols = hs.colliders;
    for (var c = 0; c < cols.length; c++) {
      var col = cols[c], o = c * 20;
      buf[o] = col.kind;
      buf[o + 1] = col.grp === 'head' ? 1 : 0;
      buf[o + 2] = col.r || 0;
      buf[o + 3] = col.rx || 0;
      buf[o + 4] = col.ry || 0;
      buf[o + 5] = col.rz || 0;
      buf[o + 6] = col.pa.x; buf[o + 7] = col.pa.y; buf[o + 8] = col.pa.z;
      if (col.pb) { buf[o + 9] = col.pb.x; buf[o + 10] = col.pb.y; buf[o + 11] = col.pb.z; }
      else { buf[o + 9] = 0; buf[o + 10] = 0; buf[o + 11] = 0; }
      var a = col.a;
      if (a && a.dq) {
        buf[o + 12] = a.dq.x; buf[o + 13] = a.dq.y; buf[o + 14] = a.dq.z; buf[o + 15] = a.dq.w;
        buf[o + 16] = a.invDq.x; buf[o + 17] = a.invDq.y; buf[o + 18] = a.invDq.z; buf[o + 19] = a.invDq.w;
      } else {
        buf[o + 12] = 0; buf[o + 13] = 0; buf[o + 14] = 0; buf[o + 15] = 1;
        buf[o + 16] = 0; buf[o + 17] = 0; buf[o + 18] = 0; buf[o + 19] = 1;
      }
    }
  }

  function hairFramePayload(type, dt) {
    var hs = hairSystem, st = hairWorkerState;
    updateHairFrame();
    var nCols = hs.colliders.length;
    if (!hairColsBuf || hairColsBuf.length !== nCols * 20) hairColsBuf = new Float64Array(nCols * 20);
    packHairCols(hs, hairColsBuf);
    return {
      type: type, seq: ++st.seq, dt: dt,
      hpx: hs.head.position.x, hpy: hs.head.position.y, hpz: hs.head.position.z,
      qdx: hs.qd.x, qdy: hs.qd.y, qdz: hs.qd.z, qdw: hs.qd.w,
      cols: hairColsBuf,
      headRad: Math.max(0.05, Math.min(hairSliderMax.headRadius, hairCfg.headRadius)),
      bodyRad: Math.max(0.05, Math.min(hairSliderMax.bodyRadius, hairCfg.bodyRadius)),
      cfg: {
        gravity: hairCfg.gravity,
        weight: Math.max(0.1, Math.min(hairSliderMax.weight, hairCfg.weight)),
        air: hairCfg.air,
        swing: Math.max(0, Math.min(hairSliderMax.swing, hairCfg.swing)),
        collide: Math.max(0, Math.min(hairSliderMax.collide, hairCfg.collide))
      },
      curves: hairCfg.curves
    };
  }

  function postHairToWorkers(msg) {
    var st = hairWorkerState;
    if (!st || !st.workers || !st.workers.length) return;
    st.framesSent++;
    st.inFlight = true;
    st.inFlightSeq = msg.seq;
    st.acksLeft = st.workers.length;
    for (var i = 0; i < st.workers.length; i++) {
      try {
        st.workers[i].postMessage(msg);
      } catch (e) {
        hairWorkerFail(e && e.message ? e.message : String(e));
        return;
      }
    }
  }

  function sendHairWorkerReset() {
    postHairToWorkers(hairFramePayload('reset', 0));
  }

  function sendHairWorkerStep(dt) {
    postHairToWorkers(hairFramePayload('frame', dt));
  }

  // Apply one worker slice: write joint positions and local bone rotations
  // into the same Vector3/Quaternion objects and with the same calls as
  // writeHairBones(), so the scene graph renders identically to the
  // single-threaded solver.
  function applyHairSnapshot(msg) {
    var hs = hairSystem, drv = hairDriver;
    if (!hs || !drv || drv.disabled) return;
    var start = msg.start | 0, end = msg.end | 0;
    if (end > hs.chains.length) end = hs.chains.length;
    if (start < 0 || start >= end) return;
    var pts = msg.pts, quats = msg.quats;
    if (!pts || !quats) return;
    var pi = 0, qi = 0;
    for (var ci = start; ci < end; ci++) {
      var ch = hs.chains[ci];
      var n = ch.rest.length;
      var bones = ch.bones, cur = ch.cur;
      for (var j = 0; j < n; j++) {
        cur[j].set(pts[pi], pts[pi + 1], pts[pi + 2]);
        pi += 3;
        var b = bones[j];
        if (b) {
          b.position.copy(cur[j]);
          _hsQ.set(quats[qi], quats[qi + 1], quats[qi + 2], quats[qi + 3]);
          b.quaternion.copy(_hsQ);
        }
        qi += 4;
      }
    }
  }

  function onHairWorkerMessage(worker, msg) {
    var st = hairWorkerState;
    if (!st || !msg) return;
    if (msg.type === 'ready') {
      st.readyCount++;
      if (st.readyCount >= st.workers.length && !st.failed) {
        st.ready = true;
        st.active = true;
        st.readyMs = Math.round(performance.now() - st.readyStart);
        if (!st.inFlight) {
          st.pendingReset = false;
          sendHairWorkerReset();
        } else {
          st.pendingReset = true;
        }
      }
      return;
    }
    if (msg.type === 'error') {
      hairWorkerFail(msg.message || '头发物理线程出错');
      return;
    }
    if (msg.type !== 'snap') return;
    if (!hairWorkerState || !hairSystem || !hairDriver) return;
    if (msg.seq === st.inFlightSeq) {
      var t0 = performance.now();
      applyHairSnapshot(msg);
      st.lastFrameMs = Math.round((performance.now() - t0) * 100) / 100;
      st.framesApplied++;
      if (msg.pts && msg.pts.buffer && msg.quats && msg.quats.buffer) {
        try {
          worker.postMessage({ type: 'recycle', bufs: [msg.pts, msg.quats] },
            [msg.pts.buffer, msg.quats.buffer]);
        } catch (e) { /* ignore */ }
      }
      st.acksLeft--;
      if (st.acksLeft <= 0) {
        st.inFlight = false;
        if (st.pendingReset) {
          st.pendingReset = false;
          st.pendingDt = 0;
          sendHairWorkerReset();
        }
      }
    }
  }

  function startHairWorkers() {
    stopHairWorkers();
    hairColsBuf = null;
    var hs = hairSystem, drv = hairDriver;
    if (!hs || !drv || drv.disabled || !drv.joints.length) return;
    var st = {
      allowed: hairWorkerAllowed,
      active: false, ready: false, failed: false, error: '',
      workers: [], slices: [], totalJoints: drv.totalJoints,
      readyCount: 0, readyStart: performance.now(), readyMs: 0,
      seq: 0, inFlight: false, inFlightSeq: 0, acksLeft: 0,
      pendingReset: false, pendingDt: 0,
      framesSent: 0, framesApplied: 0, lastFrameMs: 0
    };
    hairWorkerState = st;
    if (!hairWorkerAllowed) { st.failed = true; return; }
    if (typeof Worker === 'undefined') { st.failed = true; st.error = 'Worker unavailable'; return; }
    var chainCount = hs.chains.length;
    if (chainCount < 8 || st.totalJoints < 240) { st.failed = true; return; }
    var want = hairWorkerCount();
    if (!(want >= 1)) want = hairAutoWorkerCount();
    var nW = Math.max(1, Math.min(want, chainCount));
    // Split into contiguous slices balanced by joint count.
    var slices = [];
    var target = st.totalJoints / nW;
    var start = 0, acc = 0, nextCut = target;
    for (var ci = 0; ci < chainCount; ci++) {
      acc += hs.chains[ci].rest.length;
      if (acc >= nextCut && slices.length < nW - 1 && ci < chainCount - 1) {
        slices.push([start, ci + 1]);
        start = ci + 1;
        nextCut += target;
      }
    }
    slices.push([start, chainCount]);
    st.slices = slices;
    for (var si = 0; si < slices.length; si++) {
      var range = slices[si];
      var w;
      try {
        w = new Worker('/js/hair-worker.js');
      } catch (e) {
        hairWorkerFail(e && e.message ? e.message : '无法创建头发物理线程');
        return;
      }
      st.workers.push(w);
      (function (worker, c0, c1) {
        worker.onmessage = function (ev) { onHairWorkerMessage(worker, ev.data); };
        worker.onerror = function (ev) {
          hairWorkerFail((ev && ev.message) ? ev.message : '头发物理线程启动失败');
        };
        try {
          worker.postMessage(buildHairWorkerInit(hs, range[0], range[1]));
        } catch (e2) {
          hairWorkerFail(e2 && e2.message ? e2.message : '头发物理线程初始化失败');
        }
      })(w, range[0], range[1]);
    }
  }

  window.__MB_HAIR_WORKER_INFO = hairWorkerInfo;

  function writeHairBones() {
    var hs = hairSystem;
    if (!hs) return;
    for (var ci = 0; ci < hs.chains.length; ci++) {
      var ch = hs.chains[ci];
      var n = ch.rest.length;
      for (var j = 0; j < n; j++) {
        var b = ch.bones[j];
        if (!b) continue;
        b.position.copy(ch.cur[j]);
        if (j < n - 1) {
          _hv1.copy(ch.rest[j + 1]).sub(ch.rest[j]);
          if (_hv1.lengthSq() > 1e-12) _hv1.normalize(); else _hv1.set(0, -1, 0);
          _hv2.copy(ch.cur[j + 1]).sub(ch.cur[j]);
          if (_hv2.lengthSq() > 1e-12) _hv2.normalize(); else _hv2.copy(_hv1);
        } else {
          _hv1.copy(ch.rest[j]).sub(ch.rest[j - 1]);
          if (_hv1.lengthSq() > 1e-12) _hv1.normalize(); else _hv1.set(0, -1, 0);
          _hv2.copy(ch.cur[j]).sub(ch.cur[j - 1]);
          if (_hv2.lengthSq() > 1e-12) _hv2.normalize(); else _hv2.copy(_hv1);
        }
        _hqW.setFromUnitVectors(_hv1, _hv2);
        b.quaternion.copy(_hqW);
      }
    }
  }

  function setupHairSystem(gltf) {
    clearHairSystem();
    if (!model) return;
    var mbHair = null;
    try {
      var json = gltf && gltf.parser && gltf.parser.json;
      if (json && json.nodes) {
        for (var i = 0; i < json.nodes.length; i++) {
          var ex = json.nodes[i] && json.nodes[i].extras;
          if (ex && ex.mbHair) { mbHair = ex.mbHair; break; }
        }
      }
    } catch (e) { mbHair = null; }
    if (!mbHair || !Array.isArray(mbHair.chains) || !mbHair.chains.length) return;
    var boneRecs = {};
    var boneNames = ['head', 'chest', 'hip', 'neck', 'lCollar', 'rCollar', 'lShldr', 'rShldr', 'lForeArm', 'rForeArm', 'lHand', 'rHand', 'lPectoral', 'rPectoral', 'abdomen', 'abdomen2', 'pelvis', 'lThigh', 'rThigh'];
    for (var bi = 0; bi < boneNames.length; bi++) {
      var bo = model.getObjectByName(boneNames[bi]);
      if (bo) boneRecs[boneNames[bi]] = hairBoneRecord(bo);
    }
    var headRec = boneRecs.head;
    if (!headRec) return;
    var built = buildHairColliders(model, boneRecs);
    if (!built || !built.cols.length) return;
    var headRestP = headRec.restP.clone();
    var headRestQ = headRec.restQ.clone();
    // One traversal builds the name lookup for all hair joints; repeated
    // getObjectByName() calls over 6000+ bones are O(nodes * bones).
    var nodeByName = {};
    model.traverse(function (o) {
      if (o && o.name && nodeByName[o.name] === undefined) nodeByName[o.name] = o;
    });
    var chains = [];
    var sysCount = {};
    for (var ci = 0; ci < mbHair.chains.length; ci++) {
      var cd = mbHair.chains[ci];
      var sysIdx = cd.system | 0;
      var ord = sysCount[sysIdx] || 0;
      sysCount[sysIdx] = ord + 1;
      var rest = [], chBones = [];
      var joints = cd.joints || [];
      if (joints.length < 2) continue;
      // Bone node names: new exports use 3-digit chain ids (c000..) so more
      // than 99 chains per system can be addressed; older GLBs used 2 digits.
      var sys2 = ('0' + sysIdx).slice(-2);
      var chId = cd.chain !== undefined ? (cd.chain | 0) : ord;
      var pfx3 = 'hair' + sys2 + '_c' + ('00' + chId).slice(-3) + '_b';
      var pfx2 = 'hair' + sys2 + '_c' + ('0' + chId).slice(-2) + '_b';
      for (var k = 0; k < joints.length; k++) {
        rest.push(new THREE.Vector3(joints[k][0], joints[k][1], joints[k][2]));
        var bobj = nodeByName[pfx3 + k] || nodeByName[pfx2 + k];
        chBones.push(bobj || null);
      }
      var seg = [];
      var totalLen = 0;
      for (var k2 = 0; k2 < rest.length - 1; k2++) {
        _hv1.copy(rest[k2 + 1]).sub(rest[k2]);
        var slen = _hv1.length();
        var sdir = new THREE.Vector3();
        if (slen > 1e-9) sdir.copy(_hv1).multiplyScalar(1 / slen);
        else { sdir.set(0, -1, 0); slen = 0.05; }
        seg.push({ dir: sdir, len: slen, tdir: sdir.clone() });
        totalLen += slen;
      }
      if (!seg.length) continue;
      var rdx = rest[rest.length - 1].x - rest[0].x;
      var rdy = rest[rest.length - 1].y - rest[0].y;
      var rdz = rest[rest.length - 1].z - rest[0].z;
      var chord = Math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz) || 1;
      var vertical = -rdy / chord;
      var avgZ = 0;
      for (var kz = 0; kz < rest.length; kz++) avgZ += rest[kz].z;
      avgZ /= rest.length;
      var hang = totalLen >= 0.22 && vertical >= 0.8 && (avgZ - headRestP.z) <= -0.035;
      chains.push({
        bones: chBones, rest: rest,
        cur: rest.map(function (v) { return v.clone(); }),
        prev: rest.map(function (v) { return v.clone(); }),
        push: rest.map(function () { return new THREE.Vector3(); }),
        vel: rest.map(function () { return new THREE.Vector3(); }),
        cnorm: rest.map(function () { return new THREE.Vector3(); }),
        skNx: new Float64Array(Math.max(1, rest.length - 1)),
        skNy: new Float64Array(Math.max(1, rest.length - 1)),
        skNz: new Float64Array(Math.max(1, rest.length - 1)),
        skA: new Float64Array(Math.max(1, rest.length - 1)),
        skB: new Float64Array(Math.max(1, rest.length - 1)),
        skC: new Float64Array(Math.max(1, rest.length - 1)),
        skX: new Float64Array(Math.max(1, rest.length - 1)),
        seg: seg, hang: hang, system: sysIdx, reff: null,
        totalLen: totalLen, micro: totalLen < 0.05
      });
    }
    if (!chains.length) return;
    // Collision hulls: joints that start OUTSIDE a hull in the rest pose use
    // the full fitted body hull (a contact then bends only the lower lock);
    // joints that already sit INSIDE a hull at rest (scalp-tucked temple
    // curls, hair under clothes, the fitted chest/shoulder boundary) ignore
    // that hull, otherwise the authored rest shape would be pushed out into
    // loops around the ears / face. Joint 0 is the pinned root.
    function restNorm(p, col) {
      var dx = (p.x - col.rpa.x) / col.rx;
      var dy = (p.y - col.rpa.y) / col.ry;
      var dz = (p.z - col.rpa.z) / col.rz;
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    function restSegDist(p, col) {
      if (col.kind === 0) return p.distanceTo(col.rpa);
      _hv1.copy(col.rpb).sub(col.rpa);
      var l2 = _hv1.lengthSq();
      var tt = l2 > 1e-12 ? _hv2.copy(p).sub(col.rpa).dot(_hv1) / l2 : 0;
      if (tt < 0) tt = 0; else if (tt > 1) tt = 1;
      _hv2.copy(col.rpa).addScaledVector(_hv1, tt);
      return p.distanceTo(_hv2);
    }
    for (var c2 = 0; c2 < chains.length; c2++) {
      var ch = chains[c2];
      var reff = [];
      for (var j2 = 0; j2 < ch.rest.length; j2++) {
        var rr = [];
        for (var k3 = 0; k3 < built.cols.length; k3++) {
          var col2 = built.cols[k3];
          if (j2 === 0) { rr.push(0); continue; }
          // Effective hull per joint: never larger than the joint's rest
          // clearance, so rest-embedded hair (temple curls, hair lying on the
          // back) is NOT pushed out at rest and the authored shape is kept;
          // moving deeper than the rest depth is still blocked, avoiding
          // penetration while contacts bend only the lower part of the lock.
          // Capsules / spheres use their full volumetric radius (shoulder
          // and arm colliders must really stop hair, no funnel shrinking).
          // Ellipsoids use a slight per-joint rest-depth allowance: scalp
          // locks start INSIDE the head ellipsoid, so a full-radius head
          // collider pushed the first joints out of the scalp and kinked the
          // root by 80deg; allowing the joint to keep its rest depth blocks
          // deeper penetration without ejecting the root. The variation is
          // only 1.5% of radius per joint, so no funnel-shaped surface.
          if (col2.kind === 2) {
            if (headRec && col2.a && col2.a.obj === headRec.obj) {
              // scalp locks start INSIDE the head ellipsoid: allow each joint
              // to keep its rest depth (only block deeper penetration) so hair
              // roots are not ejected from the scalp.
              rr.push(Math.max(0, Math.min(1, restNorm(ch.rest[j2], col2) - 0.015)));
            } else {
              // Body ellipsoids (chest / abdomen / hips) are real volumes:
              // hair authored intersecting the garment must be pushed out to
              // the surface, not allowed to hang inside the body.
              rr.push(1);
            }
          } else {
            rr.push(col2.r);
          }
        }
        reff.push(rr);
      }
      ch.reff = reff;
    }
    // Nearest skinned cloth bone per hair joint (fixed at rest) for mapping
    // the joint into the smooth rest-space body SDF.
    var cloudFallback = boneRecs.chest || boneRecs.hip || headRec;
    if (built.samples && built.samples.length) {
      var smp = built.samples;
      for (var ca_i = 0; ca_i < chains.length; ca_i++) {
        var cha = chains[ca_i], anc = [];
        for (var ja = 0; ja < cha.rest.length; ja++) {
          var rp = cha.rest[ja], bestB = null, bd = 1e18;
          for (var sa = 0; sa < smp.length; sa++) {
            var spt = smp[sa];
            var dxa = rp.x - spt.x, dya = rp.y - spt.y, dza = rp.z - spt.z;
            var dda = dxa * dxa + dya * dya + dza * dza;
            if (dda < bd) { bd = dda; bestB = spt.b; }
          }
          anc.push(bestB || cloudFallback);
        }
        cha.cloudAnchor = anc;
      }
    }
    hairSystem = {
      chains: chains,
      head: headRec.obj,
      headRestP: headRestP,
      headRestQ: headRestQ,
      invHeadRestQ: headRestQ.clone().invert(),
      colliders: built.cols,
      clouds: built.clouds || [],
      cloudFallback: cloudFallback,
      animBones: built.animBones,
      scale: built.scale,
      qd: new THREE.Quaternion(),
      invHeadRestQ: headRestQ.clone().invert()
    };
    if (params.get('debug') === 'hair') window.__MB_HAIR = hairSystem;
    if (!isThumb) {
      if ($('hpRow')) $('hpRow').hidden = false;
      if ($('hpOn')) $('hpOn').checked = hairPhysicsOn;
      syncHairCfgUi();
      syncHairWorkerUi();
      setupHairBoneDriver();
    }
    resetHairToHead();
    if (!isThumb) startHairWorkers();
  }

  // Refresh head delta, anchor-bone deltas and collider endpoints from the
  // current pose (bones are flat scene children, so local TRS = world TRS).
  function updateHairFrame() {
    var hs = hairSystem;
    hs.qd.copy(hs.head.quaternion).multiply(_hq2.copy(hs.headRestQ).invert());
    var i, b;
    for (i = 0; i < hs.animBones.length; i++) {
      b = hs.animBones[i];
      b.dq.copy(b.obj.quaternion).multiply(_hq2.copy(b.restQ).invert());
      b.invDq.copy(b.dq).invert();
    }
    var cols = hs.colliders;
    for (i = 0; i < cols.length; i++) {
      var col = cols[i];
      col.pa.copy(col.ao).applyQuaternion(col.a.dq).add(col.a.obj.position);
      if (col.b) col.pb.copy(col.bo).applyQuaternion(col.b.dq).add(col.b.obj.position);
    }
    for (i = 0; i < hs.chains.length; i++) {
      var seg = hs.chains[i].seg;
      for (var s = 0; s < seg.length; s++) seg[s].tdir.copy(seg[s].dir).applyQuaternion(hs.qd);
    }
  }

  function resetHairToHead() {
    var hs = hairSystem;
    if (!hs) return;
    updateHairFrame();
    var qd = hs.qd;
    var hp = hs.head.position;
    var curvePrepCache0 = {};
    for (var ci = 0; ci < hs.chains.length; ci++) {
      var ch = hs.chains[ci];
      var n = ch.rest.length;
      if (!curvePrepCache0[ch.system]) curvePrepCache0[ch.system] = hairCurvePrep(hairCurveOf(ch.system));
      hairLockMask(ch, curvePrepCache0[ch.system]);
      for (var j = 0; j < n; j++) {
        _hv2.copy(ch.rest[j]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
        ch.cur[j].copy(_hv2);
        ch.prev[j].copy(_hv2);
      }
      // With hair physics off the authored rest shape just follows the head:
      // colliders (and the head/body radius sliders) must not deform it.
      if (hairPhysicsOn) hairProjectChain(hs, ch);
    }
    writeHairBones();
    if (hairPhysicsOn && hairWorkerState && hairWorkerState.active) {
      hairWorkerState.pendingReset = true;
      hairWorkerState.pendingDt = 0;
    }
  }

  // One physics substep. Verlet point-mass chain per hair lock:
  //   1. integrate gravity + air drag (velocity from previous positions),
  //      the root is pinned to the head (children keep their inertia),
  //   2. iterate: segment-length constraint, angular joint drive toward the
  //      rest direction rotated with the head (only when stiffness > 0),
  //      body collider push-out,
  //   3. contact velocity: kill outward rebound, apply Coulomb friction and
  //      only the small restitution selected by the bounce slider.
  function stepHair(h) {
    var hs = hairSystem;
    var qd = hs.qd;
    var hp = hs.head.position;
    var s = Math.max(0, Math.min(hairSliderMax.swing, hairCfg.swing));
    var gravK = hairCfg.gravity;
    var air = Math.max(0.05, hairCfg.air);
    var curvePrepCache = {};
    // Restitution: the slider stays gentle (25% -> ~2%, 100% -> 30%) so a
    // contact absorbs energy and the lock drapes on the body instead of
    // springing back; 0 = completely inelastic.
    var bounceRaw = Math.max(0, Math.min(hairSliderMax.collide, hairCfg.collide) * 0.01);
    var bounce = Math.max(0, Math.min(1, 0.3 * bounceRaw * bounceRaw));
    var gAcc = HAIR_G * gravK * hs.scale;
    // Weight = inertia: heavier hair resists small disturbances and settles
    // faster (velocity damping and internal friction both scale with it).
    var weight = Math.max(0.1, Math.min(hairSliderMax.weight, hairCfg.weight));
    // exponential velocity damping per substep; air slider scales drag
    var keep = Math.exp(-(0.45 + 2.1 * air) * weight * h);
    // internal friction between neighbouring joints of the same lock: a
    // point chain without joint drive would otherwise wrinkle instead of
    // hanging straight; coupling adjacent velocities keeps the lock smooth
    // and makes a loose (stiffness 0) chain find its vertical hang quickly.
    var kInt = Math.min(0.45, (0.075 + 0.03 * air) * (0.5 + 0.5 * weight));
    // swing slider loosens/tightens the joint drive (bangs swing more)
    var driveScale = 1 / (0.6 + 0.4 * s);
    var maxDisp = HAIR_MAX_STEP * hs.scale;
    for (var ci = 0; ci < hs.chains.length; ci++) {
      var ch = hs.chains[ci];
      var n = ch.rest.length;
      if (n < 2) continue;
      // No hidden style/geometry heuristics: every lock taller than the 5 cm
      // fuzz cutoff is a free chain whose shape memory comes ONLY from the
      // user's stiffness curve (0 = no drive at all, gravity 1x). Earlier the
      // secondary systems (system 1/2) got a hidden 55-72% shape-memory floor
      // and 10% gravity, and a length/verticality/depth heuristic further
      // misclassified side/forward layers of long hair as "styled"; models
      // like Preview_June (long layers in system 2, fringe in system 1) then
      // refused to droop even with the whole curve at 0%. Short fringes are
      // held by raising the root/mid curve points, not by an invisible floor.
      var styled = false;
      var gChain = 1.0;
      var kFloor = 0;
      var kIntChain = kInt;
      var gAccC = gAcc * gChain;
      var cur = ch.cur, prev = ch.prev, seg = ch.seg, push = ch.push, vel = ch.vel;
      // Very short fuzz/baby-hair chains (a few centimetres) have millimetre
      // segments; simulating them as free ropes only adds noise. Keep them
      // locked to the authored shape and rigidly following the head.
      if (ch.micro) {
        for (var jm = 0; jm < n; jm++) {
          _hv2.copy(ch.rest[jm]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
          cur[jm].copy(_hv2);
          prev[jm].copy(_hv2);
        }
        continue;
      }
      // stiffness profile + hard-lock mask for this lock (100% plateau =
      // absolute rigid, unaffected by physics of the softer lower segments)
      var curvePrep = curvePrepCache[ch.system];
      if (!curvePrep) curvePrep = curvePrepCache[ch.system] = hairCurvePrep(hairCurveOf(ch.system));
      var lockM = hairLockMask(ch, curvePrep);
      // --- 1. root pinned, free particles integrated (Verlet) ---------------
      _hv2.copy(ch.rest[0]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
      cur[0].copy(_hv2);
      prev[0].copy(_hv2);
      for (var j = 1; j < n; j++) {
        push[j].set(0, 0, 0);
        ch.cnorm[j].set(0, 0, 0);
        if (lockM[j]) {
          _hv2.copy(ch.rest[j]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
          cur[j].copy(_hv2);
          prev[j].copy(_hv2);
          vel[j].set(0, 0, 0);
          continue;
        }
        _hv1.copy(cur[j]).sub(prev[j]).multiplyScalar(keep);
        var dl = _hv1.length();
        if (dl > maxDisp) _hv1.multiplyScalar(maxDisp / dl);
        prev[j].copy(cur[j]);
        _hv1.y -= gAccC * h * h;
        cur[j].add(_hv1);
        vel[j].copy(_hv1);
      }
      // internal friction: pull each joint's velocity toward its parent's
      // (walk backwards so the parent's pre-damping displacement is intact)
      for (var jd = n - 1; jd >= 1; jd--) {
        if (lockM[jd]) continue;
        _hv1.copy(cur[jd]).sub(prev[jd]);
        _hv2.copy(cur[jd - 1]).sub(prev[jd - 1]);
        _hv1.lerp(_hv2, kIntChain);
        prev[jd].copy(cur[jd]).sub(_hv1);
      }
      // --- 2. stiffness: rest-shape spring toward the authored pose rotated
      // with the head. Each joint is pulled toward its target position
      // independently (no root->tip kinematic pass, which pumped energy into
      // the chain during fast head motion); SHAKE redistributes the result
      // while keeping segment lengths exact.
      for (var j2 = 1; j2 < n; j2++) {
        _hv2.copy(ch.rest[j2]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
        if (lockM[j2]) {
          cur[j2].copy(_hv2);
          prev[j2].copy(_hv2);
          vel[j2].set(0, 0, 0);
          continue;
        }
        var sk = ch.skProf[j2];
        var kRest = Math.min(1, Math.max(kFloor, sk * driveScale));
        if (kRest > 1e-4) {
          var alpha = hairDriveAlpha(kRest, h);
          cur[j2].lerp(_hv2, alpha);
        }
      }
      // --- 2b. bending stiffness (Cosserat-rod-like curvature constraint) ---
      // The stiffness sliders only control shape memory toward the authored
      // pose; they must NOT turn a hair lock into a zero-bending rope, which
      // turns into rings/knots as soon as a shoulder pushes it and never
      // hangs down again. Main locks keep a weak permanent bending memory
      // (base) plus a strong anti-kink response above HAIR_KINK_ANGLE, so
      // smooth draping over a shoulder is free but sharp folds are resisted.
      var bendFull = 1 - Math.exp(-HAIR_BEND_RATE * h);
      if (styled) {
        hairSolveBending(ch, qd, bendFull, bendFull, 0);
      } else {
        var bendBase = 1 - Math.exp(-HAIR_BEND_RATE * HAIR_BEND_BASE * h);
        hairSolveBending(ch, qd, bendBase, bendFull, HAIR_KINK_ANGLE);
      }
      // --- 3. constraints: body colliders + exact segment lengths -----------
      for (var it = 0; it < 3; it++) {
        for (var j3 = 1; j3 < n; j3++) {
          if (lockM[j3]) continue;
          _hc1.set(0, 0, 0);
          hairCollidePoint(cur[j3], hs, ch, j3, _hc1);
          push[j3].add(_hc1);
        }
        hairSolveLengths(ch);
      }
      // final collision pass so no joint ends the step inside the body.
      // Record the actual last push direction per joint as the contact
      // normal: the accumulated `push` is a sum over SHAKE/collision
      // iterations and can point almost sideways, which made friction and
      // restitution act along a wrong normal and glue locks to the shoulder.
      for (var j4 = 1; j4 < n; j4++) {
        if (lockM[j4]) continue;
        _hPre.copy(cur[j4]);
        _hc1.set(0, 0, 0);
        hairCollidePoint(cur[j4], hs, ch, j4, _hc1);
        push[j4].add(_hc1);
        ch.cnorm[j4].copy(cur[j4]).sub(_hPre);
      }
      // --- 4. contact velocity: inelastic normal response + Coulomb friction -
      // A joint that touched the body this substep gets its outward rebound
      // removed (except the tiny restitution set by the bounce slider) and its
      // tangential motion resisted by friction proportional to the collision
      // impulse. This is what lets a lock fall ONTO a shoulder and drape down
      // along the collider instead of being kicked off and kinking.
      for (var j5 = 1; j5 < n; j5++) {
        var pl = push[j5].length();
        if (pl <= 1e-7) continue;
        var cn = ch.cnorm[j5].length();
        if (cn > 1e-9) _hv1.copy(ch.cnorm[j5]).multiplyScalar(1 / cn);  // real contact normal
        else _hv1.copy(push[j5]).multiplyScalar(1 / pl);                // fallback
        _hv2.copy(cur[j5]).sub(prev[j5]);                     // implicit velocity * h
        var dn = _hv2.dot(_hv1);
        _hv3.copy(_hv2).addScaledVector(_hv1, -dn);           // tangential part
        var dtl = _hv3.length();
        if (dtl > 1e-9) {
          var loss = Math.min(dtl, HAIR_CONTACT_MU * pl);
          _hv3.multiplyScalar((dtl - loss) / dtl);
        }
        var vin = vel[j5].dot(_hv1);                         // pre-solve normal speed
        var dnOut = vin < 0 ? -bounce * vin : 0;              // restitution
        // encode the post-contact velocity into prev for the next Verlet step
        prev[j5].copy(cur[j5]).addScaledVector(_hv3, -1).addScaledVector(_hv1, -dnOut);
      }
      // final guarantee: rigid prefix stays exactly on the head-rotated rest
      // shape (no drift from solver / contact coupling below)
      for (var jl = 1; jl < n; jl++) {
        if (!lockM[jl]) continue;
        _hv2.copy(ch.rest[jl]).sub(hs.headRestP).applyQuaternion(qd).add(hp);
        cur[jl].copy(_hv2);
        prev[jl].copy(_hv2);
        vel[jl].set(0, 0, 0);
      }
    }
  }

  function updateHairPhysics(dt) {
    var hs = hairSystem;
    if (!hs || isThumb) return;
    var st = hairWorkerState;
    if (!hairPhysicsOn) { resetHairToHead(); return; }
    if (st && st.active && !st.failed) {
      if (!(dt > 0)) dt = 1 / 60;
      if (dt > 0.05) dt = 0.05;
      if (st.inFlight) {
        st.pendingDt = Math.min(0.05, st.pendingDt + dt);
        return;
      }
      if (st.pendingReset) {
        st.pendingReset = false;
        st.pendingDt = 0;
        sendHairWorkerReset();
        return;
      }
      var useDt = Math.min(0.05, dt + st.pendingDt);
      st.pendingDt = 0;
      sendHairWorkerStep(useDt);
      return;
    }
    if (st && st.allowed && !st.failed && !st.ready) {
      // Workers are still starting; keep the rest pose until they take over.
      return;
    }
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.05) dt = 0.05;
    // Split every display frame into equal sub-steps <= HAIR_STEP so each
    // rendered frame advances the simulation (no hold/step aliasing on high
    // refresh displays) while tiny steps stay stable at low FPS.
    var n = Math.max(1, Math.ceil(dt / HAIR_STEP - 1e-6));
    if (n > HAIR_MAX_SUBSTEPS) n = HAIR_MAX_SUBSTEPS;
    var h = dt / n;
    updateHairFrame();
    for (var i = 0; i < n; i++) stepHair(h);
    writeHairBones();
  }

  window.__MB_HAIR_STEP = function (dt) { updateHairPhysics(dt); };

  (function bindHairCfgUi() {
    var mins = { gravity: 0, weight: 0.1, air: 0, collide: 0, swing: 0, headRadius: 0.2, bodyRadius: 0.2 };
    var fb = { gravity: 1.0, weight: 1.0, air: 1.0, collide: 0, swing: 1.0, headRadius: 1.0, bodyRadius: 1.0 };
    HAIR_SLIDER_UI.forEach(function (d) {
      var key = d[0];
      var el = $(d[1]);
      if (el) {
        el.addEventListener('input', function () {
          hairCfg[key] = hairClamp(this.value, mins[key], hairSliderMax[key], fb[key]);
          syncHairCfgUi();
          scheduleSave();
        });
      }
      var xb = $(d[2]);
      if (xb) {
        xb.addEventListener('click', function () {
          hairSliderMax[key] = Math.min(1e9, hairSliderMax[key] * 2);
          try { localStorage.setItem('mb_hair_slider_max', JSON.stringify(hairSliderMax)); } catch (e) { /* ignore */ }
          if (hairCfg[key] > hairSliderMax[key]) hairCfg[key] = hairSliderMax[key];
          syncHairCfgUi();
        });
      }
    });
    var moreBtn = $('hpMoreBtn'), more = $('hpMore');
    if (moreBtn && more) {
      var open = false;
      try { open = localStorage.getItem('mb_hair_more_open') === '1'; } catch (e) { /* ignore */ }
      var applyMore = function () {
        more.hidden = !open;
        moreBtn.textContent = open ? '参数 ▴' : '参数 ▾';
        moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) refreshHairCurveEditors();
      };
      applyMore();
      moreBtn.addEventListener('click', function () {
        open = !open;
        applyMore();
        try { localStorage.setItem('mb_hair_more_open', open ? '1' : '0'); } catch (e) { /* ignore */ }
      });
    }
    window.addEventListener('resize', function () { refreshHairCurveEditors(); });
    var rst = $('hpReset');
    if (rst) {
      rst.addEventListener('click', function () {
        hairCfg = { gravity: 0, weight: 0, air: 0, swing: 0, collide: 0, headRadius: 0, bodyRadius: 0, curves: {} };
        normalizeHairCfg(HAIR_DEFAULTS);
        syncHairCfgUi();
        scheduleSave();
        if (hairPhysicsOn) resetHairToHead();
      });
    }
    if ($('hpOn')) {
      $('hpOn').addEventListener('change', function () {
        hairPhysicsOn = !!this.checked;
        resetHairToHead();
      });
    }
    syncHairCfgUi();
    var wSel = $('hpWorkers');
    if (wSel) {
      syncHairWorkerUi();
      wSel.addEventListener('change', function () {
        var v = parseInt(this.value, 10);
        hairWorkerSetting = v >= 1 ? Math.min(64, v) : 0;
        try { localStorage.setItem('mb_hair_workers', String(hairWorkerSetting)); } catch (e2) { /* ignore */ }
        api('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ viewerHairWorkers: hairWorkerSetting })
        }).catch(function () { /* keep local value for this run */ });
        if (hairSystem) {
          startHairWorkers();
          if (hairPhysicsOn) resetHairToHead();
        }
      });
    }
  })();

  // ---- background music bound to a motion (main UI binds it to the card) ----
  var BGM_VOL_KEY = 'mb_bgm_volume';
  function loadBgmVolume() {
    try {
      var v = parseFloat(localStorage.getItem(BGM_VOL_KEY));
      return isFinite(v) && v >= 0 && v <= 1 ? v : 0.8;
    } catch (e) { return 0.8; }
  }
  function saveBgmVolume(v) {
    try { localStorage.setItem(BGM_VOL_KEY, String(v)); } catch (e) { /* ignore */ }
  }
  var bgmVolume = loadBgmVolume();
  var bgmVolSaveTimer = 0;
  var bgmVolSavedPct = -1;

  // Volume is a machine-wide preference in app settings; localStorage keeps
  // the value for the first frames and when the server cannot be reached.
  function persistBgmVolume() {
    if (isEmbed) return;
    var pct = Math.round(bgmVolume * 100);
    if (pct === bgmVolSavedPct) return;
    bgmVolSavedPct = pct;
    api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewerBgmVolume: pct })
    }).catch(function () { bgmVolSavedPct = -1; });
  }
  function setBgmVolume(v, persist) {
    bgmVolume = Math.max(0, Math.min(1, v));
    if (bgmAudio) bgmAudio.volume = bgmVolume;
    saveBgmVolume(bgmVolume);
    syncBgmVolumeUi();
    if (!persist) return;
    if (bgmVolSaveTimer) clearTimeout(bgmVolSaveTimer);
    bgmVolSaveTimer = setTimeout(function () { bgmVolSaveTimer = 0; persistBgmVolume(); }, 200);
  }
  function applyServerBgmVolume(pct) {
    if (!isFinite(pct) || pct < 0 || pct > 100) return;
    bgmVolSavedPct = Math.round(pct);
    setBgmVolume(pct / 100, false);
  }

  function bgmFromMotionRecord(m) {
    if (!m || !m.bgmFile) return null;
    return { id: m.id, name: m.bgmName || m.bgmFile, v: m.bgmUpdatedAt || m.bgmFile };
  }

  function ensureBgmAudio() {
    if (bgmAudio) return bgmAudio;
    bgmAudio = new Audio();
    bgmAudio.preload = 'auto';
    bgmAudio.loop = true;
    bgmAudio.volume = bgmVolume;
    bgmAudio.addEventListener('error', function () {
      if (bgmUrl) showToast('背景音乐无法播放');
    });
    return bgmAudio;
  }

  function bgmUrlOf(info) {
    if (!info || !info.id) return '';
    return '/api/motions/' + encodeURIComponent(info.id) + '/bgm?t=' + encodeURIComponent(token) +
      (info.v ? '&v=' + encodeURIComponent(info.v) : '');
  }

  function syncBgmVolumeUi() {
    var pct = Math.round(bgmVolume * 100);
    var sl = $('bgmVol');
    var val = $('bgmVolVal');
    if (sl) sl.value = String(pct);
    if (val) val.textContent = pct + '%';
  }

  function hideBgmBar() {
    var box = $('bgmBox');
    var sep = $('bgmSep');
    if (box) box.hidden = true;
    if (sep) sep.hidden = true;
  }

  function showBgmBar(info) {
    var box = $('bgmBox');
    var sep = $('bgmSep');
    var nm = $('bgmName');
    var title = info.name || '背景音乐';
    if (nm) {
      nm.textContent = title;
      nm.title = '背景音乐：' + title;
    }
    if (box) box.hidden = false;
    if (sep) sep.hidden = false;
    syncBgmVolumeUi();
  }

  function stopBgm(clearSource) {
    bgmUrl = '';
    bgmBlocked = false;
    if (bgmAudio) {
      try { bgmAudio.pause(); } catch (e) { /* ignore */ }
      if (clearSource) {
        try { bgmAudio.removeAttribute('src'); bgmAudio.load(); } catch (e) { /* ignore */ }
      }
    }
    hideBgmBar();
  }

  // If the browser blocks autoplay, wait for the first click or key press.
  function bindBgmGesture() {
    if (bgmGestureBound) return;
    bgmGestureBound = true;
    var resume = function () {
      if (!bgmBlocked || !bgmAudio || !bgmUrl || !animPlaying) return;
      bgmBlocked = false;
      var p = bgmAudio.play();
      if (p && p.catch) p.catch(function () { bgmBlocked = true; });
    };
    document.addEventListener('pointerdown', resume, true);
    document.addEventListener('keydown', resume, true);
  }

  function playBgmNow() {
    if (!bgmAudio || !bgmUrl) return;
    bgmBlocked = false;
    var p = bgmAudio.play();
    if (p && p.catch) p.catch(function () {
      bgmBlocked = true;
      bindBgmGesture();
    });
  }

  window.__MB_BGM = function () {
    var box = $('bgmBox');
    return {
      url: bgmUrl,
      name: ($('bgmName') && $('bgmName').textContent) || '',
      hidden: !box || box.hidden,
      playing: !!(bgmAudio && !bgmAudio.paused && !bgmAudio.ended),
      time: bgmAudio ? bgmAudio.currentTime : 0,
      duration: bgmAudio && isFinite(bgmAudio.duration) ? bgmAudio.duration : 0,
      volume: bgmAudio ? bgmAudio.volume : bgmVolume,
      blocked: bgmBlocked
    };
  };

  function startBgmFrom(info, restart) {
    var audio = ensureBgmAudio();
    var url = bgmUrlOf(info);
    if (!url) { stopBgm(true); return; }
    if (bgmUrl !== url) {
      bgmUrl = url;
      audio.src = url;
      restart = true;
    }
    showBgmBar(info);
    audio.volume = bgmVolume;
    if (restart) {
      try { audio.currentTime = 0; } catch (e) { /* ignore */ }
    }
    if (animPlaying) playBgmNow();
    else { try { audio.pause(); } catch (e) { /* ignore */ } }
  }

  function applyBgmForClip(restart) {
    var info = (animBgms && animClipIndex >= 0 && animClipIndex < animBgms.length) ? animBgms[animClipIndex] : null;
    if (!info) { stopBgm(true); return; }
    startBgmFrom(info, restart);
  }

  // Model-extracted motions appear as built-in clips on their source model;
  // map their motion records back to clip indexes so their bound music works too.
  function applyOwnMotionBgms(list) {
    if (!animClips || !rigState || !rigState.rig) return;
    var changed = false;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m || m.sourceModelId !== modelId) continue;
      if (!bgmFromMotionRecord(m)) continue;
      var idx = -1;
      if (m.legacyKey) {
        var mm = /^glb\|[^|]+\|(\d+)$/.exec(m.legacyKey);
        if (mm) idx = parseInt(mm[1], 10);
      }
      if (idx < 0 || idx >= animClips.length) {
        for (var k = 0; k < animClips.length; k++) {
          var cn = animClips[k] && animClips[k].name;
          if (cn && (cn === m.name || cn === m.originalName)) { idx = k; break; }
        }
      }
      if (idx < 0 || idx >= animClips.length) continue;
      animBgms[idx] = bgmFromMotionRecord(m);
      changed = true;
    }
    if (changed && animClipIndex >= 0 && animBgms[animClipIndex]) applyBgmForClip(false);
  }

  if ($('bgmVol')) {
    syncBgmVolumeUi();
    $('bgmVol').addEventListener('input', function () {
      var pct = parseInt(this.value, 10);
      if (!isFinite(pct)) return;
      setBgmVolume(pct / 100, true);
    });
    $('bgmVol').addEventListener('change', function () {
      if (bgmVolSaveTimer) { clearTimeout(bgmVolSaveTimer); bgmVolSaveTimer = 0; }
      persistBgmVolume();
    });
  }

  function clearAnimations() {
    stopBgm(true);
    animBgms = [];
    animMotionIds = [];
    if (animMixer) animMixer.stopAllAction();
    animMixer = null;
    animAction = null;
    animClips = null;
    animLabels = [];
    animClipIndex = -1;
    animPlaying = false;
    animSeeking = false;
    animPointerSeeking = false;
    if (animSeekHoldTimer) { clearTimeout(animSeekHoldTimer); animSeekHoldTimer = 0; }
    animProgressPaintAt = 0;
    rigState = null;
    elbowState = null;
    twistState = null;
    extMotions = null;
    extMotionCache = {};
    extMotionPending = false;
    extPoses = null;
    extPosePending = false;
    poseCaptureBusy = false;
    poseInitialBusy = false;
    poseCaptureSeq++;
    appliedPoseId = '';
    pendingInitialPoseId = '';
    clearHairSystem();
    var bar = $('animBar');
    if (bar) bar.hidden = true;
    var chips = $('abChips');
    if (chips) chips.innerHTML = '';
    var sel = $('abExt');
    if (sel) {
      sel.onchange = null;
      sel.innerHTML = '';
      sel.disabled = true;
    }
    var poseSel = $('abPose');
    if (poseSel) {
      poseSel.onchange = null;
      poseSel.innerHTML = '';
      poseSel.disabled = true;
    }
    var poseCap = $('abPoseCapture');
    if (poseCap) { poseCap.disabled = true; poseCap.textContent = '截取姿态'; }
    var poseDef = $('abPoseDefault');
    if (poseDef) { poseDef.disabled = true; poseDef.classList.remove('on'); poseDef.textContent = '设为初始'; }
    syncAnimProgress(true);
  }

  function currentAnimDuration() {
    var clip = (animClips && animClipIndex >= 0 && animClipIndex < animClips.length)
      ? animClips[animClipIndex] : null;
    var dur = clip && isFinite(clip.duration) ? Number(clip.duration) : 0;
    return dur > 0 ? dur : 0;
  }

  function formatAnimTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var tenths = Math.floor(sec * 10 + 1e-6);
    var minutes = Math.floor(tenths / 600);
    var rest = tenths - minutes * 600;
    var seconds = Math.floor(rest / 10);
    return minutes + ':' + (seconds < 10 ? '0' : '') + seconds + '.' + (rest % 10);
  }

  function syncAnimProgress(force) {
    var wrap = $('abTimeWrap');
    if (!wrap) return;
    var dur = currentAnimDuration();
    var hasAction = !!(animAction && dur > 0);
    if (wrap.hidden !== !hasAction) wrap.hidden = !hasAction;
    if (!hasAction) return;
    var slider = $('abTime');
    if (!slider) return;
    var nowMs = performance.now();
    if (!force) {
      if (animSeeking) return;
      if (nowMs - animProgressPaintAt < 90) return;
    }
    animProgressPaintAt = nowMs;
    var curEl = $('abTimeCur');
    var totalEl = $('abTimeTotal');
    var totalText = formatAnimTime(dur);
    if (totalEl && totalEl.textContent !== totalText) totalEl.textContent = totalText;
    var maxText = String(dur);
    if (slider.max !== maxText) slider.max = maxText;
    slider.disabled = false;
    var t = Number(animAction.time);
    if (!isFinite(t)) t = 0;
    if (t < 0) t = 0;
    if (t > dur) t = dur;
    if (!animSeeking) slider.value = String(t);
    var curText = formatAnimTime(t);
    if (curEl && curEl.textContent !== curText) curEl.textContent = curText;
    slider.setAttribute('aria-valuetext', curText + ' / ' + totalText);
  }

  function seekAnimTo(t) {
    if (!animAction) return;
    var dur = currentAnimDuration();
    if (!(dur > 0)) return;
    t = Number(t);
    if (!isFinite(t)) return;
    t = Math.max(0, Math.min(dur, t));
    // LoopRepeat maps exactly duration back to 0; keep the final frame visible while seeking.
    if (t >= dur) t = Math.max(0, dur - 0.0001);
    animAction.time = t;
    if (animMixer) animMixer.update(0);
    // Keep the optional looping BGM roughly aligned with the scrubbed motion.
    if (bgmAudio && bgmUrl) {
      var ad = bgmAudio.duration;
      if (isFinite(ad) && ad > 0) {
        try { bgmAudio.currentTime = t % ad; } catch (e) { /* ignore */ }
      }
    }
    syncAnimProgress(true);
  }

  function bindAnimProgressUi() {
    var slider = $('abTime');
    if (!slider) return;
    function releasePointerSeek() {
      if (!animPointerSeeking) return;
      animPointerSeeking = false;
      animSeeking = false;
      if (animSeekHoldTimer) { clearTimeout(animSeekHoldTimer); animSeekHoldTimer = 0; }
      syncAnimProgress(true);
    }
    slider.addEventListener('pointerdown', function () {
      animPointerSeeking = true;
      animSeeking = true;
      if (animSeekHoldTimer) { clearTimeout(animSeekHoldTimer); animSeekHoldTimer = 0; }
    });
    slider.addEventListener('input', function () {
      animSeeking = true;
      seekAnimTo(parseFloat(slider.value));
      if (animSeekHoldTimer) { clearTimeout(animSeekHoldTimer); animSeekHoldTimer = 0; }
      if (!animPointerSeeking) {
        // Keyboard steps do not always emit change; release the hold shortly after the last step.
        animSeekHoldTimer = setTimeout(function () {
          animSeekHoldTimer = 0;
          animSeeking = false;
          syncAnimProgress(true);
        }, 220);
      }
    });
    slider.addEventListener('change', function () {
      if (animPointerSeeking) return;
      if (animSeekHoldTimer) { clearTimeout(animSeekHoldTimer); animSeekHoldTimer = 0; }
      animSeeking = false;
      seekAnimTo(parseFloat(slider.value));
      syncAnimProgress(true);
    });
    slider.addEventListener('dblclick', function () {
      animSeeking = true;
      seekAnimTo(0);
      animSeeking = false;
      syncAnimProgress(true);
    });
    window.addEventListener('pointerup', releasePointerSeek);
    window.addEventListener('pointercancel', releasePointerSeek);
    window.addEventListener('blur', releasePointerSeek);
  }

  function updateAnimBar() {
    var items = $('abChips') ? $('abChips').querySelectorAll('.ab-item') : [];
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('active', !appliedPoseId && i === animClipIndex);
    }
    var play = $('abPlay');
    if (play) play.textContent = animPlaying ? '暂停' : '播放';
    syncAnimProgress(true);
  }

  function updateAnimBarVisibility() {
    var bar = $('animBar');
    if (!bar) return;
    var hasClips = !!(animClips && animClips.length);
    var hasRig = !!(rigState && rigState.hasSkin);
    var mainIds = ['abMainLabel', 'abPlay', 'abChips'];
    for (var i = 0; i < mainIds.length; i++) {
      var mel = $(mainIds[i]);
      if (mel) mel.style.display = hasClips ? '' : 'none';
    }
    var extIds = ['abSelectLine', 'abPoseCapture', 'abPoseDefault'];
    for (var j = 0; j < extIds.length; j++) {
      var eel = $(extIds[j]);
      if (eel) eel.style.display = hasRig ? '' : 'none';
    }
    bar.hidden = isThumb || !hasRig;
  }

  function renderAnimChips() {
    var chips = $('abChips');
    if (!chips) return;
    chips.innerHTML = '';
    // The embedded model card is view-only: replaying or switching motions
    // must not accumulate shortcut buttons that cover the model viewport.
    if (isEmbed) {
      chips.hidden = true;
      return;
    }
    chips.hidden = false;
    if (!animClips) return;
    animClips.forEach(function (clip, i) {
      var item = document.createElement('span');
      item.className = 'ab-item' + (i === animClipIndex ? ' active' : '');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = (animLabels && animLabels[i]) || clip.name || ('动作 ' + (i + 1));
      btn.title = '切换动作：' + btn.textContent;
      btn.addEventListener('click', function () { selectAnimClip(i); });
      item.appendChild(btn);
      chips.appendChild(item);
    });
  }

  function selectAnimClip(i) {
    if (!animMixer || !animClips || i < 0 || i >= animClips.length) return;
    if (appliedPoseId) {
      appliedPoseId = '';
      var poseSel = $('abPose');
      if (poseSel) poseSel.value = '';
    }
    if (animAction) animAction.stop();
    animClipIndex = i;
    animAction = animMixer.clipAction(animClips[i]);
    animAction.reset();
    animAction.setLoop(THREE.LoopRepeat, Infinity);
    animAction.clampWhenFinished = false;
    animAction.paused = false;
    animAction.play();
    animPlaying = true;
    animMixer.setTime(0);
    updateAnimBar();
    syncPoseBar();
    applyBgmForClip(true);
  }

  function toggleAnimPlay() {
    if (!animAction) {
      if (animClips && animClipIndex >= 0) selectAnimClip(animClipIndex);
      return;
    }
    animPlaying = !animPlaying;
    animAction.paused = !animPlaying;
    if (animPlaying && animMixer) animMixer.update(0);
    updateAnimBar();
    syncPoseBar();
    if (animPlaying) playBgmNow();
    else if (bgmAudio) { try { bgmAudio.pause(); } catch (e) { /* ignore */ } }
  }

  function detectRigState(gltf) {
    if (!model) return null;
    var hasSkin = false;
    model.traverse(function (o) { if (o.isSkinnedMesh) hasSkin = true; });
    if (!hasSkin) return { hasSkin: false, rig: null };
    var mbRig = null;
    try {
      var json = gltf && gltf.parser && gltf.parser.json;
      if (json && json.nodes) {
        for (var i = 0; i < json.nodes.length; i++) {
          var ex = json.nodes[i] && json.nodes[i].extras;
          if (ex && ex.mbRig) { mbRig = ex.mbRig; break; }
        }
      }
    } catch (e) { mbRig = null; }
    if (!mbRig) {
      model.traverse(function (o) {
        if (!mbRig && o.userData && o.userData.mbRig) mbRig = o.userData.mbRig;
      });
    }
    if (!mbRig || !Array.isArray(mbRig.bones) || !Array.isArray(mbRig.parents) ||
        mbRig.bones.length !== mbRig.parents.length) {
      return { hasSkin: true, rig: null };
    }
    var bones = mbRig.bones.slice();
    var parents = mbRig.parents.slice();
    var rest = {};
    var restM4 = {};
    var invRestM4 = {};
    for (var bi = 0; bi < bones.length; bi++) {
      var nm = bones[bi];
      var obj = model.getObjectByName(nm);
      if (!obj) return { hasSkin: true, rig: null };
      var p = obj.position.clone();
      var q = obj.quaternion.clone();
      var s = obj.scale.clone();
      rest[nm] = { p: p, q: q, s: s, obj: obj };
      restM4[nm] = new THREE.Matrix4().compose(p, q, s);
    }
    if (!rest.hip) return { hasSkin: true, rig: null };
    for (var bj = 0; bj < bones.length; bj++) {
      invRestM4[bones[bj]] = restM4[bones[bj]].clone().invert();
    }
    return {
      hasSkin: true,
      rig: { bones: bones, parents: parents, rest: rest, restM4: restM4, invRestM4: invRestM4 }
    };
  }

  function findExtMotion(key) {
    if (!extMotions) return null;
    for (var i = 0; i < extMotions.length; i++) {
      var m = extMotions[i];
      if (m.id === key) return m;
    }
    return null;
  }

  function addExternalClip(entry) {
    if (!model) return;
    if (!animMixer) animMixer = new THREE.AnimationMixer(model);
    if (!animClips) { animClips = []; animLabels = []; }
    var idx = animClips.indexOf(entry.clip);
    if (idx < 0) {
      animClips.push(entry.clip);
      animLabels.push(entry.label);
      animBgms.push(entry.bgm || null);
      animMotionIds.push(entry.motionId || null);
      idx = animClips.length - 1;
    } else if (entry.bgm) {
      animBgms[idx] = entry.bgm;
    }
    renderAnimChips();
    updateAnimBarVisibility();
    selectAnimClip(idx);
  }

  // The motion payload stores each recorded bone's absolute world rotation
  // (plus hip world position). Different exports may have different bind
  // poses and proportions, so we keep the source rotations, rebuild joint
  // positions by FK with the target skeleton's rest offsets (root delta
  // scaled by hip height), and let non-recorded bones (eyes/jaw/tongue) ride
  // on their nearest recorded ancestor exactly like the offline exporter.
  function buildExternalMotionClip(data, info) {
    if (!rigState || !rigState.rig) throw new Error('当前模型缺少骨骼信息，请重新导入旧格式 CUA 模型');
    var rig = rigState.rig;
    var bones = rig.bones, parents = rig.parents, rest = rig.rest;
    var times = (data && data.times) || [];
    var srcBones = (data && data.bones) || {};
    var nf = times.length;
    if (nf < 2) throw new Error('动作数据为空');
    var timesArr = new Float32Array(nf);
    var t0 = times[0];
    for (var ti = 0; ti < nf; ti++) timesArr[ti] = times[ti] - t0;
    var tLast = timesArr[nf - 1];
    if (!(tLast > 0)) throw new Error('动作时长无效');

    var nb = bones.length;
    var idxOf = {};
    for (var i = 0; i < nb; i++) idxOf[bones[i]] = i;
    var hipIdx = idxOf.hip;
    if (hipIdx === undefined) throw new Error('当前模型缺少 hip 骨骼');
    var recordedFlags = [];
    var recIdx = [];
    for (var j = 0; j < nb; j++) {
      var rflag = motionBoneRecorded(bones[j]);
      recordedFlags.push(rflag);
      if (rflag) recIdx.push(j);
    }
    if (!srcBones.hip || !srcBones.hip.rot || !srcBones.hip.pos) throw new Error('动作数据缺少 hip');
    for (var r = 0; r < recIdx.length; r++) {
      var rn = bones[recIdx[r]];
      if (!srcBones[rn] || !srcBones[rn].rot || srcBones[rn].rot.length !== nf * 4)
        throw new Error('动作缺少骨骼 ' + rn);
    }
    // Nearest recorded ancestor for the non-recorded bones.
    var ancName = {};
    for (var a = 0; a < nb; a++) {
      if (recordedFlags[a]) { ancName[bones[a]] = bones[a]; continue; }
      var pa = parents[a];
      ancName[bones[a]] = (pa >= 0 && pa < a) ? ancName[bones[pa]] : null;
    }
    // Rest offsets in each parent's local frame (target model proportions).
    var tloc = {};
    for (var b = 0; b < nb; b++) {
      var pb = parents[b];
      if (pb < 0) { tloc[bones[b]] = new THREE.Vector3(0, 0, 0); continue; }
      var pn = bones[pb];
      var v = rest[bones[b]].p.clone().sub(rest[pn].p);
      v.applyQuaternion(rest[pn].q.clone().invert());
      tloc[bones[b]] = v;
    }
    var srcRestHip = data.restHip || [0, 0, 0];
    var srcHipY = Math.abs(srcRestHip[1]) > 1e-6 ? Math.abs(srcRestHip[1]) : 1;
    var targetHipY = Math.abs(rest.hip.p.y) > 1e-6 ? Math.abs(rest.hip.p.y) : 1;
    var scalePos = targetHipY / srcHipY;

    var trackP = {}, trackQ = {};
    for (var bt = 0; bt < nb; bt++) {
      trackP[bones[bt]] = new Float32Array(nf * 3);
      trackQ[bones[bt]] = new Float32Array(nf * 4);
    }
    var curP = {}, curQ = {};
    for (var cp = 0; cp < nb; cp++) {
      curP[bones[cp]] = new THREE.Vector3();
      curQ[bones[cp]] = new THREE.Quaternion();
    }
    var tmpV = new THREE.Vector3();
    var tmpM = new THREE.Matrix4();
    var tmpP = new THREE.Vector3();
    var tmpQ = new THREE.Quaternion();
    var tmpS = new THREE.Vector3();
    var one = new THREE.Vector3(1, 1, 1);

    for (var f = 0; f < nf; f++) {
      var o3 = f * 3, o4 = f * 4;
      var hp = srcBones.hip.pos;
      for (var ri = 0; ri < recIdx.length; ri++) {
        var bi = recIdx[ri];
        var bn = bones[bi];
        var rotArr = srcBones[bn].rot;
        var q = curQ[bn];
        q.set(rotArr[o4], rotArr[o4 + 1], rotArr[o4 + 2], rotArr[o4 + 3]);
        q.normalize();
        var p = curP[bn];
        if (bi === hipIdx) {
          p.set(
            rest.hip.p.x + (hp[o3] - srcRestHip[0]) * scalePos,
            rest.hip.p.y + (hp[o3 + 1] - srcRestHip[1]) * scalePos,
            rest.hip.p.z + (hp[o3 + 2] - srcRestHip[2]) * scalePos
          );
        } else {
          var pbi = parents[bi];
          if (pbi < 0 || pbi >= nb) throw new Error('当前模型骨骼层级无效');
          var pbn = bones[pbi];
          tmpV.copy(tloc[bn]).applyQuaternion(curQ[pbn]);
          p.copy(curP[pbn]).add(tmpV);
        }
        var tp = trackP[bn], tq = trackQ[bn];
        tp[o3] = p.x; tp[o3 + 1] = p.y; tp[o3 + 2] = p.z;
        tq[o4] = q.x; tq[o4 + 1] = q.y; tq[o4 + 2] = q.z; tq[o4 + 3] = q.w;
      }
      var gAnc = {};
      for (var ni = 0; ni < nb; ni++) {
        if (recordedFlags[ni]) continue;
        var nn = bones[ni];
        var an = ancName[nn];
        var tp2 = trackP[nn], tq2 = trackQ[nn];
        if (!an) {
          tp2[o3] = rest[nn].p.x; tp2[o3 + 1] = rest[nn].p.y; tp2[o3 + 2] = rest[nn].p.z;
          tq2[o4] = rest[nn].q.x; tq2[o4 + 1] = rest[nn].q.y;
          tq2[o4 + 2] = rest[nn].q.z; tq2[o4 + 3] = rest[nn].q.w;
          continue;
        }
        var ga = gAnc[an];
        if (!ga) {
          ga = new THREE.Matrix4().compose(curP[an], curQ[an], one);
          gAnc[an] = ga;
        }
        tmpM.multiplyMatrices(ga, rig.invRestM4[an]).multiply(rig.restM4[nn]);
        tmpM.decompose(tmpP, tmpQ, tmpS);
        tmpQ.normalize();
        tp2[o3] = tmpP.x; tp2[o3 + 1] = tmpP.y; tp2[o3 + 2] = tmpP.z;
        tq2[o4] = tmpQ.x; tq2[o4 + 1] = tmpQ.y; tq2[o4 + 2] = tmpQ.z; tq2[o4 + 3] = tmpQ.w;
      }
    }

    var tracks = [];
    for (var b4 = 0; b4 < nb; b4++) {
      var n4 = bones[b4];
      var pp = trackP[n4], qq = trackQ[n4];
      for (var fi = 0; fi < nf * 3; fi++) if (!isFinite(pp[fi])) throw new Error('动作重定向得到无效坐标');
      for (var fj = 0; fj < nf * 4; fj++) if (!isFinite(qq[fj])) throw new Error('动作重定向得到无效旋转');
      tracks.push(new THREE.VectorKeyframeTrack(n4 + '.position', timesArr, pp));
      tracks.push(new THREE.QuaternionKeyframeTrack(n4 + '.quaternion', timesArr, qq));
    }
    var title = data.name || (info && info.name) || '动作';
    var label = (info && info.sourceModelName ? info.sourceModelName + ' · ' : '') + title;
    return {
      clip: new THREE.AnimationClip(label, tLast, tracks),
      label: label,
      bgm: bgmFromMotionRecord(info),
      motionId: (info && info.id) || null
    };
  }

  function onExtMotionChange() {
    var sel = $('abExt');
    if (!sel || !sel.value || extMotionPending) return;
    var key = sel.value;
    var info = findExtMotion(key);
    if (!info) { sel.value = ''; return; }
    if (extMotionCache[key]) {
      addExternalClip(extMotionCache[key]);
      sel.value = '';
      return;
    }
    if (!key) { sel.value = ''; return; }
    extMotionPending = true;
    sel.disabled = true;
    api('/api/motions/' + encodeURIComponent(key) + '/data').then(function (data) {
      extMotionPending = false;
      if (document.body.contains(sel)) { sel.disabled = false; sel.value = ''; }
      try {
        var entry = buildExternalMotionClip(data, info);
        extMotionCache[key] = entry;
        addExternalClip(entry);
      } catch (e) {
        showToast('动作不可用：' + (e && e.message ? e.message : e));
      }
    }).catch(function (e) {
      extMotionPending = false;
      if (document.body.contains(sel)) { sel.disabled = false; sel.value = ''; }
      showToast('载入动作失败：' + (e && e.message ? e.message : e));
    });
  }

  function setupExternalMotionUI() {
    var sel = $('abExt');
    if (!sel) return;
    sel.onchange = null;
    sel.innerHTML = '';
    sel.disabled = true;
    var opt = document.createElement('option');
    opt.value = '';
    if (!rigState || !rigState.hasSkin) {
      opt.textContent = '无骨骼';
      sel.appendChild(opt);
      updateAnimBarVisibility();
      return;
    }
    if (!rigState.rig) {
      opt.textContent = '需重新导入此模型';
      sel.title = '此模型由旧版转换器导入，缺少骨骼父子信息；重新导入原旧格式 CUA 导出即可使用动作库';
      sel.appendChild(opt);
      updateAnimBarVisibility();
      return;
    }
    opt.textContent = '加载中…';
    sel.appendChild(opt);
    sel.title = '把动作库中的动作套用到当前模型';
    var rid = modelId;
    api('/api/motions').then(function (res) {
      if (rid !== modelId) return;
      var list = (res && res.motions) || [];
      applyOwnMotionBgms(list);
      list = list.filter(function (m) {
        return m && m.id && m.sourceModelId !== modelId;
      });
      extMotions = list;
      sel.innerHTML = '';
      if (!list.length) {
        var none = document.createElement('option');
        none.value = '';
        none.textContent = '动作库为空（主界面「动作库」可导入 .p2cm）';
        sel.appendChild(none);
        sel.disabled = true;
        updateAnimBarVisibility();
        return;
      }
      var ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '套用动作库动作…';
      sel.appendChild(ph);
      var groups = {};
      var order = [];
      list.forEach(function (m) {
        var gk = m.sourceModelName || '独立动作';
        var og = groups[gk];
        if (!og) {
          og = document.createElement('optgroup');
          og.label = gk;
          groups[gk] = og;
          order.push(og);
        }
        var o = document.createElement('option');
        o.value = m.id;
        o.textContent = m.name || '动作';
        if (m.frames) {
          o.title = o.textContent + ' · ' + m.frames + ' 帧' +
            (m.duration ? ' · ' + Number(m.duration).toFixed(1) + ' 秒' : '');
        }
        og.appendChild(o);
      });
      order.forEach(function (og) { sel.appendChild(og); });
      sel.disabled = false;
      sel.onchange = onExtMotionChange;
      updateAnimBarVisibility();
    }).catch(function () {
      if (rid !== modelId) return;
      sel.innerHTML = '';
      var bad = document.createElement('option');
      bad.value = '';
      bad.textContent = '动作库不可用';
      sel.appendChild(bad);
      sel.disabled = true;
      updateAnimBarVisibility();
    });
  }

  // ---- POSE library: capture paused playback, retarget, initial pose -------
  var poseCaptureSeq = 0;

  function findExtPose(id) {
    if (!extPoses) return null;
    for (var i = 0; i < extPoses.length; i++) {
      if (extPoses[i].id === id) return extPoses[i];
    }
    return null;
  }

  // A POSE is one frozen frame. Reuse the motion retargeter with two identical
  // keyframes, then copy only the first frame onto the skeleton. This keeps
  // POSE and motion playback on exactly the same world-rotation/+FK path.
  function applyPoseSnapshot(data, info) {
    if (!rigState || !rigState.rig)
      throw new Error('当前模型缺少骨骼信息，请重新导入旧格式 CUA 模型');
    if (!data || !data.bones) throw new Error('姿态数据为空');
    // Expand the single snapshot to the two identical keyframes expected by
    // the motion retargeter.
    var twoFrameBones = {};
    for (var bn in data.bones) {
      if (!Object.prototype.hasOwnProperty.call(data.bones, bn)) continue;
      var srcBone = data.bones[bn] || {};
      if (!srcBone.rot || srcBone.rot.length !== 4) continue;
      var two = { rot: srcBone.rot.concat(srcBone.rot) };
      if (srcBone.pos && srcBone.pos.length === 3) two.pos = srcBone.pos.concat(srcBone.pos);
      twoFrameBones[bn] = two;
    }
    var motionLike = {
      name: data.name || (info && info.name) || 'POSE',
      restHip: data.restHip || [0, 0, 0],
      bones: twoFrameBones,
      times: [0, 1]
    };
    var entry = buildExternalMotionClip(motionLike, info || {});
    if (animMixer) animMixer.stopAllAction();
    animAction = null;
    animPlaying = false;
    stopBgm(true);
    var rig = rigState.rig;
    var tracks = entry.clip && entry.clip.tracks ? entry.clip.tracks : [];
    for (var i = 0; i < tracks.length; i++) {
      var tr = tracks[i];
      var dot = tr.name.lastIndexOf('.');
      if (dot <= 0) continue;
      var bn = tr.name.slice(0, dot);
      var prop = tr.name.slice(dot + 1);
      var ro = rig.rest[bn];
      var obj = (ro && ro.obj) || (model && model.getObjectByName(bn));
      if (!obj || !tr.values || tr.values.length < (prop === 'quaternion' ? 4 : 3)) continue;
      if (prop === 'position') {
        obj.position.set(tr.values[0], tr.values[1], tr.values[2]);
      } else if (prop === 'quaternion') {
        obj.quaternion.set(tr.values[0], tr.values[1], tr.values[2], tr.values[3]);
        obj.quaternion.normalize();
      }
    }
    if (model) model.updateMatrixWorld(true);
    // Hair joints are authored in the model's original rest space. Re-seat
    // them relative to the new head pose so the strands move with the head
    // instead of staying at the previous (T-pose) attachment position.
    if (hairSystem) resetHairToHead();
  }

  function restoreRestPose() {
    if (!rigState || !rigState.rig) {
      showToast('当前模型缺少骨骼信息，无法恢复原始姿态');
      return;
    }
    if (animMixer) animMixer.stopAllAction();
    animAction = null;
    animPlaying = false;
    stopBgm(true);
    var rig = rigState.rig;
    for (var i = 0; i < rig.bones.length; i++) {
      var bn = rig.bones[i];
      var ro = rig.rest[bn];
      if (!ro) continue;
      var obj = ro.obj || (model && model.getObjectByName(bn));
      if (!obj) continue;
      obj.position.copy(ro.p);
      obj.quaternion.copy(ro.q);
      obj.scale.copy(ro.s);
    }
    if (model) model.updateMatrixWorld(true);
    if (hairSystem) resetHairToHead();
    appliedPoseId = '';
    var sel = $('abPose');
    if (sel) sel.value = '__rest__';
    updateAnimBar();
    syncPoseBar();
  }

  function syncPoseBar() {
    var cap = $('abPoseCapture');
    var def = $('abPoseDefault');
    var sel = $('abPose');
    var hasRig = !!(rigState && rigState.hasSkin && rigState.rig);
    if (cap) {
      cap.disabled = !hasRig || poseCaptureBusy || !animAction || !animClips || animClipIndex < 0;
      cap.textContent = poseCaptureBusy ? '截取中…' : '截取姿态';
    }
    if (def) {
      var isAppliedDefault = !!appliedPoseId && appliedPoseId === initialPoseId;
      def.disabled = !hasRig || !appliedPoseId || poseInitialBusy;
      def.classList.toggle('on', isAppliedDefault);
      def.textContent = poseInitialBusy ? '更新缩略图…' : (isAppliedDefault ? '取消初始' : '设为初始');
      def.title = isAppliedDefault
        ? '取消后，当前模型加载时显示自身原始姿态（通常是 T-Pose），并更新当前模型的缩略图'
        : '把当前 POSE 设为当前模型加载时的初始姿态（不影响其他模型），并更新当前模型的缩略图';
    }
    if (sel && appliedPoseId && sel.value !== appliedPoseId) sel.value = appliedPoseId;
  }

  function onPoseChange() {
    var sel = $('abPose');
    if (!sel) return;
    var id = sel.value;
    if (!id) return;
    if (id === '__rest__') {
      restoreRestPose();
      return;
    }
    if (extPosePending) return;
    var info = findExtPose(id);
    if (!info) { sel.value = appliedPoseId || ''; return; }
    var rid = modelId, seq = modelSeq;
    extPosePending = true;
    sel.disabled = true;
    function apply(data) {
      if (rid !== modelId || seq !== modelSeq) return;
      extPosePending = false;
      if (!document.body.contains(sel)) return;
      sel.disabled = false;
      try {
        applyPoseSnapshot(data, info);
        appliedPoseId = id;
        sel.value = id;
        updateAnimBar();
        syncPoseBar();
        showToast('已套用 POSE「' + (info.name || '姿态') + '」');
      } catch (e) {
        sel.value = appliedPoseId || '';
        syncPoseBar();
        showToast('POSE 不可用：' + (e && e.message ? e.message : e));
      }
    }
    if (posePayloadCache[id]) {
      apply(posePayloadCache[id]);
      return;
    }
    api('/api/poses/' + encodeURIComponent(id) + '/data').then(function (data) {
      posePayloadCache[id] = data;
      apply(data);
    }).catch(function (e) {
      if (rid !== modelId || seq !== modelSeq) return;
      extPosePending = false;
      if (document.body.contains(sel)) {
        sel.disabled = false;
        sel.value = appliedPoseId || '';
      }
      showToast('载入 POSE 失败：' + (e && e.message ? e.message : e));
    });
  }

  // Render the same 720x900 composition the thumbnail page uses, but from the
  // live viewer (no second browser/model load). The main camera and viewport
  // are restored in the same task so the user never sees the temporary size.
  function renderThumbnailPngFromViewer() {
    if (!model || !renderer) return '';
    if (twistState && window.MBElbowTools) window.MBElbowTools.updateTwistHelpers(twistState);
    if (elbowState && window.MBElbowTools) window.MBElbowTools.update(elbowState);
    var W = 720, H = 900;
    var box = new THREE.Box3().setFromObject(model);
    if (box.isEmpty()) return '';
    var center = box.getCenter(new THREE.Vector3());
    var size = box.getSize(new THREE.Vector3());
    var radius = Math.max(size.x, size.y, size.z) * 0.5;
    var target = center.clone();
    var face = currentFaceFrame();
    var dir = new THREE.Vector3(0, 0, 1);
    if (face) {
      target.x = face.mid.x;
      target.z = face.mid.z;
      dir = cameraYawDirection(face);
    }
    var vfov = camera.fov * Math.PI / 180;
    var aspect = W / H;
    var distY = (size.y * 0.5) / Math.tan(vfov / 2);
    var distX = (size.x * 0.5) / Math.tan(vfov / 2) / aspect;
    var dist = Math.max(distY, distX * THUMB_FIT_MARGIN) * THUMB_FIT_MARGIN;
    if (!isFinite(dist) || dist <= 0) dist = radius * 3 + 0.1;
    var tcam = new THREE.PerspectiveCamera(camera.fov, aspect, Math.max(0.001, dist * 0.005), dist * 60);
    tcam.position.copy(target).addScaledVector(dir, dist);
    tcam.lookAt(target);
    tcam.updateProjectionMatrix();
    tcam.updateMatrixWorld(true);

    var prevPr = renderer.getPixelRatio();
    var prevSize = renderer.getSize(new THREE.Vector2());
    var prevTarget = renderer.getRenderTarget();
    var dataUrl = '';
    renderer.setRenderTarget(null);
    renderer.setPixelRatio(1);
    renderer.setSize(W, H, false);
    try {
      renderer.render(scene, tcam);
      var out = document.createElement('canvas');
      out.width = W; out.height = H;
      var ctx = out.getContext('2d');
      if (bgState && bgState.color) {
        ctx.fillStyle = bgState.color;
        ctx.fillRect(0, 0, W, H);
      } else {
        // Same built-in backdrop as body.thumb in viewer.html.
        var cx = W * 0.5, cy = H * 0.1, rx = W * 1.15, ry = H * 0.85;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.scale(rx, ry);
        var grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
        grad.addColorStop(0, '#46506a');
        grad.addColorStop(0.36, '#283043');
        grad.addColorStop(0.72, '#141821');
        grad.addColorStop(1, '#0a0c11');
        ctx.fillStyle = grad;
        ctx.fillRect(-cx / rx, -cy / ry, W / rx, H / ry);
        ctx.restore();
      }
      ctx.drawImage(renderer.domElement, 0, 0, W, H);
      dataUrl = out.toDataURL('image/png');
    } finally {
      renderer.setRenderTarget(prevTarget || null);
      renderer.setPixelRatio(prevPr);
      renderer.setSize(prevSize.x, prevSize.y, false);
      renderer.render(scene, camera);
    }
    return dataUrl;
  }

  function dataUrlToBlob(dataUrl) {
    var m = /^data:image\/png;base64,(.+)$/.exec(dataUrl || '');
    if (!m) return null;
    var bin = atob(m[1]);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: 'image/png' });
  }

  function updateThumbnailFromViewer(rid) {
    var blob = null;
    try {
      var png = renderThumbnailPngFromViewer();
      if (png) blob = dataUrlToBlob(png);
    } catch (e) {
      console.warn('viewer thumbnail render failed', e);
    }
    var upload = blob
      ? api('/api/models/' + encodeURIComponent(rid) + '/thumbnail', {
          method: 'POST',
          headers: { 'Content-Type': 'image/png' },
          body: blob
        }).then(function () { return { direct: true }; })
      : Promise.reject(new Error('本地缩略图渲染失败'));
    return upload.catch(function () {
      // Fall back to the existing headless thumbnail job if the fast path fails.
      return api('/api/models/' + encodeURIComponent(rid) + '/thumbnail', { method: 'POST' })
        .then(function () { return { direct: false }; });
    });
  }

  function onPoseDefaultClick() {
    if (!appliedPoseId || poseInitialBusy) return;
    var id = appliedPoseId;
    var enable = id !== initialPoseId;
    var rid = modelId, seq = modelSeq;
    poseInitialBusy = true;
    syncPoseBar();
    api('/api/models/' + encodeURIComponent(rid) + '/initial-pose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poseId: enable ? id : '' })
    }).then(function (res) {
      if (rid !== modelId || seq !== modelSeq) return null;
      initialPoseId = (res && res.initialPoseId) || '';
      loadPoseOptions();
      if (!enable) {
        // Clearing the initial POSE only changes the setting; do not enqueue
        // or render a new thumbnail. The existing thumbnail is left as-is.
        return { skippedThumb: true };
      }
      return updateThumbnailFromViewer(rid).then(function (out) {
        return { out: out, thumbError: false };
      }, function (e) {
        return { out: null, thumbError: true, error: e };
      });
    }).then(function (result) {
      if (rid !== modelId || seq !== modelSeq || !result) return;
      poseInitialBusy = false;
      syncPoseBar();
      loadPoseOptions();
      if (result.skippedThumb) {
        showToast('已取消当前模型初始姿态');
        return;
      }
      var msg = '已设为当前模型加载初始姿态';
      if (result.thumbError) {
        showToast(msg + '，但缩略图更新失败：' + (result.error && result.error.message ? result.error.message : result.error));
      } else {
        showToast(msg + (result.out.direct ? '，已更新缩略图' : '，缩略图正在后台更新…'));
      }
    }).catch(function (e) {
      if (rid !== modelId || seq !== modelSeq) return;
      poseInitialBusy = false;
      syncPoseBar();
      showToast('设置初始姿态失败：' + (e && e.message ? e.message : e));
    });
  }

  function loadPoseOptions() {
    var sel = $('abPose');
    if (!sel) return;
    if (!rigState || !rigState.rig) {
      sel.innerHTML = '';
      var bad = document.createElement('option');
      bad.value = '';
      bad.textContent = rigState && rigState.hasSkin ? '需重新导入此模型' : '无骨骼';
      sel.appendChild(bad);
      sel.disabled = true;
      syncPoseBar();
      return;
    }
    var rid = modelId, seq = modelSeq;
    api('/api/poses').then(function (res) {
      if (rid !== modelId || seq !== modelSeq || !document.body.contains(sel)) return;
      var list = (res && res.poses) || [];
      extPoses = list;
      var keep = appliedPoseId || (sel.value === '__rest__' ? '__rest__' : '');
      sel.innerHTML = '';
      var ph = document.createElement('option');
      ph.value = '';
      ph.textContent = list.length ? '套用 POSE…' : 'POSE 库为空（暂停动作后截取）';
      sel.appendChild(ph);
      var restOpt = document.createElement('option');
      restOpt.value = '__rest__';
      restOpt.textContent = '恢复原始姿态';
      sel.appendChild(restOpt);
      if (list.length) {
        var og = document.createElement('optgroup');
        og.label = 'POSE 库';
        list.forEach(function (p) {
          var o = document.createElement('option');
          o.value = p.id;
          o.textContent = (p.name || 'POSE') + (p.id === initialPoseId ? '（当前初始）' : '');
          o.title = p.sourceModelName ? ('来源模型：' + p.sourceModelName) : 'POSE';
          og.appendChild(o);
        });
        sel.appendChild(og);
      }
      sel.disabled = false;
      sel.onchange = onPoseChange;
      if (keep === '__rest__') {
        sel.value = '__rest__';
      } else if (keep && list.some(function (p) { return p.id === keep; })) {
        sel.value = keep;
      } else {
        sel.value = '';
        if (appliedPoseId && !extPoses.some(function (p) { return p.id === appliedPoseId; }))
          appliedPoseId = '';
      }
      syncPoseBar();
    }).catch(function () {
      if (rid !== modelId || seq !== modelSeq || !document.body.contains(sel)) return;
      sel.innerHTML = '';
      var ph = document.createElement('option');
      ph.value = '';
      ph.textContent = 'POSE 库不可用';
      sel.appendChild(ph);
      var restOpt = document.createElement('option');
      restOpt.value = '__rest__';
      restOpt.textContent = '恢复原始姿态';
      sel.appendChild(restOpt);
      sel.value = appliedPoseId || '';
      sel.disabled = false;
      sel.onchange = onPoseChange;
      syncPoseBar();
    });
  }

  function setupPoseUI() {
    var sel = $('abPose');
    if (!sel) return;
    sel.onchange = null;
    sel.innerHTML = '';
    var opt = document.createElement('option');
    opt.value = '';
    if (!rigState || !rigState.hasSkin) {
      opt.textContent = '无骨骼';
      sel.appendChild(opt);
      sel.disabled = true;
      syncPoseBar();
      return;
    }
    if (!rigState.rig) {
      opt.textContent = '需重新导入此模型';
      sel.title = '此模型由旧版转换器导入，缺少骨骼父子信息；重新导入原旧格式 CUA 导出即可使用 POSE 库';
      sel.appendChild(opt);
      sel.disabled = true;
      syncPoseBar();
      return;
    }
    opt.textContent = '加载中…';
    sel.appendChild(opt);
    sel.disabled = true;
    sel.title = '把 POSE 库中的姿态套用到当前人物，替代原始的 T-Pose';
    loadPoseOptions();
    syncPoseBar();
  }

  function captureCurrentPose() {
    if (isThumb || poseCaptureBusy) return;
    if (!rigState || !rigState.rig) {
      showToast('当前模型缺少骨骼信息，无法截取姿态');
      return;
    }
    if (!animAction || !animClips || animClipIndex < 0) {
      showToast('请先播放动作并暂停，再截取当前姿态');
      return;
    }
    if (animPlaying) toggleAnimPlay();
    if (animPlaying) return;
    var rig = rigState.rig;
    if (!rig.rest.hip) {
      showToast('当前角色缺少 hip 骨骼，无法截取姿态');
      return;
    }
    var bones = {};
    for (var i = 0; i < rig.bones.length; i++) {
      var bn = rig.bones[i];
      if (!motionBoneRecorded(bn)) continue;
      var ro = rig.rest[bn];
      var obj = ro && ro.obj;
      if (!obj) continue;
      var q = obj.quaternion;
      if (!isFinite(q.x) || !isFinite(q.y) || !isFinite(q.z) || !isFinite(q.w)) continue;
      var rec = { rot: [q.x, q.y, q.z, q.w] };
      if (bn === 'hip') {
        var hp = obj.position;
        if (!isFinite(hp.x) || !isFinite(hp.y) || !isFinite(hp.z)) continue;
        rec.pos = [hp.x, hp.y, hp.z];
      }
      bones[bn] = rec;
    }
    if (!bones.hip || !bones.hip.pos) {
      showToast('当前角色缺少 hip 骨骼，无法截取姿态');
      return;
    }
    var clip = animClips[animClipIndex];
    var label = (animLabels && animLabels[animClipIndex]) || (clip && clip.name) || '动作';
    var shortLabel = label.length > 64 ? label.slice(0, 64) + '…' : label;
    var now = new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var stamp = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
    var payload = {
      name: shortLabel + ' · ' + stamp,
      sourceModelId: modelId,
      sourceModelName: (summaryInfo && summaryInfo.name) || '',
      sourceMotionId: (animMotionIds && animMotionIds[animClipIndex]) || null,
      sourceMotionName: label,
      sourceTime: animAction ? (animAction.time || 0) : 0,
      restHip: rig.rest.hip.p.toArray(),
      bones: bones
    };
    var rid = modelId, seq = modelSeq;
    var reqSeq = ++poseCaptureSeq;
    poseCaptureBusy = true;
    syncPoseBar();
    api('/api/poses/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (reqSeq === poseCaptureSeq) poseCaptureBusy = false;
      if (rid !== modelId || seq !== modelSeq || reqSeq !== poseCaptureSeq) return;
      syncPoseBar();
      var pose = res && res.pose;
      showToast('已截取姿态「' + ((pose && pose.name) || 'POSE') + '」到 POSE 库');
      loadPoseOptions();
    }).catch(function (e) {
      if (reqSeq === poseCaptureSeq) poseCaptureBusy = false;
      if (rid !== modelId || seq !== modelSeq || reqSeq !== poseCaptureSeq) return;
      syncPoseBar();
      showToast('截取姿态失败：' + (e && e.message ? e.message : e));
    });
  }

  function setupAnimations(gltf) {
    clearAnimations();
    rigState = detectRigState(gltf);
    var clips = (gltf && gltf.animations) ? gltf.animations : [];
    animClips = [];
    animLabels = [];
    animBgms = [];
    animMotionIds = [];
    for (var ci = 0; ci < clips.length; ci++) {
      animClips.push(clips[ci]);
      animLabels.push(clips[ci].name || ('动作 ' + (ci + 1)));
      animBgms.push(null);
      animMotionIds.push(null);
    }
    if (animClips.length && model) animMixer = new THREE.AnimationMixer(model);
    // The configured initial POSE is per model and must be applied only after
    // setupHairSystem()/setupSkinPipeline() captured the true rest pose.
    pendingInitialPoseId = (initialPoseId && posePayloadCache[initialPoseId]) ? initialPoseId : '';
    if (isThumb) {
      // Defer the first embedded animation frame until after the hair system
      // has recorded the true rest pose; otherwise hair bones stay at T-pose
      // while the body is posed. A configured initial POSE takes priority.
      animClipIndex = (!pendingInitialPoseId && animClips.length) ? 0 : -1;
      return;
    }
    animClipIndex = animClips.length ? 0 : -1;
    renderAnimChips();
    setupExternalMotionUI();
    setupPoseUI();
    updateAnimBarVisibility();
    updateAnimBar();
    syncPoseBar();
  }

  // Called by onModelLoaded after hair/skin setup, immediately before framing.
  function applyDeferredInitialPose() {
    var pid = pendingInitialPoseId;
    pendingInitialPoseId = '';
    var applied = false;
    if (pid && posePayloadCache[pid]) {
      try {
        var data = posePayloadCache[pid];
        applyPoseSnapshot(data, { id: pid, name: data.name || 'POSE' });
        appliedPoseId = pid;
        applied = true;
      } catch (e) {
        console.warn('initial pose unavailable', e);
        appliedPoseId = '';
      }
    }
    updateAnimBar();
    syncPoseBar();
    if (!applied && isThumb) {
      // Headless thumbnails are static: apply the first embedded animation
      // frame after rest/hair setup, then let the hair follow the posed head.
      if (animClips && animClips.length && animMixer) {
        animClipIndex = 0;
        animAction = animMixer.clipAction(animClips[0]);
        animAction.reset();
        animAction.play();
        animMixer.setTime(0);
        animAction.paused = true;
        if (hairSystem) resetHairToHead();
      }
    } else if (!isThumb && !applied && animClips && animClips.length) {
      selectAnimClip(0);
    }
  }
  if ($('abPlay')) $('abPlay').addEventListener('click', toggleAnimPlay);
  bindAnimProgressUi();
  if ($('abPoseCapture')) $('abPoseCapture').addEventListener('click', captureCurrentPose);
  if ($('abPoseDefault')) $('abPoseDefault').addEventListener('click', onPoseDefaultClick);

  function applyAmbient(v) {
    v = clamp(v, 0, 3);
    ambientMult = v;
    hemiLight.intensity = hemiBase * v;
    envIntensity = 0.5 * v;
    if (model) {
      model.traverse(function (o) {
        if (!o.isMesh) return;
        var ms = Array.isArray(o.material) ? o.material : [o.material];
        ms.forEach(function (m) {
          if (m && 'envMapIntensity' in m)
            m.envMapIntensity = envIntensity * ((m.userData && m.userData.__mbReflect) || 1);
        });
      });
      for (var oi = 0; oi < reflectOverlays.length; oi++) {
        var ou = reflectOverlays[oi];
        if (ou.ovMat) ou.ovMat.envMapIntensity = envIntensity * ou.reflect * ou.factor;
      }
    }
  }

  // ---- lighting panel -----------------------------------------------------
  var rigCtl = {};
  var applying = false;
  var state = {
    loaded: false,
    source: 'builtin',
    config: cloneCfg(BUILTIN),
    builtin: cloneCfg(BUILTIN),
    hasModel: false,
    hasGlobal: false,
    warnings: []
  };

  (function buildLightControls() {
    var rows = $('ltRows');
    rows.innerHTML = '';
    lightRig.forEach(function (g) {
      var row = document.createElement('div');
      row.className = 'lt-row';
      var nm = document.createElement('span');
      nm.className = 'lt-name'; nm.textContent = g.name;
      var rg = document.createElement('input');
      rg.type = 'range'; rg.min = '0'; rg.max = '3'; rg.step = '0.05'; rg.value = '1';
      rg.title = g.name + '亮度倍数（0 关闭，1 默认）';
      var val = document.createElement('span');
      val.className = 'lt-val'; val.textContent = '1.00';
      var col = document.createElement('input');
      col.type = 'color'; col.title = g.name + '颜色'; col.value = defaultColorHex(g);
      row.appendChild(nm); row.appendChild(rg); row.appendChild(val); row.appendChild(col);
      rows.appendChild(row);
      rigCtl[g.id] = { g: g, rg: rg, val: val, col: col };
      rg.addEventListener('input', function () {
        var m = parseFloat(rg.value);
        val.textContent = m.toFixed(2);
        applyGroupIntensity(g, m);
        if (!applying) updateDirty();
      });
      col.addEventListener('input', function () {
        applyGroupColor(g, col.value);
        if (!applying) updateDirty();
      });
    });

    function addSceneRow(name, title, min, max, step, onInput) {
      var row = document.createElement('div');
      row.className = 'lt-row';
      var nm = document.createElement('span');
      nm.className = 'lt-name'; nm.textContent = name;
      var rg = document.createElement('input');
      rg.type = 'range'; rg.min = String(min); rg.max = String(max); rg.step = String(step);
      rg.title = title;
      var val = document.createElement('span');
      val.className = 'lt-val';
      var sp = document.createElement('span');
      sp.className = 'lt-sp';
      row.appendChild(nm); row.appendChild(rg); row.appendChild(val); row.appendChild(sp);
      rows.appendChild(row);
      var ctl = {
        rg: rg,
        val: val,
        set: function (v) {
          v = Number(v);
          rg.value = String(v);
          val.textContent = v.toFixed(2);
          onInput(v);
        }
      };
      rg.addEventListener('input', function () {
        var v = parseFloat(rg.value);
        val.textContent = v.toFixed(2);
        onInput(v);
        if (!applying) updateDirty();
      });
      return ctl;
    }
    rigCtl.ambient = addSceneRow('环境光', '环境反射与半球补光倍数（0 关闭，1 默认）', 0, 3, 0.05, function (v) { applyAmbient(v); });
    rigCtl.exposure = addSceneRow('曝光', '整体曝光（ACES 色调映射）', 0.3, 2.0, 0.02, function (v) { renderer.toneMappingExposure = v; });
  })();

  function panelConfig() {
    return {
      version: 1,
      lights: lightRig.map(function (g) {
        var c = rigCtl[g.id];
        return {
          id: g.id,
          m: round2(clamp(parseFloat(c.rg.value) || 0, 0, 3)),
          c: String(c.col.value).toLowerCase()
        };
      }),
      ambient: round2(clamp(parseFloat(rigCtl.ambient.rg.value) || 0, 0, 3)),
      exposure: round2(clamp(parseFloat(rigCtl.exposure.rg.value) || 0.94, 0.3, 2.0))
    };
  }

  function cfgSignature(cfg) {
    if (!cfg) return '';
    var parts = lightRig.map(function (g) {
      var it = findLight(cfg, g.id);
      var m = it && typeof it.m === 'number' && isFinite(it.m) ? round2(clamp(it.m, 0, 3)) : 1;
      var c = it && /^#[0-9a-fA-F]{6}$/.test(it.c || '') ? String(it.c).toLowerCase() : defaultColorHex(g);
      return g.id + ':' + m.toFixed(2) + ':' + c;
    });
    var amb = typeof cfg.ambient === 'number' && isFinite(cfg.ambient) ? round2(clamp(cfg.ambient, 0, 3)) : 1;
    var exp = typeof cfg.exposure === 'number' && isFinite(cfg.exposure) ? round2(clamp(cfg.exposure, 0.3, 2.0)) : 0.94;
    return parts.join(',') + '|' + amb.toFixed(2) + '|' + exp.toFixed(2);
  }

  function updateDirty() {
    if (isThumb) return;
    var dirty = state.loaded && cfgSignature(panelConfig()) !== cfgSignature(state.config);
    $('ltDirty').hidden = !dirty;
  }
  function setStatus(msg, kind) {
    var el = $('ltStatus');
    el.textContent = msg || '';
    el.className = 'lt-status' + (kind ? ' ' + kind : '');
  }
  function setSourceBadge(src) {
    var labels = { model: '模型专属', global: '全局默认', builtin: '内置默认' };
    var el = $('ltSource');
    el.textContent = labels[src] || '—';
    el.className = 'src-pill ' + (src || 'builtin');
  }

  // ---- viewer background colour (model > machine default > builtin gradient)
  var bgState = { color: null, source: 'builtin', defaultColor: '' };
  var BG_HEX_RX = /^#[0-9a-f]{6}$/;
  function applyViewerBackground(hex) {
    var h = typeof hex === 'string' && BG_HEX_RX.test(hex.toLowerCase()) ? hex.toLowerCase() : '';
    document.documentElement.style.background = h;
    document.body.style.background = h;
    applyVeilBackground(h);
  }
  function syncBgControls() {
    var col = $('ltBgColor'), val = $('ltBgVal'), rst = $('ltBgReset');
    if (!col) return;
    col.value = bgState.color || bgState.defaultColor || '#1c2230';
    if (val) {
      val.textContent = bgState.source === 'model' ? bgState.color
        : (bgState.source === 'default' ? '默认 ' + bgState.defaultColor : '内置渐变');
      val.title = '当前背景：' + val.textContent;
    }
    if (rst) rst.hidden = bgState.source !== 'model';
  }
  function applyBackgroundState(res) {
    var c = res && typeof res.color === 'string' ? res.color.toLowerCase() : '';
    var d = res && typeof res.defaultColor === 'string' ? res.defaultColor.toLowerCase() : '';
    bgState = {
      color: BG_HEX_RX.test(c) ? c : null,
      source: (res && res.source) || 'builtin',
      defaultColor: BG_HEX_RX.test(d) ? d : ''
    };
    applyViewerBackground(bgState.color);
    if (!isThumb) syncBgControls();
  }

  function applyConfig(cfg) {
    applying = true;
    try {
      lightRig.forEach(function (g) {
        var it = findLight(cfg, g.id);
        var c = rigCtl[g.id];
        var m = it && typeof it.m === 'number' && isFinite(it.m) ? clamp(it.m, 0, 3) : 1;
        var hex = it && /^#[0-9a-fA-F]{6}$/.test(it.c || '') ? String(it.c).toLowerCase() : defaultColorHex(g);
        c.rg.value = String(m);
        c.val.textContent = m.toFixed(2);
        c.col.value = hex;
        applyGroupIntensity(g, m);
        applyGroupColor(g, hex);
      });
      var amb = typeof cfg.ambient === 'number' && isFinite(cfg.ambient) ? clamp(cfg.ambient, 0, 3) : 1;
      rigCtl.ambient.set(amb);
      var exp = typeof cfg.exposure === 'number' && isFinite(cfg.exposure) ? clamp(cfg.exposure, 0.3, 2.0) : 0.94;
      rigCtl.exposure.set(exp);
    } finally {
      applying = false;
    }
    updateDirty();
  }

  function applyLightingState(res) {
    state.loaded = true;
    state.source = res && res.source ? res.source : 'builtin';
    state.config = cloneCfg(res && res.config ? res.config : BUILTIN);
    state.builtin = cloneCfg(res && res.builtin ? res.builtin : BUILTIN);
    state.hasModel = !!(res && res.hasModel);
    state.hasGlobal = !!(res && res.hasGlobal);
    state.warnings = (res && res.warnings) || [];
    applyConfig(state.config);
    setSourceBadge(state.source);
    $('btnClearModel').hidden = isThumb || !state.hasModel;
    if (state.warnings.length) setStatus(state.warnings.join('；'), 'warn');
    else setStatus('', '');
  }

  function refreshLightingMeta(res) {
    state.loaded = true;
    state.source = res && res.source ? res.source : state.source;
    state.config = cloneCfg(res && res.config ? res.config : state.config);
    state.builtin = cloneCfg(res && res.builtin ? res.builtin : state.builtin);
    state.hasModel = !!(res && res.hasModel);
    state.hasGlobal = !!(res && res.hasGlobal);
    state.warnings = (res && res.warnings) || [];
    setSourceBadge(state.source);
    $('btnClearModel').hidden = isThumb || !state.hasModel;
    updateDirty();
  }

  var busy = false;
  function setPanelBusy(b) {
    busy = b;
    ['ltReset', 'btnSaveModel', 'btnSaveGlobal', 'btnClearModel'].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = b;
    });
  }
  function runAction(fn) {
    return function () {
      if (busy) return;
      setPanelBusy(true);
      Promise.resolve().then(fn).catch(function (e) {
        setStatus('操作失败：' + (e && e.message ? e.message : e), 'err');
      }).then(function () { setPanelBusy(false); });
    };
  }

  if (!isThumb) {
    $('ltReset').addEventListener('click', function () {
      applyConfig(state.builtin || BUILTIN);
      setStatus('已恢复内置默认数值（尚未保存）', '');
    });
    $('btnSaveModel').addEventListener('click', runAction(function () {
      return api('/api/models/' + encodeURIComponent(modelId) + '/lighting', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(panelConfig())
      }).then(function (res) {
        applyLightingState(res);
        setStatus('已保存为本模型的专属光照', 'ok');
      });
    }));
    $('btnSaveGlobal').addEventListener('click', runAction(function () {
      return api('/api/config/lighting', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(panelConfig())
      }).then(function () {
        return api('/api/models/' + encodeURIComponent(modelId) + '/lighting');
      }).then(function (res) {
        var stillModel = res.hasModel && res.source === 'model';
        refreshLightingMeta(res);
        if (stillModel) setStatus('已设为全局默认；本模型仍使用专属配置', 'ok');
        else setStatus('已设为全局默认光照', 'ok');
      });
    }));
    $('btnClearModel').addEventListener('click', runAction(function () {
      return api('/api/models/' + encodeURIComponent(modelId) + '/lighting', { method: 'DELETE' }).then(function (res) {
        applyLightingState(res);
        setStatus('已清除模型专属配置，当前使用' + (res.source === 'global' ? '全局默认' : '内置默认'), 'ok');
      });
    }));

    if ($('ltBgColor')) {
      $('ltBgColor').addEventListener('input', function () {
        var v = String(this.value || '').toLowerCase();
        if (BG_HEX_RX.test(v)) applyViewerBackground(v);
      });
      $('ltBgColor').addEventListener('change', function () {
        var v = String(this.value || '').toLowerCase();
        if (!BG_HEX_RX.test(v)) return;
        api('/api/models/' + encodeURIComponent(modelId) + '/background', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ color: v })
        }).then(function (res) {
          applyBackgroundState(res);
          setStatus('已保存本模型背景色', 'ok');
        }).catch(function (e) {
          setStatus('背景色保存失败：' + (e && e.message ? e.message : e), 'err');
        });
      });
      $('ltBgReset').addEventListener('click', function () {
        api('/api/models/' + encodeURIComponent(modelId) + '/background', { method: 'DELETE' }).then(function (res) {
          applyBackgroundState(res);
          setStatus('已跟随默认背景色', 'ok');
        }).catch(function (e) {
          setStatus('恢复默认背景色失败：' + (e && e.message ? e.message : e), 'err');
        });
      });
    }

    $('mpToggle').addEventListener('click', function () {
      var collapsed = $('matPanel').classList.toggle('collapsed');
      this.textContent = collapsed ? '+' : '−';
      viewerCfg.collapsed = collapsed;
      scheduleSave();
    });
  }

  // ---- per-material look overrides (saved with the model on disk) ---------
  // Opacity / roughness / metalness / reflection strength, keyed by material
  // name and stored in models/<id>/materials.json by the local server.
  var matOvr = { version: 1, overrides: {} };
  var matBase = {};
  var matUsers = {};          // material name -> [{mesh, mat}] (real meshes only)
  var reflectOverlays = [];   // additive reflection shells for translucent materials
  var matPanelEntries = null;
  var hairMorphMeshes = {};
  var pendingOpenName = null;
  var hideFlashTimer = 0;
  var MAT_GROUPS = ['头发', '皮肤', '衣服', '五官', '其他'];
  var matSaveTimer = 0;
  var matSaveSeq = 0;

  function matOverrideOf(name) {
    return (matOvr.overrides && matOvr.overrides[name]) || null;
  }
  function groupFromFlat(flat) {
    var out = {};
    if (flat && typeof flat.overrides === 'object') {
      Object.keys(flat.overrides).forEach(function (k) { out[k] = flat.overrides[k]; });
    }
    return out;
  }
  function effectiveGroupOf(mat, name) {
    var ov = matOverrideOf(name);
    if (ov && typeof ov.group === 'string' && MAT_GROUPS.indexOf(ov.group) >= 0) return ov.group;
    var ud = mat && mat.userData;
    if (ud && typeof ud.group === 'string' && MAT_GROUPS.indexOf(ud.group) >= 0) return ud.group;
    return materialGroupName(name);
  }
  // Smart material groups for the viewer panel. Skin holds only skin-coloured
  // body materials; face details (eyes, lips, teeth, nails...) go to 五官 so
  // they can be tuned separately.
  function materialGroupName(name) {
    var raw = String(name || '');
    var n = raw.toLowerCase().replace(/^m\d+_/, '');
    if (/^hair/i.test(raw) || /(hair|scalp|bangs|ponytail|braid|wig)/.test(n)) return '头发';
    if (/(fabric|cloth|gown|skirt|dress|panty|pantie|lingerie|underwear|sock|stocking|sneaker|shoe|boot|glove|shirt|pants|shorts|jacket|coat|sweater|hoodie|belt|collar|sleeve|halter|strap|trim|outfit|uniform|costume|bikini|swimsuit|legging|tights|chest|waist|legs_\d|exoflex)/.test(n)) return '衣服';
    if (/(pupil|iris|sclera|cornea|eyereflection|lacrimal|eyelash|eyebrow|brow|tear|nostril|lips|gums|teeth|tooth|tongue|innermouth|mouth|toenail|fingernail|nail|eye|shadow_side|shadow_top|reflect)/.test(n)) return '五官';
    var base = n.replace(/[-_ ]?\d+$/, '').replace(/-1$/, '');
    var skinNames = { legs: 1, face: 1, hands: 1, hand: 1, shoulders: 1, shoulder: 1, neck: 1, hips: 1, hip: 1, torso: 1, nipples: 1, forearms: 1, forearm: 1, feet: 1, foot: 1, head: 1, ears: 1, ear: 1, arms: 1, arm: 1, thighs: 1, belly: 1 };
    if (/^(legs|face|hands|shoulders|neck|hips|torso|nipples|forearms|feet|head|ears)-1$/.test(n) ||
        skinNames[base] || /(^|[_\-])(skin|body)([_\-]|$)/.test(n)) return '皮肤';
    return '其他';
  }
  // Convert-time baseline written by the converter into glTF material extras
  // (extras.mbDefaults), e.g. the tuned look of eye reflection shells. It is
  // the value shown and restored when the user has no override of their own.
  function lookDefaultsOf(m) {
    var d = m && m.userData && m.userData.mbDefaults;
    if (!d || typeof d !== 'object') return null;
    var out = {};
    if (typeof d.opacity === 'number') out.opacity = clamp(d.opacity, 0, 1);
    if (typeof d.roughness === 'number') out.roughness = clamp(d.roughness, 0, 1);
    if (typeof d.metalness === 'number') out.metalness = clamp(d.metalness, 0, 1);
    if (typeof d.reflect === 'number') out.reflect = clamp(d.reflect, 0, 4);
    return Object.keys(out).length ? out : null;
  }
  function captureMaterialBase(root) {
    matBase = {};
    matUsers = {};
    reflectOverlays = [];
    root.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      if (o.userData && o.userData.__mbOverlay) return;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach(function (m) {
        if (!m || !m.name) return;
        if (!matBase[m.name]) {
          var def = lookDefaultsOf(m);
          matBase[m.name] = {
            transparent: !!m.transparent,
            opacity: def && typeof def.opacity === 'number' ? def.opacity : (typeof m.opacity === 'number' ? m.opacity : 1),
            depthWrite: m.depthWrite !== false,
            roughness: def && typeof def.roughness === 'number' ? def.roughness : (typeof m.roughness === 'number' ? m.roughness : 1),
            metalness: def && typeof def.metalness === 'number' ? def.metalness : (typeof m.metalness === 'number' ? m.metalness : 0),
            reflect: def && typeof def.reflect === 'number' ? def.reflect : 1,
            defaultOpacity: !!(def && typeof def.opacity === 'number'),
            specularIntensity: typeof m.specularIntensity === 'number' ? m.specularIntensity : 1
          };
        }
        if (Array.isArray(o.material)) return;  // multi-material meshes keep their own look
        (matUsers[m.name] = matUsers[m.name] || []).push({ mesh: o, mat: m });
      });
    });
  }

  // Alpha blending multiplies the whole shaded result by opacity, so a
  // translucent material cannot keep bright reflections (plastic raincoat,
  // eye glass shells) no matter how much its highlight intensity is boosted:
  // tone mapping clips highlights before alpha is applied. Render those
  // reflections on an additive shell instead: the base material stays
  // translucent while a black-diffuse physical clone adds the missing
  // (1 - opacity) share of the reflection at full brightness.
  function overlayFactorFor(opacity) {
    if (opacity <= 0.001) return 0;
    return Math.max(0, 1 - opacity) * Math.min(1, opacity / 0.03);
  }
  function ensureReflectOverlay(u) {
    if (u.ovMesh) return;
    var src = u.mat;
    var om = new THREE.MeshPhysicalMaterial();
    om.color.setHex(0x000000);     // no diffuse: only specular / environment reflection
    om.metalness = 0;
    om.roughness = src.roughness;
    if (src.normalMap) {
      om.normalMap = src.normalMap;
      om.normalMapType = src.normalMapType;
      if (src.normalScale) om.normalScale.copy(src.normalScale);
    }
    om.side = src.side;
    om.transparent = true;
    om.depthWrite = false;
    om.blending = THREE.AdditiveBlending;
    om.toneMapped = src.toneMapped !== false;
    if (src.specularColor && om.specularColor) om.specularColor.copy(src.specularColor);
    om.visible = false;
    var mesh;
    if (u.mesh.isSkinnedMesh && u.mesh.skeleton) {
      // Skinned source (eyes / irises): the additive reflection shell has to
      // follow the same skeleton, otherwise it stays at the bind pose while
      // the head moves and the highlight floats off the face.
      mesh = new THREE.SkinnedMesh(u.mesh.geometry, om);
      mesh.bind(u.mesh.skeleton, u.mesh.bindMatrix, u.mesh.bindMode);
      if (window.MBDqsSkinning) window.MBDqsSkinning.enableMesh(mesh, om);
    } else {
      mesh = new THREE.Mesh(u.mesh.geometry, om);
    }
    mesh.name = (src.name || '') + '__refl';
    mesh.userData.__mbOverlay = true;
    mesh.raycast = function () {};
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = u.mesh.frustumCulled;
    mesh.renderOrder = 1;
    u.mesh.add(mesh);
    u.ovMesh = mesh;
    u.ovMat = om;
    u.factor = 0;
    u.reflect = 1;
    reflectOverlays.push(u);
  }
  function syncReflectOverlay(u, m, base, reflect, opacity, opOvr) {
    var factor = 0;
    // Translucent models whose translucency comes from a convert-time default
    // (eye reflection shells) get the same additive reflection shell as those
    // the user lowered by hand.
    if ((opOvr !== null || base.defaultOpacity) && !/^hair/i.test(m.name || '')) factor = overlayFactorFor(opacity);
    if (factor > 0.0001) {
      // ensureReflectOverlay initialises u.factor/u.reflect, so assign them
      // after it or the very first sync leaves the shell hidden (factor 0).
      ensureReflectOverlay(u);
      u.reflect = reflect;
      u.factor = factor;
      var om = u.ovMat;
      om.roughness = m.roughness;
      om.envMapIntensity = envIntensity * reflect * factor;
      om.specularIntensity = (base.specularIntensity || 1) * reflect * factor;
      om.visible = true;
    } else {
      u.reflect = reflect;
      u.factor = 0;
      if (u.ovMesh) {
        u.ovMat.visible = false;
        u.ovMesh.visible = false;
      }
    }
  }
  function syncOverlayVisibility() {
    for (var i = 0; i < reflectOverlays.length; i++) {
      var u = reflectOverlays[i];
      if (!u.ovMesh) continue;
      u.ovMesh.visible = u.factor > 0.0001 && u.mat.visible !== false;
    }
  }
  function applyOverrideToMat(m) {
    if (!m || !m.name) return;
    if (m.userData && m.userData.__mbOverlay) return;
    var base = matBase[m.name];
    if (!base) return;
    var ov = matOverrideOf(m.name);
    var opOvr = ov && typeof ov.opacity === 'number' ? clamp(ov.opacity, 0, 1) : null;
    var opacity = opOvr !== null ? opOvr : base.opacity;
    var transparent = base.transparent || opacity < 0.999;
    m.opacity = opacity;
    if (!!m.transparent !== transparent) { m.transparent = transparent; m.needsUpdate = true; }
    m.depthWrite = transparent ? false : base.depthWrite;
    m.roughness = ov && typeof ov.roughness === 'number' ? clamp(ov.roughness, 0, 1) : base.roughness;
    m.metalness = ov && typeof ov.metalness === 'number' ? clamp(ov.metalness, 0, 1) : base.metalness;
    var reflect = ov && typeof ov.reflect === 'number' ? clamp(ov.reflect, 0, 4)
      : (typeof base.reflect === 'number' ? base.reflect : 1);
    if (!m.userData) m.userData = {};
    m.userData.__mbReflect = reflect;
    if ('envMapIntensity' in m) m.envMapIntensity = envIntensity * reflect;
    if ('specularIntensity' in m) m.specularIntensity = base.specularIntensity * reflect;
    var users = matUsers[m.name];
    if (users) users.forEach(function (u) { syncReflectOverlay(u, m, base, reflect, opacity, opOvr); });
  }
  function captureHairMorph(root) {
    hairMorphMeshes = {};
    if (!root) return;
    root.traverse(function (o) {
      if (!o.isMesh || !o.material || !o.morphTargetInfluences || !o.morphTargetInfluences.length) return;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      for (var i = 0; i < mats.length; i++) {
        var nm = mats[i] && mats[i].name;
        if (nm && /^hair/i.test(nm)) { hairMorphMeshes[nm] = o; break; }
      }
    });
  }
  function applyHairMorphFor(name) {
    var mesh = hairMorphMeshes[name];
    if (!mesh || !mesh.morphTargetInfluences || !mesh.morphTargetInfluences.length) return;
    var ov = matOverrideOf(name);
    var infl = mesh.morphTargetInfluences;
    var root = ov && typeof ov.root === 'number' ? clamp(ov.root, -1, 1) : 0;
    var mid = ov && typeof ov.mid === 'number' ? clamp(ov.mid, -1, 1) : 0;
    var tip = ov && typeof ov.tip === 'number' ? clamp(ov.tip, -1, 1) : 0;
    if (infl.length >= 3) {
      infl[0] = root;
      infl[1] = mid;
      infl[2] = tip;
    } else {
      infl[0] = tip;
    }
  }
  function applyAllHairMorph() {
    Object.keys(hairMorphMeshes).forEach(applyHairMorphFor);
  }
  function applyAllOverrides(root) {
    if (!root) return;
    root.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach(applyOverrideToMat);
    });
    applyAllHairMorph();
  }
  function setMatEdStatus(e, msg, kind) {
    if (!e || !e._status) return;
    e._status.textContent = msg || '';
    e._status.className = kind || '';
  }
  function flushMatSave() {
    matSaveTimer = 0;
    var seq = ++matSaveSeq;
    var payload = JSON.stringify({ version: 1, overrides: matOvr.overrides || {} });
    api('/api/models/' + encodeURIComponent(modelId) + '/materials', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    }).then(function (res) {
      if (res && res.overrides && typeof res.overrides === 'object') matOvr.overrides = res.overrides;
      if (seq === matSaveSeq && matPanelEntries) {
        matPanelEntries.forEach(function (e) { setMatEdStatus(e, '已保存', 'ok'); });
      }
    }).catch(function (err) {
      if (seq === matSaveSeq && matPanelEntries) {
        matPanelEntries.forEach(function (e) {
          setMatEdStatus(e, '保存失败：' + (err && err.message ? err.message : err), 'err');
        });
      }
    });
  }
  function scheduleMatSave() {
    if (matPanelEntries) {
      matPanelEntries.forEach(function (e) { if (e._ed && !e._ed.hidden) setMatEdStatus(e, '保存中…', ''); });
    }
    if (matSaveTimer) clearTimeout(matSaveTimer);
    matSaveTimer = setTimeout(flushMatSave, 450);
  }

  // ---- material visibility panel (localStorage per model) -----------------
  function buildMaterialPanel(root, matKey) {
    hairCurveEditors = [];
    var list = $('mpList');
    list.innerHTML = '';
    var hiddenNames = (viewerCfg.hidden && viewerCfg.hidden[matKey]) || [];
    var entries = [], byMat = {};
    root.traverse(function (o) {
      if (!o.isMesh || !o.geometry) return;
      if (o.userData && o.userData.__mbOverlay) return;
      var g = o.geometry, pos = g.attributes.position;
      var tri = ((g.index ? g.index.count : (pos ? pos.count : 0)) / 3) | 0;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      for (var i = 0; i < mats.length; i++) {
        var m = mats[i];
        if (!m) continue;
        var e = byMat[m.uuid];
        if (!e) {
          var nm = m.name || '(未命名)';
          e = { mat: m, name: nm, short: nm.replace(/^m\d+_/, ''), tris: 0 };
          byMat[m.uuid] = e;
          entries.push(e);
        }
        e.tris += tri;
      }
    });
    entries.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    entries.forEach(function (e) { e.group = effectiveGroupOf(e.mat, e.name); });

    function refreshCount() {
      var hid = 0;
      for (var i = 0; i < entries.length; i++) if (entries[i].mat.visible === false) hid++;
      $('mpCount').textContent = '隐藏 ' + hid + ' / ' + entries.length;
    }
    function persistHidden() {
      var hid = [];
      for (var i = 0; i < entries.length; i++) if (entries[i].mat.visible === false) hid.push(entries[i].name);
      if (!viewerCfg.hidden || typeof viewerCfg.hidden !== 'object') viewerCfg.hidden = {};
      if (hid.length) viewerCfg.hidden[matKey] = hid;
      else delete viewerCfg.hidden[matKey];
      scheduleSave();
    }
    function baseOf(e) {
      return matBase[e.name] || {
        opacity: 1, roughness: 1, metalness: 0, reflect: 1, transparent: false,
        depthWrite: true, specularIntensity: 1
      };
    }
    function edFmt(k, v) {
      if (k === 'opacity') return Math.round(v * 100) + '%';
      if (k === 'root' || k === 'mid' || k === 'tip') {
        var pc = Math.round(v * 100);
        return (pc > 0 ? '+' : '') + pc + '%';
      }
      if (k === 'reflect') return v.toFixed(2) + '×';
      return v.toFixed(2);
    }
    function syncEditor(e) {
      if (!e._ed) return;
      var b = baseOf(e), ov = matOverrideOf(e.name);
      var vals = {
        opacity: ov && typeof ov.opacity === 'number' ? ov.opacity : b.opacity,
        roughness: ov && typeof ov.roughness === 'number' ? ov.roughness : b.roughness,
        metalness: ov && typeof ov.metalness === 'number' ? ov.metalness : b.metalness,
        reflect: ov && typeof ov.reflect === 'number' ? ov.reflect
          : (typeof b.reflect === 'number' ? b.reflect : 1),
        root: ov && typeof ov.root === 'number' ? ov.root : 0,
        mid: ov && typeof ov.mid === 'number' ? ov.mid : 0,
        tip: ov && typeof ov.tip === 'number' ? ov.tip : 0
      };
      Object.keys(vals).forEach(function (k) {
        var c = e._ctl[k];
        if (!c) return;
        var v = clamp(vals[k], c.min, c.max);
        c.rg.value = String(v);
        c.val.textContent = edFmt(k, v);
      });
      if (e._mod) e._mod.hidden = !ov;
    }
    function readEditorOverride(e) {
      var b = baseOf(e), ctl = e._ctl, has = false, ov = {};
      var op = parseFloat(ctl.opacity.rg.value);
      if (Math.abs(op - b.opacity) > 0.0051) { ov.opacity = Math.round(op * 1000) / 1000; has = true; }
      var ro = parseFloat(ctl.roughness.rg.value);
      if (Math.abs(ro - b.roughness) > 0.0051) { ov.roughness = Math.round(ro * 1000) / 1000; has = true; }
      var me = parseFloat(ctl.metalness.rg.value);
      if (Math.abs(me - b.metalness) > 0.0051) { ov.metalness = Math.round(me * 1000) / 1000; has = true; }
      var re = parseFloat(ctl.reflect.rg.value);
      var bReflect = typeof b.reflect === 'number' ? b.reflect : 1;
      if (Math.abs(re - bReflect) > 0.0051) { ov.reflect = Math.round(re * 1000) / 1000; has = true; }
      ['root', 'mid', 'tip'].forEach(function (k) {
        if (!ctl[k]) return;
        var hv = parseFloat(ctl[k].rg.value);
        if (Math.abs(hv) > 0.0051) { ov[k] = Math.round(hv * 1000) / 1000; has = true; }
      });
      return has ? ov : null;
    }

    entries.forEach(function (e) {
      var vis = hiddenNames.indexOf(e.name) < 0;
      e.mat.visible = vis;
      var item = document.createElement('div');
      item.className = 'mp-item';
      var row = document.createElement('div');
      row.className = 'mp-row' + (vis ? '' : ' off');
      row.title = e.name + ' · ' + e.tris.toLocaleString() + ' 三角面';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = vis;
      var sw = document.createElement('span');
      sw.className = 'mp-sw';
      if (e.mat.color) sw.style.background = '#' + e.mat.color.getHexString();
      var nm = document.createElement('span');
      nm.className = 'mp-name';
      nm.textContent = e.short;
      var tr = document.createElement('span');
      tr.className = 'mp-tri';
      tr.textContent = e.tris >= 1000 ? Math.round(e.tris / 1000) + 'k' : String(e.tris);
      var mod = document.createElement('span');
      mod.className = 'mp-mod';
      mod.title = '已调整反光 / 透明度';
      mod.hidden = !matOverrideOf(e.name);
      var adj = document.createElement('button');
      adj.type = 'button';
      adj.className = 'mp-adjust';
      adj.textContent = '调';
      adj.title = '调整该材质的反光与透明度';
      row.appendChild(cb); row.appendChild(sw); row.appendChild(nm); row.appendChild(tr);
      row.appendChild(mod); row.appendChild(adj);
      item.appendChild(row);

      var ed = document.createElement('div');
      ed.className = 'mp-ed';
      ed.hidden = true;
      var ctl = {};
      function addEdRow(label, key, min, max, step) {
        var r = document.createElement('div');
        r.className = 'mp-ed-row';
        var lb = document.createElement('span');
        lb.textContent = label;
        var rg = document.createElement('input');
        rg.type = 'range'; rg.min = String(min); rg.max = String(max); rg.step = String(step);
        var val = document.createElement('b');
        r.appendChild(lb); r.appendChild(rg); r.appendChild(val);
        ed.appendChild(r);
        ctl[key] = { rg: rg, val: val, min: min, max: max };
        return r;
      }
      var grpRow = document.createElement('div');
      grpRow.className = 'mp-ed-row';
      var grpLab = document.createElement('span');
      grpLab.textContent = '分组';
      var grpSel = document.createElement('select');
      grpSel.title = '手动指定该材质所属分组（保存到本模型配置）';
      MAT_GROUPS.forEach(function (g) {
        var op = document.createElement('option');
        op.value = g;
        op.textContent = g;
        grpSel.appendChild(op);
      });
      grpSel.value = e.group;
      var grpBlank = document.createElement('b');
      grpRow.appendChild(grpLab); grpRow.appendChild(grpSel); grpRow.appendChild(grpBlank);
      ed.appendChild(grpRow);
      grpSel.addEventListener('change', function () {
        var g = grpSel.value;
        if (MAT_GROUPS.indexOf(g) < 0) return;
        if (!matOvr.overrides || typeof matOvr.overrides !== 'object') matOvr.overrides = {};
        var ov = {};
        var old = matOverrideOf(e.name);
        if (old) Object.keys(old).forEach(function (kk) { ov[kk] = old[kk]; });
        ov.group = g;
        matOvr.overrides[e.name] = ov;
        scheduleMatSave();
        pendingOpenName = e.name;
        buildMaterialPanel(root, matKey);
      });
      addEdRow('不透明度', 'opacity', 0, 1, 0.01);
      addEdRow('粗糙度', 'roughness', 0, 1, 0.01);
      addEdRow('金属度', 'metalness', 0, 1, 0.01);
      addEdRow('反光强度', 'reflect', 0, 4, 0.01).title = '反光强度（独立于不透明度，步进 0.01）';
      if (hairMorphMeshes[e.name]) {
        addEdRow('发根', 'root', -1, 1, 0.05).title = '负值扩散 / 正值收拢';
        addEdRow('发中', 'mid', -1, 1, 0.05).title = '负值扩散 / 正值收拢';
        addEdRow('发尾', 'tip', -1, 1, 0.05).title = '负值扩散 / 正值收拢';
      }
      // Per-hair-material stiffness curve (one editor per hair system).
      if (hairSystem && /^hair\d+/i.test(e.name)) {
        var hm = /^hair(\d+)/i.exec(e.name);
        var hsys = hm ? parseInt(hm[1], 10) : -1;
        var hasHsys = false;
        for (var hci = 0; hci < hairSystem.chains.length; hci++) {
          if (hairSystem.chains[hci].system === hsys) { hasHsys = true; break; }
        }
        if (hasHsys) {
          ed.appendChild(createHairCurveBlock(hsys));
          e._curveSys = hsys;
        }
      }
      var foot = document.createElement('div');
      foot.className = 'mp-ed-foot';
      var rst = document.createElement('button');
      rst.type = 'button';
      rst.textContent = '恢复默认';
      rst.title = '清除该材质的调整，恢复转换时的原始表现';
      var status = document.createElement('span');
      foot.appendChild(rst); foot.appendChild(status);
      ed.appendChild(foot);
      item.appendChild(ed);

      cb.addEventListener('change', function () {
        e.mat.visible = cb.checked;
        row.classList.toggle('off', !cb.checked);
        refreshCount();
        persistHidden();
        renderStateBar();
      });
      row.addEventListener('click', function (ev) {
        if (ev.target === adj || ev.target === cb) return;
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change'));
      });
      function openEditor(force) {
        var open = force ? true : ed.hidden;
        entries.forEach(function (x) {
          if (x !== e) {
            x._ed.hidden = true;
            x._row.classList.remove('open', 'sel');
          }
        });
        ed.hidden = !open;
        row.classList.toggle('open', open);
        row.classList.toggle('sel', open);
        if (open) {
          setMatEdStatus(e, '', '');
          syncEditor(e);
          refreshHairCurveEditors();
          try { item.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
        }
      }
      adj.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openEditor(false);
      });
      e._openEditor = function () { openEditor(true); };
      rst.addEventListener('click', function () {
        if (matOvr.overrides) delete matOvr.overrides[e.name];
        applyOverrideToMat(e.mat);
        applyHairMorphFor(e.name);
        syncEditor(e);
        setMatEdStatus(e, '已恢复默认', 'ok');
        scheduleMatSave();
        refreshAllGroups();
      });
      ['opacity', 'roughness', 'metalness', 'reflect', 'root', 'mid', 'tip'].forEach(function (k) {
        if (!ctl[k]) return;
        ctl[k].rg.addEventListener('input', function () {
          var ov = readEditorOverride(e);
          if (!matOvr.overrides || typeof matOvr.overrides !== 'object') matOvr.overrides = {};
          if (ov) matOvr.overrides[e.name] = ov;
          else delete matOvr.overrides[e.name];
          applyOverrideToMat(e.mat);
          applyHairMorphFor(e.name);
          var c = ctl[k];
          var v = parseFloat(c.rg.value);
          c.val.textContent = edFmt(k, v);
          e._mod.hidden = !matOverrideOf(e.name);
          scheduleMatSave();
          refreshAllGroups();
        });
      });

      e._cb = cb; e._row = row; e._ed = ed; e._ctl = ctl; e._status = status;
      e._mod = mod; e._item = item;
      syncEditor(e);
    });

    // ---- smart groups + group-wide parameter editing ----------------------
    var GROUP_ORDER = MAT_GROUPS;
    var groupEls = [];
    var groupEditors = {};
    function effectiveKey(e, k) {
      var ov = matOverrideOf(e.name);
      var b = baseOf(e);
      if (k === 'opacity') return ov && typeof ov.opacity === 'number' ? ov.opacity : b.opacity;
      if (k === 'roughness') return ov && typeof ov.roughness === 'number' ? ov.roughness : b.roughness;
      if (k === 'metalness') return ov && typeof ov.metalness === 'number' ? ov.metalness : b.metalness;
      if (k === 'reflect') {
        if (ov && typeof ov.reflect === 'number') return ov.reflect;
        return typeof b.reflect === 'number' ? b.reflect : 1;
      }
      return ov && typeof ov[k] === 'number' ? ov[k] : 0;
    }
    function applyEntryOverrides(e) {
      applyOverrideToMat(e.mat);
      applyHairMorphFor(e.name);
      syncEditor(e);
      if (e._mod) e._mod.hidden = !matOverrideOf(e.name);
    }
    function setOverrideKey(e, k, v) {
      if (!matOvr.overrides || typeof matOvr.overrides !== 'object') matOvr.overrides = {};
      var ov = {};
      var old = matOverrideOf(e.name);
      if (old) Object.keys(old).forEach(function (kk) { ov[kk] = old[kk]; });
      if (k === 'reflect') {
        var bReflect = baseOf(e).reflect;
        if (typeof bReflect !== 'number') bReflect = 1;
        if (Math.abs(v - bReflect) <= 0.0051) delete ov.reflect;
        else ov.reflect = Math.round(v * 1000) / 1000;
      } else if (k === 'root' || k === 'mid' || k === 'tip') {
        if (Math.abs(v) <= 0.0051) delete ov[k];
        else ov[k] = Math.round(v * 1000) / 1000;
      } else {
        ov[k] = Math.round(v * 1000) / 1000;
      }
      if (Object.keys(ov).length) matOvr.overrides[e.name] = ov;
      else delete matOvr.overrides[e.name];
      applyEntryOverrides(e);
    }
    function clearEntryOverrides(e) {
      if (matOvr.overrides) delete matOvr.overrides[e.name];
      applyEntryOverrides(e);
    }
    function buildGroupEditor(gname, members) {
      var ed = document.createElement('div');
      ed.className = 'mp-ged';
      ed.hidden = true;
      var hasHair = members.some(function (e) { return !!hairMorphMeshes[e.name]; });
      var defs = [
        ['opacity', '不透明度', 0, 1, 0.01],
        ['roughness', '粗糙度', 0, 1, 0.01],
        ['metalness', '金属度', 0, 1, 0.01],
        ['reflect', '反光强度', 0, 4, 0.01]
      ];
      if (hasHair) {
        defs.push(['root', '发根', -1, 1, 0.05]);
        defs.push(['mid', '发中', -1, 1, 0.05]);
        defs.push(['tip', '发尾', -1, 1, 0.05]);
      }
      var ctl = {};
      defs.forEach(function (d) {
        var r = document.createElement('div');
        r.className = 'mp-ed-row';
        var lb = document.createElement('span');
        lb.textContent = d[1];
        var rg = document.createElement('input');
        rg.type = 'range'; rg.min = String(d[2]); rg.max = String(d[3]); rg.step = String(d[4]);
        var val = document.createElement('b');
        r.appendChild(lb); r.appendChild(rg); r.appendChild(val);
        ed.appendChild(r);
        ctl[d[0]] = { rg: rg, val: val, min: d[2], max: d[3] };
        rg.addEventListener('input', function () {
          var v = parseFloat(rg.value);
          val.textContent = edFmt(d[0], v);
          members.forEach(function (e) { setOverrideKey(e, d[0], v); });
          scheduleMatSave();
          refreshOtherGroups(gname);
        });
      });
      var note = document.createElement('div');
      note.className = 'mp-ged-note';
      note.textContent = '拖动将一次性修改本组全部材质' + (hasHair ? '（头发：正值收拢 / 负值扩散）' : '');
      ed.appendChild(note);
      var foot = document.createElement('div');
      foot.className = 'mp-ed-foot';
      var rstBtn = document.createElement('button');
      rstBtn.type = 'button';
      rstBtn.textContent = '重置本组';
      rstBtn.title = '清除本组所有材质的外观调整';
      var status = document.createElement('span');
      foot.appendChild(rstBtn); foot.appendChild(status);
      ed.appendChild(foot);
      rstBtn.addEventListener('click', function () {
        members.forEach(clearEntryOverrides);
        scheduleMatSave();
        sync();
        status.className = 'ok';
        status.textContent = '已重置本组';
      });
      function sync() {
        defs.forEach(function (d) {
          var k = d[0], c = ctl[k];
          var sum = 0, lo = Infinity, hi = -Infinity;
          members.forEach(function (e) {
            var v = effectiveKey(e, k);
            sum += v; if (v < lo) lo = v; if (v > hi) hi = v;
          });
          var avg = members.length ? sum / members.length : 0;
          c.rg.value = String(clamp(avg, c.min, c.max));
          c.val.textContent = edFmt(k, clamp(avg, c.min, c.max));
          c.val.title = (hi - lo) > 0.006 ? '组内当前数值不同，拖动后会统一设置' : '';
        });
        var dirty = members.some(function (e) { return !!matOverrideOf(e.name); });
        if (!status.textContent || status.textContent === '已重置本组') {
          status.className = '';
          status.textContent = dirty ? '含已调整材质' : '';
        }
      }
      return { el: ed, sync: sync };
    }
    function refreshOtherGroups(except) {
      Object.keys(groupEditors).forEach(function (g) {
        if (g !== except) groupEditors[g].sync();
      });
    }
    function refreshAllGroups() {
      Object.keys(groupEditors).forEach(function (g) { groupEditors[g].sync(); });
    }
    var byGroup = {};
    entries.forEach(function (e) {
      if (!byGroup[e.group]) byGroup[e.group] = [];
      byGroup[e.group].push(e);
    });
    var groupNames = Object.keys(byGroup).sort(function (a, b) {
      var ia = GROUP_ORDER.indexOf(a), ib = GROUP_ORDER.indexOf(b);
      if (ia < 0) ia = 99; if (ib < 0) ib = 99;
      return ia - ib;
    });
    groupNames.forEach(function (gname) {
      var members = byGroup[gname];
      var sel = document.createElement('div');
      sel.className = 'mp-group';
      var head = document.createElement('div');
      head.className = 'mp-ghead';
      var arrow = document.createElement('span');
      arrow.className = 'mp-garrow';
      arrow.textContent = '▾';
      var nm = document.createElement('span');
      nm.className = 'mp-gname';
      nm.textContent = gname;
      var cnt = document.createElement('span');
      cnt.className = 'mp-gcnt';
      cnt.textContent = members.length + ' 项';
      var gadj = document.createElement('button');
      gadj.type = 'button';
      gadj.className = 'mp-gadj';
      gadj.textContent = '组调';
      gadj.title = '批量修改本组全部材质的参数';
      head.appendChild(arrow); head.appendChild(nm); head.appendChild(cnt); head.appendChild(gadj);
      var ged = buildGroupEditor(gname, members);
      groupEditors[gname] = ged;
      var body = document.createElement('div');
      body.className = 'mp-gbody';
      members.forEach(function (e) {
        body.appendChild(e._item);
        e._groupEl = sel;
        e._groupArrow = arrow;
        e._groupBody = body;
      });
      head.addEventListener('click', function (ev) {
        if (ev.target === gadj) return;
        var collapsed = sel.classList.toggle('collapsed');
        arrow.textContent = collapsed ? '▸' : '▾';
      });
      gadj.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var open = ged.el.hidden;
        Object.keys(groupEditors).forEach(function (g) {
          if (g === gname) return;
          groupEditors[g].el.hidden = true;
          var otherEl = groupEditors[g].el.previousElementSibling;
        });
        groupEls.forEach(function (ge) {
          if (ge.gname !== gname) ge.head.classList.remove('open');
        });
        ged.el.hidden = !open;
        head.classList.toggle('open', open);
        if (open) {
          ged.sync();
          try { ged.el.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
        }
      });
      sel.appendChild(head);
      sel.appendChild(ged.el);
      sel.appendChild(body);
      list.appendChild(sel);
      groupEls.push({ gname: gname, el: sel, head: head, arrow: arrow, editor: ged, members: members });
    });
    matPanelEntries = entries;
    refreshHairCurveEditors();
    if ($('mpResetMats')) {
      $('mpResetMats').addEventListener('click', function () {
        matOvr.overrides = {};
        applyAllOverrides(root);
        entries.forEach(function (e) {
          syncEditor(e);
          if (e._ed && !e._ed.hidden) setMatEdStatus(e, '已恢复默认', 'ok');
        });
        refreshAllGroups();
        scheduleMatSave();
        showToast('已重置本模型全部材质的反光 / 透明度调整');
      });
    }
    function setAll(v) {
      entries.forEach(function (e) {
        e.mat.visible = v;
        e._cb.checked = v;
        e._row.classList.toggle('off', !v);
      });
      refreshCount();
      persistHidden();
      renderStateBar();
    }

    // ---- saved visibility states (per model, localStorage) -----------------
    function matStates() {
      if (!viewerCfg.states || typeof viewerCfg.states !== 'object') viewerCfg.states = {};
      var arr = viewerCfg.states[matKey];
      if (!Array.isArray(arr)) { arr = []; viewerCfg.states[matKey] = arr; }
      return arr;
    }
    function visibleNamesNow() {
      var out = [];
      entries.forEach(function (e) { if (e.mat.visible !== false) out.push(e.name); });
      return out;
    }
    function stateMatches(st) {
      var want = {};
      (st.visible || []).forEach(function (n) { want[n] = true; });
      for (var i = 0; i < entries.length; i++) {
        if ((entries[i].mat.visible !== false) !== !!want[entries[i].name]) return false;
      }
      return true;
    }
    function applyVisibleNames(names) {
      var want = {};
      (names || []).forEach(function (n) { want[n] = true; });
      entries.forEach(function (e) {
        var vis = !!want[e.name];
        e.mat.visible = vis;
        e._cb.checked = vis;
        e._row.classList.toggle('off', !vis);
      });
      refreshCount();
      persistHidden();
      renderStateBar();
    }
    // Saved state chips: click an active state again to rename it inline; press
    // and drag a chip to reorder states (全部 always stays first).
    var sbDrag = null;
    var sbSuppressClick = false;
    var sbSuppressTimer = 0;
    function beginStateRename(item, btn, st) {
      if (item.querySelector('input.sb-rename')) return;
      var input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 24;
      input.className = 'sb-rename';
      input.value = st.name || '';
      item.classList.add('editing');
      btn.hidden = true;
      item.insertBefore(input, btn);
      input.focus();
      input.select();
      var done = false;
      function finish(save) {
        if (done) return;
        done = true;
        var v = input.value.trim();
        if (save && v && v !== st.name) {
          var arr = matStates();
          var dup = false;
          for (var i = 0; i < arr.length; i++) {
            if (arr[i] !== st && arr[i].name === v) { dup = true; break; }
          }
          if (dup) {
            showToast('已有同名状态：' + v);
          } else {
            st.name = v;
            scheduleSave();
            showToast('已重命名为「' + v + '」');
          }
        }
        renderStateBar();
      }
      input.addEventListener('click', function (ev) { ev.stopPropagation(); });
      input.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
      input.addEventListener('keydown', function (ev) {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', function () { finish(true); });
    }
    function moveSbGhost(ev) {
      if (!sbDrag || !sbDrag.ghost) return;
      sbDrag.ghost.style.transform = 'translate(' + (ev.clientX - sbDrag.offX) + 'px,' +
        (ev.clientY - sbDrag.offY) + 'px) scale(1.06)';
    }
    function onSbPointerMove(ev) {
      if (!sbDrag) return;
      var dx = ev.clientX - sbDrag.x;
      var dy = ev.clientY - sbDrag.y;
      if (!sbDrag.moved) {
        if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
        sbDrag.moved = true;
        sbDrag.item.classList.add('sb-dragging');
        sbSuppressClick = true;
        try { sbDrag.item.setPointerCapture(ev.pointerId); } catch (err) { /* ignore */ }
        // Floating copy of the chip that follows the cursor while dragging.
        var rect = sbDrag.item.getBoundingClientRect();
        sbDrag.offX = sbDrag.x - rect.left;
        sbDrag.offY = sbDrag.y - rect.top;
        var ghost = sbDrag.item.cloneNode(true);
        ghost.className = 'sb-item sb-ghost';
        ghost.removeAttribute('data-idx');
        ghost.style.width = rect.width + 'px';
        ghost.style.height = rect.height + 'px';
        document.body.appendChild(ghost);
        sbDrag.ghost = ghost;
      }
      moveSbGhost(ev);
      var el = document.elementFromPoint(ev.clientX, ev.clientY);
      var over = el && el.closest ? el.closest('#sbChips .sb-item.sb-saved') : null;
      if (!over || over === sbDrag.item) return;
      var box = $('sbChips');
      var rect = over.getBoundingClientRect();
      var ref = ev.clientX < rect.left + rect.width / 2 ? over : over.nextSibling;
      if (ref !== sbDrag.item) box.insertBefore(sbDrag.item, ref);
    }
    function onSbPointerUp() {
      window.removeEventListener('pointermove', onSbPointerMove);
      window.removeEventListener('pointerup', onSbPointerUp);
      window.removeEventListener('pointercancel', onSbPointerUp);
      var d = sbDrag;
      sbDrag = null;
      if (!d) return;
      d.item.classList.remove('sb-dragging');
      if (d.ghost && d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost);
      if (!d.moved) return;
      var box = $('sbChips');
      var arr = matStates();
      var order = [];
      var nodes = box.querySelectorAll('.sb-item.sb-saved');
      for (var i = 0; i < nodes.length; i++) {
        var at = parseInt(nodes[i].dataset.idx, 10);
        if (at >= 0 && at < arr.length && order.indexOf(arr[at]) < 0) order.push(arr[at]);
      }
      for (var j = 0; j < arr.length; j++) if (order.indexOf(arr[j]) < 0) order.push(arr[j]);
      viewerCfg.states[matKey] = order;
      scheduleSave();
      renderStateBar();
      if (sbSuppressTimer) clearTimeout(sbSuppressTimer);
      sbSuppressTimer = setTimeout(function () {
        sbSuppressClick = false;
        sbSuppressTimer = 0;
      }, 150);
      showToast('已调整状态顺序');
    }
    function renderStateBar() {
      var box = $('sbChips');
      if (!box) return;
      box.innerHTML = '';
      var allOn = entries.every(function (e) { return e.mat.visible !== false; });
      var allItem = document.createElement('span');
      allItem.className = 'sb-item' + (allOn ? ' active' : '');
      var allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'sb-chip';
      allBtn.textContent = '全部';
      allBtn.title = '显示全部材质';
      allBtn.addEventListener('click', function () { setAll(true); });
      allItem.appendChild(allBtn);
      box.appendChild(allItem);
      var arr = matStates();
      arr.forEach(function (st, idx) {
        var active = stateMatches(st);
        var item = document.createElement('span');
        item.className = 'sb-item sb-saved' + (active ? ' active' : '');
        item.dataset.idx = String(idx);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sb-chip';
        btn.textContent = st.name || ('状态 ' + (idx + 1));
        btn.title = isEmbed
          ? '只显示该状态保存的材质（' + ((st.visible && st.visible.length) || 0) + ' 项）'
          : ((active ? '再次点击可重命名' : '只显示该状态保存的材质（' + ((st.visible && st.visible.length) || 0) + ' 项）') +
             ' · 按住拖动可调整顺序');
        btn.addEventListener('click', function () {
          if (sbSuppressClick) return;
          if (stateMatches(st)) {
            if (!isEmbed) beginStateRename(item, btn, st);
            return;
          }
          applyVisibleNames(st.visible || []);
        });
        if (!isEmbed) item.addEventListener('pointerdown', function (ev) {
          if (ev.button !== 0 || sbDrag) return;
          var t = ev.target;
          if (t && t.closest && (t.closest('.sb-x') || t.closest('input'))) return;
          if (box.querySelector('input.sb-rename')) return;
          sbDrag = { item: item, x: ev.clientX, y: ev.clientY, moved: false };
          window.addEventListener('pointermove', onSbPointerMove);
          window.addEventListener('pointerup', onSbPointerUp);
          window.addEventListener('pointercancel', onSbPointerUp);
        });
        item.appendChild(btn);
        if (!isEmbed) {
          var x = document.createElement('button');
          x.type = 'button';
          x.className = 'sb-x';
          x.textContent = '×';
          x.title = '删除该状态';
          x.addEventListener('click', function (ev) {
            ev.stopPropagation();
            var cur = matStates();
            var at = cur.indexOf(st);
            if (at >= 0) cur.splice(at, 1);
            scheduleSave();
            renderStateBar();
          });
          item.appendChild(x);
        }
        box.appendChild(item);
      });
      var bar = $('stateBar');
      if (bar) bar.hidden = false;
    }
    var stateForm = $('mpStateForm');
    var stateName = $('mpStateName');
    var stateErr = $('mpStateErr');
    function setStateErr(msg) {
      stateErr.className = 'mp-state-err';
      stateErr.textContent = msg || '';
    }
    function openStateForm() {
      if (!stateForm) return;
      stateForm.hidden = false;
      setStateErr('');
      stateName.value = '状态 ' + (matStates().length + 1);
      stateName.focus();
      stateName.select();
    }
    function closeStateForm() {
      if (!stateForm) return;
      stateForm.hidden = true;
      setStateErr('');
    }
    function commitState() {
      var name = (stateName.value || '').trim();
      if (!name) {
        setStateErr('请输入状态名称');
        stateName.focus();
        return;
      }
      var vis = visibleNamesNow();
      if (!vis.length) {
        setStateErr('当前没有勾选任何材质');
        return;
      }
      var arr = matStates();
      var hit = null;
      for (var i = 0; i < arr.length; i++) {
        if (arr[i].name === name) { hit = arr[i]; break; }
      }
      if (hit) {
        hit.visible = vis;
      } else {
        if (arr.length >= 20) {
          setStateErr('最多保存 20 个状态，请先删除不用的状态');
          return;
        }
        arr.push({ name: name, visible: vis });
      }
      scheduleSave();
      closeStateForm();
      renderStateBar();
    }
    if ($('mpSaveState')) {
      $('mpSaveState').addEventListener('click', function () {
        if (stateForm && !stateForm.hidden) stateName.focus();
        else openStateForm();
      });
    }
    if ($('mpStateOk')) $('mpStateOk').addEventListener('click', commitState);
    if ($('mpStateCancel')) $('mpStateCancel').addEventListener('click', closeStateForm);
    if (stateName) {
      stateName.addEventListener('input', function () { setStateErr(''); });
      stateName.addEventListener('keydown', function (ev) {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commitState(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); closeStateForm(); }
      });
    }

    $('mpAll').onclick = function () { setAll(true); };
    $('mpNone').onclick = function () { setAll(false); };
    $('mpSearch').value = '';
    $('mpSearch').oninput = function () {
      var q = $('mpSearch').value.trim().toLowerCase();
      var shown = {};
      entries.forEach(function (e) {
        var hit = !q || e.short.toLowerCase().indexOf(q) >= 0 || e.name.toLowerCase().indexOf(q) >= 0;
        e._item.style.display = hit ? '' : 'none';
        if (hit && e.group) shown[e.group] = true;
      });
      groupEls.forEach(function (ge) {
        if (q) {
          ge.el.style.display = shown[ge.gname] ? '' : 'none';
          if (shown[ge.gname]) {
            ge.el.classList.remove('collapsed');
            ge.arrow.textContent = '▾';
          }
        } else {
          ge.el.style.display = '';
        }
      });
    };
    refreshCount();
    renderStateBar();
    matPanelApi = {
      sync: function () { entries.forEach(syncEditor); },
      rebuild: function () { buildMaterialPanel(root, matKey); },
      openMaterial: function (mat) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].mat !== mat) continue;
          var panel = $('matPanel');
          if (panel && panel.classList.contains('collapsed')) {
            panel.classList.remove('collapsed');
            $('mpToggle').textContent = '−';
            viewerCfg.collapsed = false;
            scheduleSave();
          }
          var q = $('mpSearch');
          if (q && q.value.trim()) { q.value = ''; q.oninput(); }
          var ge = entries[i]._groupEl;
          if (ge && ge.classList.contains('collapsed')) {
            ge.classList.remove('collapsed');
            if (entries[i]._groupArrow) entries[i]._groupArrow.textContent = '▾';
          }
          entries[i]._openEditor();
          return entries[i].short;
        }
        return '';
      },
      hideMaterial: function (mat) {
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (e.mat !== mat) continue;
          if (e.mat.visible === false) return '';
          e.mat.visible = false;
          e._cb.checked = false;
          e._row.classList.add('off');
          refreshCount();
          persistHidden();
          renderStateBar();
          // Reveal the material that was just hidden: expand panel/group,
          // clear the filter, scroll it into view and flash-highlight the row.
          var panel = $('matPanel');
          if (panel && panel.classList.contains('collapsed')) {
            panel.classList.remove('collapsed');
            $('mpToggle').textContent = '−';
            viewerCfg.collapsed = false;
            scheduleSave();
          }
          var q = $('mpSearch');
          if (q && q.value.trim()) { q.value = ''; q.oninput(); }
          if (e._groupEl && e._groupEl.classList.contains('collapsed')) {
            e._groupEl.classList.remove('collapsed');
            if (e._groupArrow) e._groupArrow.textContent = '▾';
          }
          entries.forEach(function (x) { x._row.classList.remove('hide-flash'); });
          e._row.classList.add('hide-flash');
          if (hideFlashTimer) clearTimeout(hideFlashTimer);
          var flashRow = e._row;
          hideFlashTimer = setTimeout(function () {
            flashRow.classList.remove('hide-flash');
            hideFlashTimer = 0;
          }, 2800);
          try {
            e._row.scrollIntoView({ block: 'center', behavior: 'smooth' });
          } catch (err) {
            try { e._row.scrollIntoView(true); } catch (err2) { /* ignore */ }
          }
          return e.short;
        }
        return '';
      }
    };
    if (pendingOpenName) {
      var pn = pendingOpenName;
      pendingOpenName = null;
      for (var pi = 0; pi < entries.length; pi++) {
        if (entries[pi].name === pn) {
          if (entries[pi]._groupEl && entries[pi]._groupEl.classList.contains('collapsed')) {
            entries[pi]._groupEl.classList.remove('collapsed');
            if (entries[pi]._groupArrow) entries[pi]._groupArrow.textContent = '▾';
          }
          entries[pi]._openEditor();
          break;
        }
      }
    }
  }

  // ---- camera / model -----------------------------------------------------
  var home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  var cameraBounds = null;
  var cameraPreset = 'full';
  var cameraPresetPose = { pos: new THREE.Vector3(), target: new THREE.Vector3(), valid: false };
  var cameraFace = {
    valid: false, left: null, right: null, parent: null,
    localForward: new THREE.Vector3(0, 0, 1)
  };
  var modelLoaded = false;
  var summaryInfo = null;
  var matPanelApi = null;
  var raycaster = new THREE.Raycaster();
  var pointerNdc = new THREE.Vector2();
  var rightDown = null;
  var rightMoved = false;
  var leftDown = null;
  var leftMoved = false;
  var toastTimer = 0;

  function showToast(msg) {
    var el = $('viewToast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; toastTimer = 0; }, 2200);
  }

  function modelArmSpan(root) {
    if (!root || !root.traverse) return 0;
    var lefts = [], rights = [];
    root.traverse(function (o) {
      if (!o.isBone) return;
      var n = String(o.name || '').toLowerCase();
      if (!n) return;
      if (/(fore|lower|hand|finger|thumb|index|middle|ring|pinky|collar|clavicle|toe|foot|leg|thigh|shin)/.test(n)) return;
      var left = n.indexOf('left') >= 0 || /(^|[:_\s.])l(sh|arm|upperarm)/.test(n);
      var right = n.indexOf('right') >= 0 || /(^|[:_\s.])r(sh|arm|upperarm)/.test(n);
      if (!(left || right)) return;
      if (!/(shldr|shoulder|upperarm|upper_arm|arm)/.test(n)) return;
      if (left) lefts.push(o); else rights.push(o);
    });
    if (!lefts.length || !rights.length) return 0;
    var best = 0, a = new THREE.Vector3(), b = new THREE.Vector3();
    for (var i = 0; i < lefts.length; i++) {
      lefts[i].getWorldPosition(a);
      for (var j = 0; j < rights.length; j++) {
        rights[j].getWorldPosition(b);
        var dx = a.x - b.x, dz = a.z - b.z;
        var span = Math.sqrt(dx * dx + dz * dz);
        if (span > best) best = span;
      }
    }
    return best;
  }

  function findEyeBones(root) {
    if (!root || !root.traverse) return null;
    var left = null, right = null;
    root.traverse(function (o) {
      if (!o.isBone) return;
      var n = String(o.name || '').toLowerCase();
      if (n.indexOf('eye') < 0) return;
      if (/(lash|brow|lid|reflect|spec|shadow|socket|highlight|mesh)/.test(n)) return;
      var isLeft = n.indexOf('left') >= 0 || /(^|[:_\s.-])l($|[:_\s.-])/.test(n) || /^l.*eye/.test(n) || /eye[l]$/.test(n);
      var isRight = n.indexOf('right') >= 0 || /(^|[:_\s.-])r($|[:_\s.-])/.test(n) || /^r.*eye/.test(n) || /eye[r]$/.test(n);
      if (isLeft && !left) left = o;
      if (isRight && !right) right = o;
    });
    return left && right ? { left: left, right: right } : null;
  }

  function commonAncestor(a, b) {
    var chain = [];
    for (var p = a; p; p = p.parent) chain.push(p);
    for (var q = b; q; q = q.parent) {
      if (chain.indexOf(q) >= 0) return q;
    }
    return null;
  }

  function findHeadBone(root) {
    if (!root || !root.traverse) return null;
    var exact = null, fallback = null;
    root.traverse(function (o) {
      if (!o.isBone) return;
      var n = String(o.name || '').toLowerCase();
      if (!n || n.indexOf('forehead') >= 0) return;
      if (n === 'head' || /(^|[:_\s.-])head$/.test(n)) { if (!exact) exact = o; return; }
      if (!fallback && n.indexOf('head') >= 0) fallback = o;
    });
    return exact || fallback;
  }

  // 模型静止姿态默认面向 +Z。记录“正面”在眼骨共同父节点局部空间中的方向，
  // 之后初始 POSE/动作旋转头部时，可据此把镜头转到当前脸部正前方。
  function captureFaceOrientation(root) {
    cameraFace.valid = false;
    cameraFace.left = null;
    cameraFace.right = null;
    cameraFace.parent = null;
    if (!root) return;
    var eyes = findEyeBones(root);
    if (!eyes) return;
    root.updateMatrixWorld(true);
    var l = new THREE.Vector3(), r = new THREE.Vector3();
    eyes.left.getWorldPosition(l);
    eyes.right.getWorldPosition(r);
    var axis = l.clone().sub(r);
    if (axis.lengthSq() < 1e-10) return;
    axis.normalize();
    var forward = new THREE.Vector3(0, 0, 1);
    forward.addScaledVector(axis, -forward.dot(axis));
    if (forward.lengthSq() < 1e-8) return;
    forward.normalize();
    // VaM 导出的骨骼在 glTF 中是平铺的兄弟节点，但每根骨骼的局部旋转
    // 仍表达头部朝向；优先用 head 骨跟踪动作/POSE，层级骨架同样适用。
    var parent = findHeadBone(root) || commonAncestor(eyes.left, eyes.right) || eyes.left.parent || eyes.left;
    var q = new THREE.Quaternion();
    parent.getWorldQuaternion(q);
    cameraFace.left = eyes.left;
    cameraFace.right = eyes.right;
    cameraFace.parent = parent;
    cameraFace.localForward.copy(forward).applyQuaternion(q.clone().invert()).normalize();
    cameraFace.valid = true;
  }

  function currentFaceFrame() {
    if (!cameraFace.valid || !model || !cameraFace.left || !cameraFace.right) return null;
    model.updateMatrixWorld(true);
    var l = new THREE.Vector3(), r = new THREE.Vector3();
    cameraFace.left.getWorldPosition(l);
    cameraFace.right.getWorldPosition(r);
    var q = new THREE.Quaternion();
    cameraFace.parent.getWorldQuaternion(q);
    var forward = cameraFace.localForward.clone().applyQuaternion(q);
    if (forward.lengthSq() < 1e-10) return null;
    forward.normalize();
    return { left: l, right: r, mid: l.clone().add(r).multiplyScalar(0.5), forward: forward };
  }

  function cameraYawDirection(face) {
    // 水平面内与两眼连线垂直；用脸部朝向选前后方向，避免仰拍/俯拍改变画面高度。
    var e = face.left.clone().sub(face.right);
    e.y = 0;
    if (e.lengthSq() < 1e-10) {
      var f = new THREE.Vector3(face.forward.x, 0, face.forward.z);
      if (f.lengthSq() < 1e-10) f.set(0, 0, 1);
      return f.normalize();
    }
    var dir = new THREE.Vector3(e.z, 0, -e.x).normalize();
    if (dir.x * face.forward.x + dir.z * face.forward.z < 0) dir.negate();
    return dir;
  }

  function updateCameraPresetUi() {
    var full = $('camFull'), half = $('camHalf');
    if (full) {
      full.classList.toggle('active', cameraPreset === 'full');
      full.setAttribute('aria-pressed', cameraPreset === 'full' ? 'true' : 'false');
    }
    if (half) {
      half.classList.toggle('active', cameraPreset === 'half');
      half.setAttribute('aria-pressed', cameraPreset === 'half' ? 'true' : 'false');
    }
  }

  // 两个正面镜头：full 用全身包围盒适配视口；half 取包围盒顶部三分之一
  // （头到上腹部），并按窗口纵横比额外约束上半身宽度，避免窄卡片裁掉肩膀。
  function applyCameraPreset(mode, opts) {
    if (isThumb || !cameraBounds) return;
    if (!modelLoaded && !(opts && opts.force)) return;
    if (mode !== 'half') mode = 'full';
    var w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
    var aspect = w / h;
    var tanV = Math.tan(camera.fov * Math.PI / 360);
    var size = cameraBounds.size, center = cameraBounds.center;
    var target = new THREE.Vector3();
    var dist;
    if (mode === 'half') {
      var sliceH = Math.max(1e-4, size.y / 3);
      target.set(center.x, cameraBounds.max.y - sliceH * 0.5, center.z);
      var upperWidth = cameraBounds.upperWidth || Math.min(size.x, Math.max(size.y * 0.30, size.x * 0.24));
      var distV = (sliceH * 0.5) / tanV;
      var distH = (upperWidth * 0.5) / tanV / Math.max(0.001, aspect);
      dist = Math.max(distV, distH) * CAMERA_HALF_FIT;
    } else {
      target.copy(center);
      var distY = (size.y * 0.5) / tanV;
      var distX = (size.x * 0.5) / tanV / Math.max(0.001, aspect);
      dist = Math.max(distY, distX) * CAMERA_FULL_FIT;
    }
    if (!isFinite(dist) || dist <= 0) dist = cameraBounds.radius * 3 + 0.1;
    camera.aspect = aspect;
    // 用左右眼骨骼确定正面：target 横向对齐两眼中点；镜头沿眼骨当前
    // 人脸的水平左右朝向后退，左右眼到镜头的距离基本相等（头部被 POSE/动作旋转也适用）。
    var face = currentFaceFrame();
    if (face) {
      target.x = face.mid.x;
      target.z = face.mid.z;
      var dir = cameraYawDirection(face);
      if (mode === 'half') {
        // 半身镜头稍微降低到脸部正前方（沿头部俯仰），让人物看起来在看镜头；
        // target 仍是半身取景框中心，因此不会改变取景范围。
        camera.position.copy(face.mid).addScaledVector(face.forward, dist);
      } else {
        // 全身镜头保持水平，避免俯拍人物。
        camera.position.copy(target).addScaledVector(dir, dist);
      }
    } else {
      // 没有可识别眼骨的模型退回世界 +Z 正面。
      camera.position.set(target.x, target.y, target.z + dist);
    }
    controls.target.copy(target);
    camera.near = Math.max(0.001, dist * 0.005);
    camera.far = Math.max(camera.near + 1, dist * 60);
    camera.updateProjectionMatrix();
    camera.lookAt(target);
    controls.minDistance = cameraBounds.radius * 0.08;
    controls.maxDistance = cameraBounds.radius * 40;
    controls.update();
    cameraPreset = mode;
    cameraPresetPose.pos.copy(camera.position);
    cameraPresetPose.target.copy(controls.target);
    cameraPresetPose.valid = true;
    updateCameraPresetUi();
    if (!opts || !opts.silent) showToast(mode === 'half' ? '镜头：半身' : '镜头：全身');
  }

  function initCameraSwitchUi() {
    var full = $('camFull'), half = $('camHalf');
    if (full) full.addEventListener('click', function () {
      if (!isThumb) applyCameraPreset('full');
    });
    if (half) half.addEventListener('click', function () {
      if (!isThumb) applyCameraPreset('half');
    });
    updateCameraPresetUi();
  }
  initCameraSwitchUi();

  // 测试/诊断：返回当前镜头与模型包围盒，便于确认全身/半身在各种窗口比例下的投影。
  window.__MB_CAMERA = function () {
    var face = currentFaceFrame();
    var eyes = null;
    if (face) {
      camera.updateMatrixWorld(true);
      var dl = camera.position.distanceTo(face.left);
      var dr = camera.position.distanceTo(face.right);
      var pl = face.left.clone().project(camera);
      var pr = face.right.clone().project(camera);
      eyes = {
        left: face.left.toArray(),
        right: face.right.toArray(),
        mid: face.mid.toArray(),
        forward: face.forward.toArray(),
        distLeft: dl,
        distRight: dr,
        distanceDelta: Math.abs(dl - dr),
        ndcLeft: [pl.x, pl.y, pl.z],
        ndcRight: [pr.x, pr.y, pr.z]
      };
    }
    return {
      preset: cameraPreset,
      viewport: [window.innerWidth, window.innerHeight],
      aspect: camera.aspect,
      fov: camera.fov,
      position: camera.position.toArray(),
      target: controls.target.toArray(),
      near: camera.near,
      far: camera.far,
      bounds: cameraBounds ? {
        min: cameraBounds.min.toArray(),
        max: cameraBounds.max.toArray(),
        center: cameraBounds.center.toArray(),
        size: cameraBounds.size.toArray(),
        radius: cameraBounds.radius,
        shoulderSpan: cameraBounds.shoulderSpan,
        upperWidth: cameraBounds.upperWidth
      } : null,
      eyes: eyes,
      fit: { full: CAMERA_FULL_FIT, half: CAMERA_HALF_FIT }
    };
  };

  function materialAt(clientX, clientY) {
    var rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    var hits = raycaster.intersectObject(model, true);
    for (var i = 0; i < hits.length; i++) {
      var o = hits[i].object;
      if (!o.isMesh || !o.material) continue;
      if (o.userData && o.userData.__mbOverlay) continue;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      var mat = null;
      if (Array.isArray(o.material) && hits[i].face && typeof hits[i].face.materialIndex === 'number') {
        mat = mats[hits[i].face.materialIndex] || null;
      } else {
        for (var j = 0; j < mats.length; j++) {
          if (mats[j] && mats[j].visible !== false) { mat = mats[j]; break; }
        }
      }
      if (mat && mat.visible !== false) return mat;
    }
    return null;
  }

  // Left-click without dragging opens that material's editor in the panel.
  renderer.domElement.addEventListener('pointerdown', function (e) {
    if (e.button === 0) {
      leftDown = { x: e.clientX, y: e.clientY };
      leftMoved = false;
    } else if (e.button === 2) {
      rightDown = { x: e.clientX, y: e.clientY };
      rightMoved = false;
    }
  });
  window.addEventListener('pointermove', function (e) {
    var dx = 0, dy = 0;
    if (rightDown) { dx = Math.abs(e.clientX - rightDown.x); dy = Math.abs(e.clientY - rightDown.y); }
    else if (leftDown) { dx = Math.abs(e.clientX - leftDown.x); dy = Math.abs(e.clientY - leftDown.y); }
    if (rightDown && (e.buttons & 2) && (dx > 4 || dy > 4)) rightMoved = true;
    if (leftDown && (e.buttons & 1) && (dx > 4 || dy > 4)) leftMoved = true;
  });
  window.addEventListener('pointerup', function (e) {
    if (e.button !== 0 || !leftDown) return;
    var dragged = leftMoved || Math.abs(e.clientX - leftDown.x) > 4 || Math.abs(e.clientY - leftDown.y) > 4;
    leftDown = null;
    leftMoved = false;
    if (dragged || isThumb || isEmbed || !model || !modelLoaded || !matPanelApi) return;
    if (e.target !== renderer.domElement) return;
    var mat = materialAt(e.clientX, e.clientY);
    if (!mat) return;
    var picked = matPanelApi.openMaterial(mat);
    if (picked) showToast('已选中材质：' + picked + '（右侧可调整反光与透明度）');
  });

  // Right-click without dragging hides the material under the cursor.
  renderer.domElement.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    var dragged = rightMoved || (rightDown && (Math.abs(e.clientX - rightDown.x) > 4 ||
                                              Math.abs(e.clientY - rightDown.y) > 4));
    rightDown = null;
    rightMoved = false;
    if (dragged || isThumb || !model || !modelLoaded || !matPanelApi) return;
    var mat = materialAt(e.clientX, e.clientY);
    if (!mat) return;
    var hiddenName = matPanelApi.hideMaterial(mat);
    if (hiddenName) {
      showToast(isEmbed
        ? '已隐藏：' + hiddenName + '（点「全部」可恢复）'
        : '已隐藏：' + hiddenName + '（右侧面板可重新勾选）');
    }
  });

  function resetView() {
    if (!modelLoaded) return;
    if (!isThumb && cameraBounds && cameraPreset) {
      applyCameraPreset(cameraPreset, { silent: true });
      return;
    }
    camera.position.copy(home.pos);
    controls.target.copy(home.target);
    controls.update();
  }

  function fmtNum(n) { return Math.round(n || 0).toLocaleString('en-US'); }

  function updateHud(summary, computed) {
    if (isThumb) return;
    if (summary && summary.name) {
      $('hudName').textContent = summary.name;
      document.title = summary.name + ' - ModelBrowser';
    }
    var g = summary && summary.glb ? summary.glb : null;
    var tris = (g && g.triangles) || (computed ? computed.tris : 0);
    var verts = (g && g.vertices) || (computed ? computed.verts : 0);
    var meshes = (g && g.meshes) || (computed ? computed.meshes : 0);
    if (!tris && !verts) return;
    $('hudMeta').textContent = fmtNum(tris) + ' 三角面 · ' + fmtNum(verts) + ' 顶点 · ' + fmtNum(meshes) + ' 网格';
  }

  // Body / clothing skinning pipeline: optional elbow weight refinement,
  // volume-preserving DQS skinning and elbow corrective morph targets.
  function setupSkinPipeline() {
    elbowState = null;
    twistState = null;
    var audit = { dqs: window.__MB_DQS !== false, refinedVerts: 0, refinedMeshes: 0,
                  morphAdded: 0, morphAttached: 0, morphMeshes: 0 };
    window.__MB_SKIN_AUDIT = audit;
    // Thumbnails only need one 720x900 frame: skip DQS recompiles, elbow
    // weight refinement and twist-helper weight edits to save startup/GPU work.
    if (!model || isThumb) return;
    model.traverse(function (o) {
      if (!o.isSkinnedMesh) return;
      if (window.MBDqsSkinning) window.MBDqsSkinning.enableMesh(o, o.material);
    });
    if (!rigState || !rigState.rig || !window.MBElbowTools) return;
    window.MBElbowTools.refineWeights(model, rigState, audit);
    if (!isThumb) elbowState = window.MBElbowTools.setupCorrectives(model, rigState, audit);
    window.__MB_ELBOW = elbowState;
    twistState = window.MBElbowTools.setupTwistHelpers(model, rigState, audit);
    window.__MB_TWIST = twistState;
  }

  var shaderWarmupPending = false;
  var warmupGen = 0;

  // Upload every texture referenced by a model material right away so the
  // upload overlaps the asynchronous shader links started by warmupModelShaders.
  function preuploadModelTextures() {
    if (!model) return 0;
    var seen = [];
    var list = [];
    function add(t) {
      if (!t || !t.isTexture || seen.indexOf(t) >= 0) return;
      seen.push(t);
      list.push(t);
    }
    model.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      for (var i = 0; i < mats.length; i++) {
        var m = mats[i];
        if (!m) continue;
        for (var k in m) {
          var v = m[k];
          if (v && v.isTexture) add(v);
        }
      }
    });
    for (var j = 0; j < list.length; j++) {
      try { renderer.initTexture(list[j]); } catch (e) { /* first render retries */ }
    }
    return list.length;
  }

  // Compile all material shader programs without blocking: with
  // KHR_parallel_shader_compile every linkProgram is issued first, then the
  // GPU links them in parallel while the textures are being uploaded. The
  // blocking first-render path used to spend seconds on this serially.
  function warmupModelShaders() {
    var gen = ++warmupGen;
    var gl = renderer.getContext();
    var ext = gl.getExtension('KHR_parallel_shader_compile');
    if (!ext) { if (gen === warmupGen) shaderWarmupPending = false; thumbMark('shadersReady'); return; }
    var programs = [];
    var origLink = gl.linkProgram;
    gl.linkProgram = function (p) { origLink.call(gl, p); programs.push(p); };
    var prevCheck = renderer.debug.checkShaderErrors;
    renderer.debug.checkShaderErrors = false;
    window.__MB_ASYNC_COMPILE = true;
    var t0 = performance.now();
    try {
      renderer.compile(scene, camera);
    } catch (e) {
      console.warn('shader warmup failed', e);
    }
    window.__MB_ASYNC_COMPILE = false;
    renderer.debug.checkShaderErrors = prevCheck;
    gl.linkProgram = origLink;
    var texCount = preuploadModelTextures();
    if (!programs.length) { if (gen === warmupGen) shaderWarmupPending = false; thumbMark('shadersReady'); return; }
    shaderWarmupPending = true;
    thumbMark('warmupStarted');
    window.__MB_SHADER_WARM = { parallel: true, programs: programs.length, textures: texCount, ms: 0 };
    (function poll() {
      // A newer model load started its own warmup; this stale poll must not
      // clear the new model's pending flag.
      if (gen !== warmupGen) return;
      var pending = 0;
      for (var i = 0; i < programs.length; i++) {
        if (!gl.getProgramParameter(programs[i], ext.COMPLETION_STATUS_KHR)) pending++;
      }
      if (pending > 0) { setTimeout(poll, 8); return; }
      var failed = 0;
      for (var j = 0; j < programs.length; j++) {
        if (!gl.getProgramParameter(programs[j], gl.LINK_STATUS)) failed++;
      }
      if (failed) console.warn('shader warmup: ' + failed + ' program(s) failed to link');
      // Prime the driver's uniform reflection here: the first ACTIVE_UNIFORMS
      // query per program costs ~100 ms inside the first draw otherwise, while
      // issuing it right after the link completes takes under a millisecond.
      for (var k = 0; k < programs.length; k++) {
        gl.getProgramParameter(programs[k], gl.ACTIVE_UNIFORMS);
      }
      if (window.__MB_SHADER_WARM) window.__MB_SHADER_WARM.ms = Math.round(performance.now() - t0);
      if (window.__MB_SWITCH && !window.__MB_SWITCH.shaderMs) {
        window.__MB_SWITCH.shaderMs = Math.round(performance.now() - window.__MB_SWITCH.startMs);
      }
      shaderWarmupPending = false;
      thumbMark('shadersReady');
    })();
  }

  // Release all GPU/CPU resources owned by a model tree (including the overlay
  // shells and LOD-upgraded texture bitmaps created by the viewer).
  function disposeModel(root) {
    if (!root) return;
    var geos = [], mats = [], texs = [], bmps = [];
    root.traverse(function (o) {
      if (o.geometry && geos.indexOf(o.geometry) < 0) geos.push(o.geometry);
      if (o.skeleton && typeof o.skeleton.dispose === 'function') {
        try { o.skeleton.dispose(); } catch (e) { /* ignore */ }
      }
      var ms = Array.isArray(o.material) ? o.material : [o.material];
      for (var i = 0; i < ms.length; i++) {
        var m = ms[i];
        if (!m || mats.indexOf(m) >= 0) continue;
        mats.push(m);
        for (var k in m) {
          var v = m[k];
          if (v && v.isTexture && texs.indexOf(v) < 0) texs.push(v);
        }
      }
    });
    texs.forEach(function (t) {
      var img = t.image;
      if (img && typeof img.close === 'function' && bmps.indexOf(img) < 0) bmps.push(img);
      try { t.dispose(); } catch (e) { /* ignore */ }
    });
    bmps.forEach(function (b) { try { b.close(); } catch (e) { /* ignore */ } });
    mats.forEach(function (m) { try { m.dispose(); } catch (e) { /* ignore */ } });
    geos.forEach(function (g) { try { g.dispose(); } catch (e) { /* ignore */ } });
  }

  function onModelLoaded(gltf) {
    thumbMark('onModelLoaded');
    hideErr();
    var fromLod = lodModelPending;
    cancelLodSwap();
    clearAnimations();
    if (model) {
      scene.remove(model);
      disposeModel(model);
      model = null;
    }
    model = gltf.scene || gltf.scenes[0];
    var tris = 0, verts = 0, meshes = 0;
    model.traverse(function (o) {
      if (!o.isMesh) return;
      meshes++;
      var g = o.geometry;
      var pos = g.attributes.position;
      if (pos) verts += pos.count;
      tris += (g.index ? g.index.count : (pos ? pos.count : 0)) / 3;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach(function (m) {
        if (!m) return;
        m.visible = true;
        if (m.transparent) m.depthWrite = false;
        if ('envMapIntensity' in m) m.envMapIntensity = envIntensity;
        if (m.map) m.map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        if (m.normalMap) m.normalMap.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        m.needsUpdate = true;
      });
    });
    captureMaterialBase(model);
    captureHairMorph(model);
    applyAllOverrides(model);
    scene.add(model);

    setupAnimations(gltf);
    thumbMark('animationsReady');
    setupHairSystem(gltf);
    thumbMark('hairReady');
    setupSkinPipeline();
    captureFaceOrientation(model);
    thumbMark('skinReady');
    applyDeferredInitialPose();
    thumbMark('poseReady');
    if (!isThumb) {
      buildMaterialPanel(model, modelId);
      $('matPanel').classList.add('show');
      $('matPanel').classList.toggle('collapsed', !!viewerCfg.collapsed);
      $('mpToggle').textContent = viewerCfg.collapsed ? '+' : '−';
    }

    var box = new THREE.Box3().setFromObject(model);
    var center = box.getCenter(new THREE.Vector3());
    var size = box.getSize(new THREE.Vector3());
    var radius = Math.max(size.x, size.y, size.z) * 0.5;
    if (isThumb) {
      var vfov = camera.fov * Math.PI / 180;
      var aspect = window.innerWidth / Math.max(1, window.innerHeight);
      var distY = (size.y * 0.5) / Math.tan(vfov / 2);
      var distX = (size.x * 0.5) / Math.tan(vfov / 2) / aspect;
      var dist = Math.max(distY, distX * THUMB_FIT_MARGIN) * THUMB_FIT_MARGIN;
      if (!isFinite(dist) || dist <= 0) dist = radius * 3 + 0.1;
      // 后台/无头缩略图改为全身正面：横向对齐双眼中点，朝向跟随眼骨头部的 yaw。
      var target = center.clone();
      var face = currentFaceFrame();
      var dir = new THREE.Vector3(0, 0, 1);
      if (face) {
        target.x = face.mid.x;
        target.z = face.mid.z;
        dir = cameraYawDirection(face);
      }
      home.target.copy(target);
      home.pos.copy(target).addScaledVector(dir, dist);
      camera.position.copy(home.pos);
      camera.near = Math.max(0.001, dist * 0.005);
      camera.far = dist * 60;
      camera.lookAt(target);
      camera.updateProjectionMatrix();
      controls.target.copy(target);
      controls.minDistance = radius * 0.08;
      controls.maxDistance = radius * 40;
      controls.update();
    } else {
      model.updateMatrixWorld(true);
      var shoulderSpan = modelArmSpan(model);
      var upperWidth = shoulderSpan > 0
        ? Math.min(size.x, Math.max(shoulderSpan * 1.7, size.x * 0.24))
        : Math.min(size.x, Math.max(size.y * 0.30, size.x * 0.24));
      cameraBounds = {
        min: box.min.clone(),
        max: box.max.clone(),
        center: center.clone(),
        size: size.clone(),
        radius: radius,
        shoulderSpan: shoulderSpan,
        upperWidth: upperWidth
      };
      cameraPreset = 'full';
      applyCameraPreset('full', { silent: true, force: true });
    }

    // Align the thumbnail veil with the viewer's own initial framing so the
    // real model appears right underneath it when the veil fades out.
    veilFitScale = 1;
    if (!isThumb && veilThumb && veilThumb.naturalWidth) {
      var k = veilAlignScale(size);
      veilFitScale = k;
      veilThumb.style.transform = 'translate(-50%, -50%) scale(' + k.toFixed(4) + ')';
    }

    updateHud(summaryInfo, { tris: tris, verts: verts, meshes: meshes });
    thumbMark('framingReady');
    warmupModelShaders();
    modelLoaded = true;
    thumbMark('modelLoaded');
    if (!isThumb && fromLod) startLodUpgrade(gltf);
  }

  // Model textures are content-addressed and served from the shared store.
  // The session token stays out of the GLB files and is attached to local
  // texture requests here, so the same model files stay reusable across runs.
  var textureManager = new THREE.LoadingManager();
  textureManager.setURLModifier(function (url) {
    if (url.indexOf('/file/textures/') >= 0 && !/[?&]t=/.test(url)) {
      return url + (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + encodeURIComponent(token);
    }
    return url;
  });
  var loader = new THREE.GLTFLoader(textureManager);
  var modelFetchPromise = null;
  var lodModelPending = false;
  var lodUpgrade = null;
  var lodSwapTimer = 0;
  var fullBufferPromise = null;
  var fullBufferCancel = null;
  var modelSeq = 0;

  function abortFullBuffer() {
    if (fullBufferCancel) {
      var fn = fullBufferCancel;
      fullBufferCancel = null;
      try { fn(); } catch (e) { /* ignore */ }
    }
    fullBufferPromise = null;
  }

  function fetchFullBuffer(fetchId) {
    if (!fullBufferPromise) {
      var id = fetchId || modelId;
      var fullUrl = '/api/models/' + encodeURIComponent(id) + '/file/model.glb?t=' + encodeURIComponent(token);
      var fullAbsUrl = new URL(fullUrl, location.href).href;
      var cancelFn = null;
      // Fetching and assembling the 100+ MB buffer on a worker keeps the main
      // thread free while the preview is being prepared.
      fullBufferPromise = new Promise(function (resolve, reject) {
        var settled = false;
        var worker = null;
        var url = null;
        var ac = null;
        function cleanup() {
          if (worker) {
            try { worker.onmessage = null; worker.onerror = null; worker.terminate(); } catch (e) { /* ignore */ }
          }
          if (url) { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }
          worker = null;
          url = null;
          cancelFn = null;
        }
        function finish(err, buf) {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err); else resolve(buf);
        }
        cancelFn = function () {
          if (ac) { try { ac.abort(); } catch (e) { /* ignore */ } }
          finish(new Error('已取消'));
        };
        try {
          var src = 'self.onmessage=function(e){fetch(e.data,{cache:"no-store"}).then(function(r){' +
            'if(!r.ok)throw new Error("HTTP "+r.status);return r.arrayBuffer();}).then(function(b){self.postMessage(b,[b]);},' +
            'function(err){self.postMessage({error:String(err&&err.message||err)});});};';
          url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
          worker = new Worker(url);
        } catch (e) { worker = null; }
        if (!worker) {
          try { ac = new AbortController(); } catch (e) { ac = null; }
          fetch(fullUrl, { cache: 'no-store', signal: ac ? ac.signal : undefined }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.arrayBuffer();
          }).then(function (b) { finish(null, b); }, function (err) { finish(err); });
          return;
        }
        worker.onmessage = function (ev) {
          if (ev.data && ev.data.error) finish(new Error(ev.data.error)); else finish(null, ev.data);
        };
        worker.onerror = function () { finish(new Error('读取完整模型失败')); };
        worker.postMessage(fullAbsUrl);
      });
      // Consumed later by the upgrade step, which reports failures itself.
      fullBufferPromise.catch(function () { /* handled in runLodSwap */ });
      fullBufferCancel = cancelFn;
    }
    return fullBufferPromise;
  }

  function startModelFetch(useLodOpt) {
    if (modelFetchPromise) return modelFetchPromise;
    thumbMark('fetchStart');
    var fetchId = modelId;
    var seq = modelSeq;
    var useLod = useLodOpt === undefined ? hasLod : !!useLodOpt;
    var base = '/api/models/' + encodeURIComponent(fetchId) + '/file/';
    var fullUrl = base + 'model.glb?t=' + encodeURIComponent(token);
    var lodUrl = base + 'model_lod.glb?t=' + encodeURIComponent(token);
    function onProgress(e) {
      if (seq !== modelSeq) return;
      if (e && e.lengthComputable && e.total > 0) {
        var pct = Math.round(e.loaded / e.total * 100);
        if (freezeActive) freezeProgress(pct);
        else veilProgress(pct, '正在加载模型… ' + pct + '%');
      }
    }
    modelFetchPromise = new Promise(function (resolve, reject) {
      function loadFull() {
        lodModelPending = false;
        loader.load(fullUrl, function (gltf) {
          if (seq !== modelSeq) { disposeModel(gltf.scene || (gltf.scenes && gltf.scenes[0])); resolve(null); return; }
          thumbMark('gltfLoaded');
          resolve(gltf);
        }, onProgress, function (err) {
          if (seq === modelSeq) reject(err);
        });
      }
      if (!useLod) { loadFull(); return; }
      // New imports ship a compact 720p-texture copy: paint it first, start
      // fetching the full GLB right away, then upgrade textures one by one.
      loader.load(lodUrl, function (gltf) {
        if (seq !== modelSeq) { disposeModel(gltf.scene || (gltf.scenes && gltf.scenes[0])); resolve(null); return; }
        thumbMark('gltfLoaded');
        lodModelPending = true;
        gltf.__mbFullPromise = fetchFullBuffer(fetchId);
        resolve(gltf);
      }, onProgress, function (err) {
        if (seq !== modelSeq) return;
        console.warn('LOD 模型载入失败，改用完整模型', err);
        loadFull();
      });
    });
    // Build the PMREM environment while the model downloads in the background.
    ensureEnvironment();
    return modelFetchPromise;
  }

  // ---- progressive full-resolution texture upgrade -------------------------
  // The LOD glb only differs in its PNG payload: geometry, materials and
  // texture/image indices line up 1:1 with model.glb. Once the preview is on
  // screen we fetch model.glb in the background, cut the original PNGs out of
  // its BIN chunk and swap them into the live textures one at a time.
  function cancelLodSwap() {
    if (lodSwapTimer) { clearTimeout(lodSwapTimer); lodSwapTimer = 0; }
    if (lodUpgrade) { lodUpgrade.cancelled = true; lodUpgrade = null; }
    lodModelPending = false;
    window.__MB_TEX_UPGRADE = null;
  }

  function collectTextureMap(gltf) {
    var byIndex = {};
    var parser = gltf && gltf.parser;
    if (!parser || !parser.associations) return byIndex;
    parser.associations.forEach(function (assoc, obj) {
      if (!assoc || typeof assoc.textures !== 'number' || !obj || !obj.isTexture) return;
      var list = byIndex[assoc.textures] || (byIndex[assoc.textures] = []);
      if (list.indexOf(obj) < 0) list.push(obj);
    });
    return byIndex;
  }

  function textureMimeFromUri(uri) {
    var clean = String(uri || '').split(/[?#]/)[0].toLowerCase();
    if (/\.jpg$|\.jpeg$/.test(clean)) return 'image/jpeg';
    if (/\.webp$/.test(clean)) return 'image/webp';
    return 'image/png';
  }

  function resolveFullTextureUri(uri) {
    try {
      var base = location.origin + '/api/models/' + encodeURIComponent(modelId) + '/file/model.glb';
      var abs = new URL(uri, base);
      if (abs.origin === location.origin && abs.pathname.indexOf('/api/') === 0 && !abs.searchParams.has('t')) {
        abs.searchParams.set('t', token);
      }
      return abs.href;
    } catch (e) {
      return uri;
    }
  }

  function parseGlbImageTable(buf) {
    var dv = new DataView(buf);
    if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546C67) throw new Error('不是有效的 GLB');
    var jsonLen = dv.getUint32(12, true);
    if (dv.getUint32(16, true) !== 0x4E4F534A) throw new Error('GLB 缺少 JSON 块');
    var json = JSON.parse(new TextDecoder('utf-8').decode(new Uint8Array(buf, 20, jsonLen)));
    var binHeader = 20 + jsonLen;
    var hasBin = binHeader + 8 <= buf.byteLength && dv.getUint32(binHeader + 4, true) === 0x004E4942;
    var binLen = hasBin ? dv.getUint32(binHeader, true) : 0;
    var binStart = binHeader + 8;
    var images = (json.images || []).map(function (im) {
      if (!im) return null;
      if (im.uri != null) {
        return {
          mime: im.mimeType || textureMimeFromUri(im.uri),
          size: 0,
          bytes: null,
          uri: resolveFullTextureUri(im.uri)
        };
      }
      if (im.bufferView == null || !hasBin) return null;
      var bv = json.bufferViews && json.bufferViews[im.bufferView];
      if (!bv) return null;
      var off = binStart + (bv.byteOffset || 0);
      var len = bv.byteLength || 0;
      if (len <= 0 || off + len > binStart + binLen || off + len > buf.byteLength) return null;
      return { mime: im.mimeType || 'image/png', size: len, bytes: new Uint8Array(buf, off, len) };
    });
    return { json: json, images: images };
  }

  function startLodUpgrade(gltf) {
    var byIndex = collectTextureMap(gltf);
    var state = {
      stage: 'fetch',
      done: 0,
      total: 0,
      previewTextures: Object.keys(byIndex).length,
      fullBytes: 0,
      texByIndex: byIndex,
      bufferPromise: null,
      cancelled: false
    };
    lodUpgrade = state;
    window.__MB_TEX_UPGRADE = state;
    state.bufferPromise = gltf.__mbFullPromise || fetchFullBuffer();
    state.bufferPromise.then(function (buf) {
      state.fullBytes = buf.byteLength;
    }).catch(function (err) {
      if (state.cancelled) return;
      state.stage = 'failed';
      console.warn('完整模型读取失败，保留预览贴图', err);
    });
  }

  function scheduleLodSwap() {
    if (!lodUpgrade || lodUpgrade.stage !== 'fetch' || lodSwapTimer) return;
    lodSwapTimer = setTimeout(function () {
      lodSwapTimer = 0;
      runLodSwap();
    }, 30);
  }

  function runLodSwap() {
    var state = lodUpgrade;
    if (!state || state.stage !== 'fetch' || state.cancelled) return;
    state.bufferPromise.then(function (buf) {
      if (state.cancelled) return;
      var parsed;
      try {
        parsed = parseGlbImageTable(buf);
      } catch (e) {
        state.stage = 'failed';
        console.warn('完整模型贴图解析失败，保留预览贴图', e);
        return;
      }
      var textures = parsed.json.textures || [];
      var bySource = {};
      for (var key in state.texByIndex) {
        if (!Object.prototype.hasOwnProperty.call(state.texByIndex, key)) continue;
        var texDef = textures[+key];
        if (!texDef || texDef.source == null) continue;
        var img = parsed.images[texDef.source];
        if (!img || (!img.bytes && !img.uri)) continue;
        var group = bySource[texDef.source];
        if (!group) {
          group = bySource[texDef.source] = {
            src: texDef.source, mime: img.mime, size: img.size, bytes: img.bytes, uri: img.uri || '', textures: []
          };
        }
        var list = state.texByIndex[key];
        for (var t = 0; t < list.length; t++) {
          if (group.textures.indexOf(list[t]) < 0) group.textures.push(list[t]);
        }
      }
      var jobs = Object.keys(bySource).map(function (k) { return bySource[k]; });
      // Larger sheets (4K face/torso) sharpen first, small ones follow.
      jobs.sort(function (a, b) { return b.size - a.size; });
      var closed = [];
      function closeOld(old, replacement) {
        if (!old || old === replacement || typeof old.close !== 'function') return;
        if (closed.indexOf(old) >= 0) return;
        closed.push(old);
        try { old.close(); } catch (e) { /* ignore */ }
      }
      state.total = jobs.length;
      state.stage = 'swapping';
      var index = 0;
      var active = 0;
      function finishSwap() {
        if (state.cancelled || state.stage === 'done') return;
        if (state.done >= state.total || (index >= jobs.length && active === 0)) {
          state.stage = 'done';
          state.bufferPromise = null;
          if (window.__MB_SWITCH && !window.__MB_SWITCH.texDoneMs) {
            window.__MB_SWITCH.texDoneMs = Math.round(performance.now() - window.__MB_SWITCH.startMs);
          }
          if (typeof window.__MB_TEX_REPORT === 'function') {
            try { console.info('[MB textures] ' + JSON.stringify(window.__MB_TEX_REPORT())); } catch (e) { /* ignore */ }
          }
        }
      }
      function startDecode(job) {
        active++;
        var loadImage = job.bytes
          ? Promise.resolve(job.bytes)
          : fetch(job.uri, { cache: 'force-cache' }).then(function (r) {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return r.arrayBuffer();
            }).then(function (buf) { return new Uint8Array(buf); });
        loadImage.then(function (bytes) {
          var blob = new Blob([bytes], { type: job.mime || 'image/png' });
          return createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        }).then(function (bmp) {
          if (state.cancelled) { if (bmp && bmp.close) bmp.close(); return; }
          for (var i = 0; i < job.textures.length; i++) {
            var tex = job.textures[i];
            var old = tex.image;
            var ow = old && (old.width || old.naturalWidth) || 0;
            var oh = old && (old.height || old.naturalHeight) || 0;
            var nw = bmp && (bmp.width || bmp.naturalWidth) || 0;
            var nh = bmp && (bmp.height || bmp.naturalHeight) || 0;
            // WebGL2 texStorage2D makes the GPU allocation immutable. Three.js
            // would only call texSubImage2D when the image changes, which cannot
            // grow a 720px LOD allocation to 4096px. Dispose so the next render
            // recreates the GPU texture at the full-resolution dimensions.
            if (ow !== nw || oh !== nh) tex.dispose();
            tex.image = bmp;
            tex.needsUpdate = true;
            closeOld(old, bmp);
          }
          state.done++;
        }, function (err) {
          console.warn('高清贴图替换失败 #' + job.src, err);
        }).then(function () {
          active--;
          finishSwap();
          pump();
        });
      }
      function pump() {
        if (state.cancelled) return;
        while (active < 2 && index < jobs.length) {
          startDecode(jobs[index++]);
        }
        finishSwap();
      }
      pump();
    }).catch(function (err) {
      if (state.cancelled) return;
      state.stage = 'failed';
      console.warn('完整模型读取失败，保留预览贴图', err);
    });
  }

  // ---- inputs / shortcuts -------------------------------------------------
  // W/S dolly in/out (like the wheel), A/D pan sideways, Z/X pan up/down,
  // arrow keys orbit (like left-drag), G toggles auto-rotation, R resets,
  // Esc returns to the library. Holding Shift speeds up the view keys.
  var MOVE_BOOST = 2.5;
  var moveKeys = {};
  var shiftDown = false;
  var _kv = new THREE.Vector3();
  var _ks = new THREE.Spherical();
  function applyKeyboardView(dt) {
    if (!controls || controls.enabled === false || dt <= 0) return;
    var boost = shiftDown ? MOVE_BOOST : 1;
    var px = (moveKeys.KeyD ? 1 : 0) - (moveKeys.KeyA ? 1 : 0);
    var py = (moveKeys.KeyZ ? 1 : 0) - (moveKeys.KeyX ? 1 : 0);
    if (px || py) {
      var mag = Math.sqrt(px * px + py * py) || 1;
      var dist = camera.position.distanceTo(controls.target) || 1;
      var step = dist * 0.55 * controls.panSpeed * boost * dt;
      var m = camera.matrixWorld.elements;
      var dx = (m[0] * px + m[4] * py) / mag * step;
      var dy = (m[1] * px + m[5] * py) / mag * step;
      var dz = (m[2] * px + m[6] * py) / mag * step;
      camera.position.x += dx; camera.position.y += dy; camera.position.z += dz;
      controls.target.x += dx; controls.target.y += dy; controls.target.z += dz;
    }
    var rx = (moveKeys.ArrowLeft ? 1 : 0) - (moveKeys.ArrowRight ? 1 : 0);
    var ry = (moveKeys.ArrowUp ? 1 : 0) - (moveKeys.ArrowDown ? 1 : 0);
    if (rx || ry) {
      _kv.copy(camera.position).sub(controls.target);
      _ks.setFromVector3(_kv);
      _ks.theta += rx * 1.15 * controls.rotateSpeed * boost * dt;
      _ks.phi += ry * 0.8 * controls.rotateSpeed * boost * dt;
      _ks.phi = Math.max(0.02, Math.min(Math.PI - 0.02, _ks.phi));
      _kv.setFromSpherical(_ks);
      camera.position.copy(controls.target).add(_kv);
      camera.lookAt(controls.target);
    }
    var pz = (moveKeys.KeyW ? 1 : 0) - (moveKeys.KeyS ? 1 : 0);
    if (pz) {
      var d0 = camera.position.distanceTo(controls.target) || 1;
      // Same per-notch factor as the wheel (0.95), applied smoothly over time.
      var nd = d0 * Math.pow(0.95, pz * 6 * controls.zoomSpeed * boost * dt);
      nd = Math.max(controls.minDistance, Math.min(controls.maxDistance, nd));
      _kv.copy(camera.position).sub(controls.target).multiplyScalar(nd / d0);
      camera.position.copy(controls.target).add(_kv);
    }
  }
  var MOVE_CODES = { KeyW: 1, KeyA: 1, KeyS: 1, KeyD: 1, KeyZ: 1, KeyX: 1, ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1 };
  window.addEventListener('keydown', function (e) {
    shiftDown = e.shiftKey;
    var t = e.target && e.target.tagName;
    if (t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isThumb) return;
    if (MOVE_CODES[e.code]) {
      moveKeys[e.code] = true;
      e.preventDefault();
      return;
    }
    if (e.code === 'KeyG') {
      if (e.repeat) return;
      controls.autoRotate = !controls.autoRotate;
      showToast('自动旋转：' + (controls.autoRotate ? '开' : '关'));
    } else if (e.code === 'KeyR') resetView();
    else if (e.key === 'Escape') {
      if (isEmbed) {
        e.preventDefault();
        try { window.parent.postMessage({ type: 'mb-close-model-viewer' }, location.origin); } catch (err) { /* ignore */ }
      } else {
        location.href = '/';
      }
    }
  });
  window.addEventListener('keyup', function (e) {
    shiftDown = e.shiftKey;
    if (MOVE_CODES[e.code]) {
      delete moveKeys[e.code];
      var t = e.target && e.target.tagName;
      if (t !== 'INPUT' && t !== 'SELECT' && t !== 'TEXTAREA') e.preventDefault();
    }
  });
  window.addEventListener('blur', function () { moveKeys = {}; shiftDown = false; });
  $('c').addEventListener('dblclick', resetView);

  // ---- resize + render loop ----------------------------------------------
  function resize() {
    var w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    // 只有镜头仍停留在当前预设位置时才随窗口重新适配；用户手动旋转/缩放后
    // 不强制拉回，避免调整窗口或卡片宽度时覆盖手动视角。
    if (!isThumb && modelLoaded && cameraBounds && cameraPresetPose.valid &&
        camera.position.distanceTo(cameraPresetPose.pos) < 1e-4 &&
        controls.target.distanceTo(cameraPresetPose.target) < 1e-4) {
      applyCameraPreset(cameraPreset, { silent: true });
    }
  }
  window.addEventListener('resize', resize);
  resize();

  // ---- in-viewer model switching -------------------------------------------
  // Load a different model into the same page: the WebGL context, PMREM
  // environment, light rig and parsed scripts stay alive, only the model
  // tree and its per-model state are replaced.
  function fetchViewerStateFor(id, seq) {
    return api('/api/models/' + encodeURIComponent(id) + '/viewer-state').then(function (st) {
      if (seq !== modelSeq) return null;
      if (!st || typeof st !== 'object') {
        initialPoseId = '';
        return null;
      }
      if (!viewerCfg.states || typeof viewerCfg.states !== 'object') viewerCfg.states = {};
      if (Array.isArray(st.states)) viewerCfg.states[id] = st.states;
      viewerCfg.collapsed = !!st.collapsed;
      if (st.hair && typeof st.hair === 'object') {
        normalizeHairCfg(st.hair);
        syncHairCfgUi();
      }
      var pid = typeof st.initialPoseId === 'string' ? st.initialPoseId.trim() : '';
      if (!ID_RX.test(pid)) {
        initialPoseId = '';
        return null;
      }
      if (posePayloadCache[pid]) {
        initialPoseId = pid;
        return null;
      }
      return api('/api/poses/' + encodeURIComponent(pid) + '/data').then(function (data) {
        if (seq !== modelSeq) return;
        if (data && data.bones) {
          initialPoseId = pid;
          posePayloadCache[pid] = data;
        } else {
          initialPoseId = '';
        }
      }).catch(function () {
        if (seq === modelSeq) initialPoseId = '';
      });
    }).catch(function () {
      if (seq === modelSeq) initialPoseId = '';
      /* fall back to the localStorage copy */
    }).then(function () {
      // 每次进入查看页都从「全部」材质开始，与缩略图画面保持一致
      if (seq === modelSeq && viewerCfg.hidden && typeof viewerCfg.hidden === 'object') delete viewerCfg.hidden[id];
      thumbMark('stateReady');
    });
  }

  function loadModelInfoFor(id, seq, pSummaryOpt) {
    var pSummary = pSummaryOpt || api('/api/models/' + encodeURIComponent(id));
    var pInfo = Promise.all([
      pSummary,
      api('/api/models/' + encodeURIComponent(id) + '/lighting')
    ]).then(function (arr) {
      if (seq !== modelSeq) return;
      summaryInfo = arr[0];
      updateHud(summaryInfo, null);
      applyLightingState(arr[1]);
    }).catch(function (e) {
      if (seq !== modelSeq) return;
      showErr('载入模型信息失败：' + (e && e.message ? e.message : e));
      applyConfig(BUILTIN);
    });
    var pBg = api('/api/models/' + encodeURIComponent(id) + '/background').then(function (res) {
      if (seq === modelSeq && res) applyBackgroundState(res);
    }).catch(function () { /* keep builtin gradient */ });
    var pMat = api('/api/models/' + encodeURIComponent(id) + '/materials').then(function (res) {
      if (seq !== modelSeq) return;
      matOvr = { version: 1, overrides: (res && res.overrides && typeof res.overrides === 'object') ? res.overrides : {} };
      applyAllOverrides(model);
      if (matPanelApi && matPanelApi.rebuild) matPanelApi.rebuild();
      else if (matPanelApi && matPanelApi.sync) matPanelApi.sync();
    }).catch(function () { /* keep converted defaults */ });
    return Promise.all([pInfo, pBg, pMat]);
  }

  function teardownModelForSwitch() {
    warmupGen++;
    shaderWarmupPending = false;
    if (model) {
      scene.remove(model);
      disposeModel(model);
      model = null;
    }
    modelLoaded = false;
    cameraBounds = null;
    cameraPresetPose.valid = false;
    cameraFace.valid = false;
    cameraFace.left = null;
    cameraFace.right = null;
    cameraFace.parent = null;
    elbowState = null;
    twistState = null;
    clearAnimations();
    matBase = {};
    matUsers = {};
    reflectOverlays = [];
    hairMorphMeshes = {};
    matPanelApi = null;
    matPanelEntries = null;
    pendingOpenName = null;
    if (hideFlashTimer) { clearTimeout(hideFlashTimer); hideFlashTimer = 0; }
    matSaveSeq++;
    $('mpList').innerHTML = '';
    $('mpCount').textContent = '';
    $('mpSearch').value = '';
    var sf = $('mpStateForm');
    if (sf) sf.hidden = true;
    var sb = $('stateBar');
    if (sb) sb.hidden = true;
    var sbc = $('sbChips');
    if (sbc) sbc.innerHTML = '';
    $('hpRow').hidden = true;
    var mpEl = $('matPanel');
    if (mpEl) mpEl.classList.remove('show');
    // A fresh page entry starts with default hair settings.
    hairCfg = { gravity: 1.0, weight: 1.0, air: 1.0, swing: 1.0, collide: 0, headRadius: 1.0, bodyRadius: 1.0, curves: {} };
    hairPhysicsOn = true;
    hideErr();
    if (renderer && renderer.renderLists && renderer.renderLists.dispose) {
      try { renderer.renderLists.dispose(); } catch (e) { /* ignore */ }
    }
  }

  function switchModel(nextId) {
    if (isThumb) return;
    if (!nextId || !ID_RX.test(nextId) || nextId === modelId) return;
    // Flush edits still waiting for their debounce timer while the outgoing
    // model id is still current.
    if (matSaveTimer) {
      clearTimeout(matSaveTimer);
      matSaveTimer = 0;
      flushMatSave();
    }
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
      flushViewerCfg();
    }
    var targetInfo = modelPickInfo[nextId];
    var targetName = targetInfo ? targetInfo.name : '';
    var seq = ++modelSeq;
    cancelLodSwap();
    abortFullBuffer();
    modelFetchPromise = null;
    lodModelPending = false;
    teardownModelForSwitch();
    modelId = nextId;
    matOvr = { version: 1, overrides: {} };
    summaryInfo = null;
    bootDone = false;
    modelFrames = 0;
    frames = 0;
    window.__MB_VIEWER_READY = false;
    window.__MB_SHADER_WARM = null;
    var sw = { id: nextId, seq: seq, startMs: performance.now(), gltfMs: 0, preparedMs: 0, shaderMs: 0, revealedMs: 0, readyMs: 0, texDoneMs: 0, error: '' };
    window.__MB_SWITCH = sw;
    controls.enabled = false;
    controls.autoRotate = false;
    $('hudName').textContent = targetName || '加载中…';
    $('hudMeta').textContent = '';
    try { history.replaceState(null, '', '/view/' + encodeURIComponent(nextId) + location.search); } catch (e) { /* ignore */ }
    var sel = $('modelSel');
    if (sel) sel.value = nextId;
    armSwitchFreeze(targetName ? '正在切换到 ' + targetName : '正在切换模型…');

    var pCfg = fetchViewerStateFor(nextId, seq);
    var pSummary = api('/api/models/' + encodeURIComponent(nextId));
    loadModelInfoFor(nextId, seq, pSummary).then(function () { if (seq === modelSeq) bootDone = true; });
    // The injected flag only describes the first page load; the model summary
    // tells whether this model ships a 720p preview copy.
    pSummary.then(function (sum) { return !!(sum && sum.hasLod); }, function () { return false; }).then(function (lod) {
      if (seq !== modelSeq) return;
      hasLod = lod;
      var pGlb = startModelFetch(lod);
      pGlb.then(function () {
        if (window.__MB_SWITCH === sw) sw.gltfMs = Math.round(performance.now() - sw.startMs);
      });
      Promise.all([pCfg, pGlb]).then(function (arr) {
        if (seq !== modelSeq) return;
        if (freezeActive) freezeProgress(100, '正在准备画面…');
        else veilProgress(100, '正在准备画面…');
        onModelLoaded(arr[1]);
        if (window.__MB_SWITCH === sw) sw.preparedMs = Math.round(performance.now() - sw.startMs);
      }).catch(function (err) {
        if (seq !== modelSeq) return;
        sw.error = (err && err.message) ? err.message : String(err);
        revealVeil();
        showErr('模型载入失败：' + sw.error);
      });
    });
  }

  function switchOptionLabel(m, duplicate) {
    var label = m.name || m.id || '未命名';
    if (!duplicate) return label;
    var d = new Date(m.importedAt || 0);
    if (!isNaN(d.getTime())) {
      var p = function (x) { return (x < 10 ? '0' : '') + x; };
      label += '（' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + '）';
    } else {
      label += '（' + m.id + '）';
    }
    return label;
  }

  var modelSwitchPopulated = false;
  var modelPickInfo = {};
  function initModelSwitcher() {
    var sel = $('modelSel');
    if (!sel || isThumb || isEmbed || modelSwitchPopulated) return;
    api('/api/models').then(function (res) {
      var items = (res && res.items) || [];
      if (!items.length) { sel.style.display = 'none'; return; }
      var nameCount = {};
      items.forEach(function (m) {
        var nm = (m && (m.name || m.id)) || '';
        nameCount[nm] = (nameCount[nm] || 0) + 1;
      });
      items = items.filter(function (m) { return m && m.id; });
      items.sort(function (a, b) {
        return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN') ||
          new Date(b.importedAt || 0).getTime() - new Date(a.importedAt || 0).getTime();
      });
      sel.innerHTML = '';
      items.forEach(function (m) {
        var nm = m.name || m.id || '';
        var label = switchOptionLabel(m, nameCount[nm] > 1);
        var o = document.createElement('option');
        o.value = m.id;
        o.textContent = label;
        sel.appendChild(o);
        modelPickInfo[m.id] = { name: nm, label: label };
      });
      sel.value = modelId;
      if (sel.selectedIndex < 0) {
        var cur = document.createElement('option');
        cur.value = modelId;
        cur.textContent = '当前模型';
        sel.insertBefore(cur, sel.firstChild);
        sel.value = modelId;
      }
      sel.disabled = false;
      sel.onchange = function () {
        var v = sel.value;
        if (v && v !== modelId) switchModel(v);
      };
      modelSwitchPopulated = true;
    }).catch(function () { sel.style.display = 'none'; });
  }

  function markViewerReady() {
    window.__MB_VIEWER_READY = true;
    if (window.__MB_SWITCH && !window.__MB_SWITCH.readyMs) {
      window.__MB_SWITCH.readyMs = Math.round(performance.now() - window.__MB_SWITCH.startMs);
    }
  }

  var frames = 0;
  var thumbFrames = 0;
  var modelFrames = 0;
  var bootDone = false;
  var lightingReady = false;
  var lastTickMs = 0;
  // Load saved viewer state before the model so the material panel is built
  // with the right saved states and collapsed flag on first paint.
  var bootSeq = modelSeq;
  // Per-model initial POSE lives in viewer-state; thumbnails must wait for it
  // as well so a configured POSE replaces the raw T-pose in generated images.
  var viewerCfgReady = fetchViewerStateFor(modelId, bootSeq);
  if (!isThumb) {
    // Machine-wide viewing preferences stored in app settings: hair physics
    // thread count and BGM volume. localStorage stays as the initial cache.
    var pSettings = api('/api/settings').then(function (res) {
      var s = res && res.settings ? res.settings : null;
      if (!s) return;
      var n = parseInt(s.viewerHairWorkers, 10);
      hairWorkerSetting = n >= 1 ? Math.min(64, n) : 0;
      try { localStorage.setItem('mb_hair_workers', String(hairWorkerSetting)); } catch (e) { /* ignore */ }
      syncHairWorkerUi();
      applyServerBgmVolume(parseInt(s.viewerBgmVolume, 10));
    }).catch(function () {
      /* keep cached hair/BGM values when settings are unavailable */
    });
    viewerCfgReady = Promise.all([viewerCfgReady, pSettings]);
  }
  var fpsFrames = 0;
  var fpsSinceMs = 0;
  var fpsValue = 0;
  window.__MB_FPS = 0;
  function tick() {
    if (isThumb) {
      // Stop drawing once the thumbnail frames are ready.
      if (window.__THUMB_READY) return;
      requestAnimationFrame(tick);
      if (!modelLoaded || !lightingReady || shaderWarmupPending) return;
      if (frames === 0) thumbMark('renderStart');
      controls.update();
      syncOverlayVisibility();
      renderer.render(scene, camera);
      frames++;
      if (frames === 1) {
        thumbMark('firstFrame');
      }
      if (frames === 3) markViewerReady();
      thumbFrames++;
      if (thumbFrames >= 1) {
        window.__THUMB_READY = true;
        thumbMark('thumbReady');
      }
      return;
    }
    requestAnimationFrame(tick);
    var nowMs = performance.now();
    var dt = lastTickMs ? Math.min(0.05, (nowMs - lastTickMs) / 1000) : 0;
    lastTickMs = nowMs;
    if (animMixer && animPlaying && veilRevealed) animMixer.update(dt);
    if (animAction) syncAnimProgress(false);
    if (twistState && window.MBElbowTools) window.MBElbowTools.updateTwistHelpers(twistState);
    if (elbowState && window.MBElbowTools) window.MBElbowTools.update(elbowState);
    applyKeyboardView(dt);
    if (!hairFreeze) updateHairPhysics(dt);
    controls.update();
    syncOverlayVisibility();
    if (shaderWarmupPending) return;
    renderer.render(scene, camera);
    if (modelLoaded) {
      frames++;
      if (frames === 3) markViewerReady();
    }
    fpsFrames++;
    if (!fpsSinceMs) {
      fpsSinceMs = nowMs;
    } else if (nowMs - fpsSinceMs >= 500) {
      fpsValue = Math.round(fpsFrames * 1000 / (nowMs - fpsSinceMs));
      window.__MB_FPS = fpsValue;
      var fpsEl = $('hudFps');
      if (fpsEl) fpsEl.textContent = fpsValue + ' FPS';
      fpsFrames = 0;
      fpsSinceMs = nowMs;
    }
    if (modelLoaded && bootDone && !veilRevealed) {
      modelFrames++;
      if (modelFrames >= 2) revealVeil();
    }
  }

  // Developer/diagnostic hook: report the resolution of the texture objects
  // actually assigned to each material slot (not just the GLB image table).
  window.__MB_TEX_REPORT = function () {
    var report = { upgrade: null, materials: [] };
    var u = window.__MB_TEX_UPGRADE;
    if (u) {
      report.upgrade = {
        stage: u.stage, done: u.done, total: u.total,
        previewTextures: u.previewTextures, cancelled: !!u.cancelled
      };
    }
    if (!model) return report;
    var seen = {};
    var slotNames = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap',
      'aoMap', 'alphaMap', 'bumpMap', 'specularMap', 'clearcoatMap',
      'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap',
      'sheenRoughnessMap', 'transmissionMap', 'thicknessMap'];
    model.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      var list = Array.isArray(o.material) ? o.material : [o.material];
      for (var i = 0; i < list.length; i++) {
        var m = list[i];
        if (!m) continue;
        var key = m.uuid || m.name || String(i);
        if (seen[key]) continue;
        seen[key] = true;
        var item = { name: m.name || '', group: effectiveGroupOf(m, m.name || ''), slots: {} };
        for (var s = 0; s < slotNames.length; s++) {
          var tex = m[slotNames[s]];
          if (!tex) continue;
          var im = tex.image;
          item.slots[slotNames[s]] = {
            width: im ? (im.width || im.naturalWidth || 0) : 0,
            height: im ? (im.height || im.naturalHeight || 0) : 0
          };
        }
        report.materials.push(item);
      }
    });
    return report;
  };
  // Start the GLB request before the other boot requests and before the first
  // frame; the PMREM environment is built inside startModelFetch() while the
  // download is in flight.
  startModelFetch();
  tick();
  if (!isThumb && !isEmbed) {
    if (document.readyState === 'complete') setTimeout(initModelSwitcher, 0);
    else window.addEventListener('load', function () { initModelSwitcher(); });
  }

  // ---- boot ---------------------------------------------------------------
  if (isThumb) {
    // Thumbnails follow the same lighting priority as the viewer:
    // model-specific > global default > builtin, plus saved material overrides.
    Promise.all([
      api('/api/models/' + encodeURIComponent(modelId) + '/lighting').catch(function () { return null; }),
      api('/api/models/' + encodeURIComponent(modelId) + '/materials').catch(function () { return null; }),
      api('/api/models/' + encodeURIComponent(modelId) + '/background').catch(function () { return null; })
    ]).then(function (arr) {
      if (arr[0]) applyLightingState(arr[0]); else applyConfig(BUILTIN);
      if (arr[2]) applyBackgroundState(arr[2]);
      if (arr[1] && arr[1].overrides && typeof arr[1].overrides === 'object') matOvr = arr[1];
      applyAllOverrides(model);
      lightingReady = true;
      thumbMark('lightingReady');
    });
  } else {
    loadModelInfoFor(modelId, bootSeq).then(function () { if (bootSeq === modelSeq) bootDone = true; });
  }
  Promise.all([viewerCfgReady, modelFetchPromise]).then(function (arr) {
    if (bootSeq !== modelSeq) return;
    veilProgress(100, '正在准备画面…');
    onModelLoaded(arr[1]);
  }).catch(function (err) {
    if (bootSeq !== modelSeq) return;
    revealVeil();
    showErr('模型载入失败：' + ((err && err.message) ? err.message : err));
  });
})();
