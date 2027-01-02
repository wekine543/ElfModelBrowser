/* 人物关系网浏览模式：势力 / 小队 / 人物三层聚合、关系线、人物详情与模型绑定。 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var MODEL_WIDTH_MIN = 320;
  var MODEL_WIDTH_MAX = 1600;
  var cfg = null;

  var st = {
    data: null,
    loaded: false,
    loading: null,
    refreshing: false,
    active: false,
    built: false,
    chars: [],
    byId: {},
    factions: [],
    squads: [],
    factionById: {},
    squadById: {},
    edges: [],
    incident: {},
    bindings: {},
    models: [],
    jobs: [],
    jobReadySeen: {},
    selected: null,
    query: '',
    matches: [],
    matchHit: {},
    searchKb: -1,
    view: { x: 0, y: 0, scale: 1 },
    fitScale: 0.2,
    minScale: 0.08,
    maxScale: 1.8,
    savedUi: null,
    viewReady: false,
    viewPump: 0,
    animId: 0,
    drag: null,
    dropHover: null,
    nodes: {},
    hexGroups: {},
    factionBoundaries: {},
    factionHalos: {},
    squadBoundaries: {},
    squadLabels: {},
    factionLabels: {},
    edgeActiveG: null,
    detailSig: '',
    detailCharId: '',
    modelWidth: 0,
    modelWidthTouched: false,
    modelWidthSaveTimer: 0,
    modelViewer: null,
    cards: {},
    cardsStamp: '',
    cardsLoading: null,
    detailTab: 0,
    renaming: false,
    renameDraft: '',
    renameBusy: false,
    renameError: '',
    rarityEditing: false,
    rarityDraft: '',
    rarityBusy: false,
    rarityError: '',
    saveTimer: 0,
    bindRefreshTimer: 0
  };

  // ------------------------------------------------------------ helpers --

  function esc(s) {
    return cfg && cfg.escapeHtml ? cfg.escapeHtml(s) : String(s == null ? '' : s);
  }

  function hexA(hex, a) {
    var h = String(hex || '#8ab4ff').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    if (!isFinite(n)) return 'rgba(138,180,255,' + a + ')';
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  function avatarUrl(c) {
    if (!c || !c.avatar) return '';
    var av = String(c.avatar);
    if (av.indexOf('api/') === 0) {
      return '/' + av + (av.indexOf('?') >= 0 ? '&' : '?') + 't=' + encodeURIComponent(window.__MB_TOKEN__ || '');
    }
    return '/graph/' + av.split('/').map(encodeURIComponent).join('/');
  }

  function thumbUrl(modelId, version) {
    return '/api/models/' + encodeURIComponent(modelId) + '/thumb?t=' + encodeURIComponent(window.__MB_TOKEN__ || '') +
      '&v=' + encodeURIComponent(String(version || 0));
  }

  function initialOf(c) {
    var s = String((c && (c.cnName || c.name)) || '?').trim();
    return s ? s.charAt(0).toUpperCase() : '?';
  }

  function avatarBox(c, cls) {
    if (c && c.avatar) {
      return '<div class="' + cls + '"><img src="' + esc(avatarUrl(c)) + '" alt="" loading="lazy"></div>';
    }
    return '<div class="' + cls + '"></div>';
  }

  function uploadAvatarFile(id, file) {
    var c = st.byId[id];
    if (!c) return;
    var name = String((file && file.name) || '');
    var mime = String((file && file.type) || '').toLowerCase();
    if (!/^image\/(png|jpeg|webp)$/.test(mime)) {
      if (/\.png$/i.test(name)) mime = 'image/png';
      else if (/\.jpe?g$/i.test(name)) mime = 'image/jpeg';
      else if (/\.webp$/i.test(name)) mime = 'image/webp';
      else mime = '';
    }
    if (!mime) {
      cfg.toast('人物头像仅支持 PNG / JPG / WebP 图片');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      cfg.toast('图片不能超过 8 MB');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      cfg.toast('正在上传「' + (c.cnName || c.name) + '」的头像…');
      cfg.api('/api/characters/' + encodeURIComponent(id) + '/avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl: reader.result })
      }).then(function () {
        cfg.toast('已更新「' + (c.cnName || c.name) + '」的头像');
        return refreshGraphData();
      }).catch(function (e) {
        cfg.toast('头像上传失败：' + (e && e.message ? e.message : e));
      });
    };
    reader.onerror = function () { cfg.toast('读取图片失败'); };
    var payload = String((file && file.type) || '').toLowerCase() === mime ? file : new Blob([file], { type: mime });
    reader.readAsDataURL(payload);
  }

  function smoothClosedPath(points) {
    if (!points || points.length < 3) return '';
    var n = points.length;
    var d = 'M' + points[0][0].toFixed(1) + ',' + points[0][1].toFixed(1);
    for (var i = 0; i < n; i++) {
      var p0 = points[(i - 1 + n) % n];
      var p1 = points[i];
      var p2 = points[(i + 1) % n];
      var p3 = points[(i + 2) % n];
      var t = 0.28 / 6;
      var c1x = p1[0] + (p2[0] - p0[0]) * t;
      var c1y = p1[1] + (p2[1] - p0[1]) * t;
      var c2x = p2[0] - (p3[0] - p1[0]) * t;
      var c2y = p2[1] - (p3[1] - p1[1]) * t;
      d += 'C' + c1x.toFixed(1) + ',' + c1y.toFixed(1) + ' ' + c2x.toFixed(1) + ',' + c2y.toFixed(1) + ' ' +
        p2[0].toFixed(1) + ',' + p2[1].toFixed(1);
    }
    return d + 'Z';
  }

  function chamferRectPath(cx, cy, w, h, cut) {
    var x0 = cx - w / 2, y0 = cy - h / 2, x1 = cx + w / 2, y1 = cy + h / 2;
    cut = Math.min(cut, w / 4, h / 4);
    return 'M' + (x0 + cut) + ',' + y0 + ' L' + (x1 - cut) + ',' + y0 + ' L' + x1 + ',' + (y0 + cut) +
      ' L' + x1 + ',' + (y1 - cut) + ' L' + (x1 - cut) + ',' + y1 + ' L' + (x0 + cut) + ',' + y1 +
      ' L' + x0 + ',' + (y1 - cut) + ' L' + x0 + ',' + (y0 + cut) + ' Z';
  }

  // 平顶正六边形：右侧尖角，上下为平边。
  var HEX_SIDE_UNIT = [
    [1, 0],
    [0.5, Math.sqrt(3) / 2],
    [-0.5, Math.sqrt(3) / 2],
    [-1, 0],
    [-0.5, -Math.sqrt(3) / 2],
    [0.5, -Math.sqrt(3) / 2]
  ];
  // 每条边对应的轴向邻居（顺序与 HEX_SIDE_UNIT 的 6 个顶点边一致）。
  var HEX_SIDE_NB = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];

  function hexPath(cx, cy, r) {
    var s = '';
    for (var i = 0; i < 6; i++) {
      s += (i === 0 ? 'M' : 'L') + (cx + HEX_SIDE_UNIT[i][0] * r).toFixed(1) + ',' +
        (cy + HEX_SIDE_UNIT[i][1] * r).toFixed(1);
    }
    return s + 'Z';
  }

  function buildHoneycombGeometry() {
    var r = st.layout.hexR || 92;
    var lookup = {};
    st.chars.forEach(function (c) {
      if (c.q == null || c.r == null) return;
      lookup[c.q + ',' + c.r] = c;
    });
    var squadEdges = {}, factionEdges = {};
    st.chars.forEach(function (c) {
      if (c.q == null || c.r == null) return;
      var px = c.x, py = c.y;
      for (var i = 0; i < 6; i++) {
        var v1 = HEX_SIDE_UNIT[i];
        var v2 = HEX_SIDE_UNIT[(i + 1) % 6];
        var seg = 'M' + (px + v1[0] * r).toFixed(1) + ',' + (py + v1[1] * r).toFixed(1) +
          'L' + (px + v2[0] * r).toFixed(1) + ',' + (py + v2[1] * r).toFixed(1);
        var nb = lookup[(c.q + HEX_SIDE_NB[i][0]) + ',' + (c.r + HEX_SIDE_NB[i][1])];
        if (!nb || nb.factionId !== c.factionId) {
          (factionEdges[c.factionId] = factionEdges[c.factionId] || []).push(seg);
        }
        if (!nb || nb.squadId !== c.squadId) {
          (squadEdges[c.squadId] = squadEdges[c.squadId] || []).push(seg);
        }
      }
    });
    return {
      hexR: r,
      squadEdges: squadEdges,
      factionEdges: factionEdges
    };
  }

  function isActiveJob(j) {
    return j && (j.status === 'queued' || j.status === 'converting' || j.status === 'importing' ||
      j.status === 'duplicate' || j.status === 'thumbnail');
  }

  function findModel(id) {
    for (var i = 0; i < st.models.length; i++) if (st.models[i].id === id) return st.models[i];
    return null;
  }

  // 上次选中的人物、画布视口与搜索词存到本地服务的数据目录，重启后仍在。
  function stateSnapshot() {
    return {
      selected: st.selected || null,
      query: st.query || '',
      view: { x: st.view.x, y: st.view.y, scale: st.view.scale },
      layoutWidth: st.layout ? st.layout.width : 0,
      layoutHeight: st.layout ? st.layout.height : 0
    };
  }

  function saveState() {
    if (!st.loaded || !st.built || !st.layout) return;
    try {
      var p = cfg.api('/api/graph/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(stateSnapshot()),
        keepalive: true
      });
      if (p && p.catch) p.catch(function () { /* 保存失败不打断浏览 */ });
    } catch (e) { /* ignore */ }
  }

  function saveStateSoon() {
    if (st.saveTimer) clearTimeout(st.saveTimer);
    st.saveTimer = setTimeout(function () { st.saveTimer = 0; saveState(); }, 180);
  }

  function flushState() {
    if (st.saveTimer) { clearTimeout(st.saveTimer); st.saveTimer = 0; }
    saveState();
  }

  // -------------------------------------------------------- data loading --

  function init(env) {
    cfg = env;
    st.models = (cfg.getModels && cfg.getModels()) || [];
    st.jobs = (cfg.getJobs && cfg.getJobs()) || [];
    bindStaticEvents();
    loadModelCardWidth();
    loadGraph();
    loadCards(false);
  }

  function populate(res) {
    st.data = res || {};
    if (!st.viewReady && res && res.ui) st.savedUi = res.ui;
    var layout = st.data.layout || { width: 3000, height: 2000, nodeW: 104, nodeH: 132 };
    st.layout = {
      width: Number(layout.width) || 3000,
      height: Number(layout.height) || 2000,
      nodeW: Number(layout.nodeW) || 104,
      nodeH: Number(layout.nodeH) || 132,
      hexR: Number(layout.hexR) || 92,
      hexH: Number(layout.hexH) || 159.35
    };
    st.factions = Array.isArray(st.data.factions) ? st.data.factions : [];
    st.squads = Array.isArray(st.data.squads) ? st.data.squads : [];
    st.chars = Array.isArray(st.data.characters) ? st.data.characters : [];
    st.edges = Array.isArray(st.data.edges) ? st.data.edges : [];
    st.bindings = st.data.bindings || {};
    st.factionById = {};
    st.squadById = {};
    st.byId = {};
    st.incident = {};
    st.factions.forEach(function (f) { st.factionById[f.id] = f; });
    st.squads.forEach(function (s) { st.squadById[s.id] = s; });
    st.chars.forEach(function (c) { st.byId[c.id] = c; st.incident[c.id] = []; });
    st.edges.forEach(function (e) {
      var a = st.byId[e.source], b = st.byId[e.target];
      if (!a || !b) return;
      var la = e.labels ? e.labels[a.id] : null;
      var lb = e.labels ? e.labels[b.id] : null;
      if (la) st.incident[a.id].push({ otherId: b.id, label: la, reverse: false });
      else if (lb) st.incident[a.id].push({ otherId: b.id, label: lb, reverse: true });
      if (lb) st.incident[b.id].push({ otherId: a.id, label: lb, reverse: false });
      else if (la) st.incident[b.id].push({ otherId: a.id, label: la, reverse: true });
    });
    // 自身关系优先排在前面，方便详情面板阅读。
    Object.keys(st.incident).forEach(function (id) {
      st.incident[id].sort(function (x, y) { return (x.reverse ? 1 : 0) - (y.reverse ? 1 : 0); });
    });
    if (st.selected && !st.byId[st.selected]) st.selected = null;
    var tc = $('tabCharCount');
    if (tc) tc.textContent = String(st.chars.length);
  }

  function loadGraph() {
    if (st.loading) return st.loading;
    st.loading = cfg.api('/api/graph').then(function (res) {
      st.loading = null;
      populate(res);
      st.loaded = true;
      if (!st.built) buildScene();
      else { updateNodeBindingsAll(); updateHud(); }
      hideEmpty();
      if (st.active) {
        pumpView();
        if (st.selected) { applySelectionUI(); renderDetail(); }
        refreshSearchUI(true);
      }
    }).catch(function (e) {
      st.loading = null;
      showEmpty('<b>读取人物关系数据失败</b><span>' + esc(e.message || '') + '</span>');
    });
    return st.loading;
  }

  // 人物卡导入改变关系网后重新读取 /api/graph，并重建连线与选中高亮。
  function refreshGraphData() {
    return cfg.api('/api/graph').then(function (res) {
      populate(res);
      st.loaded = true;
      st.detailSig = '';
      buildScene();
      hideEmpty();
      if (st.active) {
        pumpView();
        applySelectionUI();
        if (st.selected) renderDetail();
        refreshSearchUI(true);
      }
    });
  }

  function refreshBindings() {
    if (st.refreshing || !st.loaded) return;
    st.refreshing = true;
    cfg.api('/api/graph').then(function (res) {
      st.refreshing = false;
      updateBindings((res && res.bindings) || {});
    }).catch(function () {
      st.refreshing = false;
    });
  }

  function updateBindings(bindings) {
    st.bindings = bindings || {};
    if (st.modelViewer) {
      var vb = st.bindings[st.modelViewer.charId];
      if (!vb || vb.modelId !== st.modelViewer.modelId) closeModelViewer();
    }
    updateNodeBindingsAll();
    updateHud();
    st.detailSig = '';
    if (st.active && st.selected) renderDetail();
  }

  function scheduleBindingsRefresh() {
    if (st.bindRefreshTimer) return;
    st.bindRefreshTimer = setTimeout(function () {
      st.bindRefreshTimer = 0;
      refreshBindings();
    }, 600);
  }

  // ------------------------------------------------------ character cards --

  function loadCards(silent) {
    if (st.cardsLoading) return st.cardsLoading;
    st.cardsLoading = cfg.api('/api/cards').then(function (res) {
      st.cardsLoading = null;
      var map = {};
      ((res && res.cards) || []).forEach(function (card) {
        if (card && card.id) map[card.id] = card;
      });
      st.cards = map;
      applyNodeRarities();
      st.cardsStamp = String((res && res.updatedAt) || '') + '#' + Object.keys(map).length;
      st.detailSig = '';
      if (st.active && st.selected) renderDetail();
    }).catch(function (e) {
      st.cardsLoading = null;
      if (!silent && window.console) console.warn('character cards load failed', e);
    });
    return st.cardsLoading;
  }

  function cardById(id) {
    return (id && st.cards && st.cards[id]) || null;
  }

  function cardHeaderValue(card, label) {
    if (!card || !card.header) return '';
    for (var i = 0; i < card.header.length; i++) {
      if (card.header[i] && card.header[i].label === label) return String(card.header[i].value == null ? '' : card.header[i].value);
    }
    return '';
  }

  function cardSectionItem(card, label) {
    if (!card || !card.sections) return '';
    for (var i = 0; i < card.sections.length; i++) {
      var items = card.sections[i].items || [];
      for (var j = 0; j < items.length; j++) {
        if (items[j] && items[j].label === label) return String(items[j].value == null ? '' : items[j].value);
      }
    }
    return '';
  }

  var RARITY_OPTIONS = ['SSR', 'SR', 'R'];

  function cardRarity(raw) {
    raw = String(raw || '').trim();
    var value = raw.toUpperCase();
    var tier = 'r';
    if (value.indexOf('SSR') >= 0) tier = 'ssr';
    else if (value.indexOf('SR') >= 0) tier = 'sr';
    var badge = tier.toUpperCase();
    return {
      tier: tier,
      badge: badge,
      shortLabel: badge,
      full: raw || badge
    };
  }

  function setCardRarity(card, rarity) {
    if (!card) return;
    if (!Array.isArray(card.header)) card.header = [];
    var field = null;
    for (var i = 0; i < card.header.length; i++) {
      if (card.header[i] && card.header[i].label === '稀有度') { field = card.header[i]; break; }
    }
    if (field) field.value = rarity;
    else card.header.push({ label: '稀有度', value: rarity });
  }

  function applyNodeRarities() {
    if (!st.nodeEls) return;
    Object.keys(st.nodeEls).forEach(function (id) {
      var el = st.nodeEls[id];
      if (!el) return;
      var card = cardById(id);
      var rar = cardRarity(card ? cardHeaderValue(card, '稀有度') : 'R');
      el.classList.remove('rar-r', 'rar-sr', 'rar-ssr');
      el.classList.add('rar-' + rar.tier);
      el.setAttribute('data-rarity', rar.badge);
    });
  }

  function parseCardName(raw, fallbackEn, fallbackCn, fallbackTitle) {
    raw = String(raw || '').trim();
    // 英文名可能自带半角括号（如 luna (2)），只用最后一组不嵌套的括号拆中文名/称号。
    var m = raw.match(/^(.+?)\s*[（(]([^（(）)]+)[）)]\s*$/);
    if (m) {
      var en = m[1].trim();
      var parts = m[2].trim().split(/\s*\/\s*/);
      var cn = (parts[0] || en).trim();
      var title = (parts[1] || '').replace(/^[“"'「『]+|[”"'」』]+$/g, '').trim();
      return { en: en, cn: cn, title: title };
    }
    if (raw) return { en: raw, cn: raw, title: '' };
    return { en: fallbackEn || '', cn: fallbackCn || fallbackEn || '', title: fallbackTitle || '' };
  }

  function pad3(n) {
    var s = String(Math.max(0, Number(n) || 0));
    return ('000' + s).slice(-3);
  }

  function renderCardPane(section, charId) {
    if (!section) return '<div class="gd-none">暂无档案内容</div>';
    var items = Array.isArray(section.items) ? section.items : [];
    if (!items.length) return '<div class="gd-none">暂无内容</div>';
    var h = '<div class="gd-rows">';
    items.forEach(function (it) {
      var label = it && it.label ? it.label : '';
      var val = String(it && it.value != null ? it.value : '');
      // 人物卡的「关系网」与关系图共用数据，直接显示为可点击的关系列表。
      if (label === '关系网' && charId) {
        var inc = st.incident[charId] || [];
        h += '<div class="gd-row gd-row-rel">' +
          '<div class="gd-row-k"><span>' + esc(label) + '</span><em>' + inc.length + ' 条</em></div>' +
          (inc.length ? detailRelList(charId) : '<div class="gd-row-v">' + esc(val || '暂无关系记录') + '</div>') +
          '</div>';
        return;
      }
      var empty = !val.trim() || val.trim() === '未开放。' || val.trim() === '未开放';
      h += '<div class="gd-row' + (empty ? ' muted' : '') + '">' +
        '<div class="gd-row-k">' + esc(label) + '</div>' +
        '<div class="gd-row-v">' + esc(val || '—') + '</div></div>';
    });
    return h + '</div>';
  }

  function detailRelList(charId) {
    var inc = st.incident[charId] || [];
    if (!inc.length) return '';
    var h = '<div class="gd-rel-list">';
    inc.forEach(function (it) {
      var o = st.byId[it.otherId];
      if (!o) return;
      var of = st.factionById[o.factionId];
      var osq = st.squadById[o.squadId];
      h += '<button type="button" class="gd-rel-item" data-target="' + esc(o.id) + '">' +
        avatarBox(o, 'gd-rel-av') +
        '<div class="gd-rel-info"><div class="gd-rel-name">' + esc(o.cnName || o.name) +
        '<small>' + esc(o.name) + '</small></div><div class="gd-rel-sub">' +
        esc(of ? of.name : '') + (osq ? ' / ' + osq.name : '') + '</div></div>' +
        '<span class="gd-rel-label' + (it.reverse ? ' rev' : '') + '" title="' +
        (it.reverse ? '对方对当前人物的称呼' : '当前人物对对方的称呼') + '">' +
        esc((it.reverse ? '对方：' : '') + it.label) + '</span></button>';
    });
    return h + '</div>';
  }

  function exportCards(format, handle) {
    var token = encodeURIComponent(window.__MB_TOKEN__ || '');
    var url = '/api/cards/export/raw?format=' + encodeURIComponent(format) + '&t=' + token;
    var a = document.createElement('a');
    a.href = url;
    a.download = '';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { document.body.removeChild(a); } catch (e) { /* ignore */ } }, 800);
    cfg.toast('已开始导出全部人物卡（' + (format === 'csv' ? 'CSV 表格' : 'Markdown 模板') + '），文件保存在下载目录');
    handle.close();
  }

  // ------------------------------------------------------ rarity board --

  var TIER_DESC = { SSR: '顶级', SR: '精锐', R: '普通' };

  function characterRarity(c) {
    var card = c && cardById(c.id);
    return cardRarity(card ? cardHeaderValue(card, '稀有度') : 'R');
  }

  function rarityBoardSortKey(c) {
    var card = cardById(c.id);
    return card && typeof card.order === 'number' && card.order > 0 ? card.order : 1e9;
  }

  function rarityBoardCardHtml(c, state) {
    var rar = characterRarity(c);
    var name = c.cnName || c.name || c.id || '';
    var en = c.name || c.id || '';
    var pending = !!(state.pending && state.pending[c.id]);
    var img = c.avatar
      ? '<img src="' + esc(avatarUrl(c)) + '" alt="" draggable="false" loading="lazy">'
      : '';
    return '<div class="tier-card' + (pending ? ' pending' : '') + '" data-id="' + esc(c.id) + '" data-tier="' + rar.badge +
      '" draggable="' + (pending ? 'false' : 'true') + '" title="' +
      esc(name + (en && en !== name ? '（' + en + '）' : '') + ' · ' + rar.badge + ' · 拖拽调整稀有度') + '">' +
      '<div class="tier-card-av"><span class="tier-card-initial">' + esc(initialOf(c)) + '</span>' + img + '</div>' +
      '<div class="tier-card-name">' + esc(name) + '</div>' +
      '<div class="tier-card-en">' + esc(en && en !== name ? en : '') + '</div>' +
      '</div>';
  }

  function renderRarityBoard(state) {
    var board = state.board;
    if (!board || !document.body.contains(board)) return;
    var host = board.closest ? board.closest('.modal-body') : null;
    var scrollTop = host ? host.scrollTop : 0;
    var groups = { SSR: [], SR: [], R: [] };
    st.chars.forEach(function (c) {
      var tier = characterRarity(c).badge;
      (groups[tier] || groups.R).push(c);
    });
    RARITY_OPTIONS.forEach(function (tier) {
      groups[tier].sort(function (a, b) { return rarityBoardSortKey(a) - rarityBoardSortKey(b); });
    });
    var html = '<div class="tier-board-head"><span><b>拖拽</b>头像卡片到其他等级，松开后自动保存</span><em>共 ' +
      st.chars.length + ' 位人物</em></div>';
    RARITY_OPTIONS.forEach(function (tier) {
      var list = groups[tier];
      var cardsHtml = list.length
        ? list.map(function (c) { return rarityBoardCardHtml(c, state); }).join('')
        : '<div class="tier-empty">将此处的卡片拖到这里</div>';
      html += '<section class="tier-row tier-' + tier.toLowerCase() + '" data-tier="' + tier + '">' +
        '<div class="tier-label"><div class="tier-rank">' + tier + '</div>' +
        '<div class="tier-desc">' + esc(TIER_DESC[tier] || '') + '</div>' +
        '<div class="tier-count">' + list.length + ' 人</div></div>' +
        '<div class="tier-items">' + cardsHtml + '</div></section>';
    });
    board.innerHTML = html;
    state.hoverRow = null;
    if (host) host.scrollTop = scrollTop;
  }

  function tierDragHasCard(e) {
    var types = e && e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    for (var i = 0; i < types.length; i++) {
      if (types[i] === 'application/x-mb-tier-card') return true;
    }
    return false;
  }

  function clearTierDragUi(state) {
    if (state.hoverRow) {
      state.hoverRow.classList.remove('drag-over');
      state.hoverRow = null;
    }
    if (!state.board) return;
    var rows = state.board.querySelectorAll('.tier-row.drag-over');
    for (var i = 0; i < rows.length; i++) rows[i].classList.remove('drag-over');
    var cards = state.board.querySelectorAll('.tier-card.dragging');
    for (var j = 0; j < cards.length; j++) cards[j].classList.remove('dragging');
  }

  function bindRarityBoard(state) {
    var board = state.board;
    if (!board) return;
    board.addEventListener('dragstart', function (ev) {
      var card = ev.target && ev.target.closest ? ev.target.closest('.tier-card') : null;
      if (!card || card.classList.contains('pending')) { ev.preventDefault(); return; }
      var id = card.getAttribute('data-id');
      if (!id || !st.byId[id]) { ev.preventDefault(); return; }
      state.dragId = id;
      card.classList.add('dragging');
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = 'move';
        try {
          ev.dataTransfer.setData('application/x-mb-tier-card', id);
          ev.dataTransfer.setData('text/plain', id);
        } catch (err) { /* ignore */ }
      }
    });
    board.addEventListener('dragend', function () {
      clearTierDragUi(state);
      state.dragId = '';
    });
    board.addEventListener('dragover', function (ev) {
      var row = ev.target && ev.target.closest ? ev.target.closest('.tier-row') : null;
      if (!row) return;
      if (!state.dragId && !tierDragHasCard(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
      if (state.hoverRow && state.hoverRow !== row) state.hoverRow.classList.remove('drag-over');
      state.hoverRow = row;
      row.classList.add('drag-over');
      var host = board.closest ? board.closest('.modal-body') : null;
      if (host) {
        var rect = host.getBoundingClientRect();
        if (ev.clientY < rect.top + 52) host.scrollTop -= 22;
        else if (ev.clientY > rect.bottom - 52) host.scrollTop += 22;
      }
    });
    board.addEventListener('dragleave', function (ev) {
      var row = ev.target && ev.target.closest ? ev.target.closest('.tier-row') : null;
      if (!row) return;
      var to = ev.relatedTarget;
      if (to && row.contains && row.contains(to)) return;
      row.classList.remove('drag-over');
      if (state.hoverRow === row) state.hoverRow = null;
    });
    board.addEventListener('drop', function (ev) {
      var row = ev.target && ev.target.closest ? ev.target.closest('.tier-row') : null;
      if (!row) return;
      var id = state.dragId;
      if (!id && ev.dataTransfer) {
        try {
          id = ev.dataTransfer.getData('application/x-mb-tier-card') || ev.dataTransfer.getData('text/plain');
        } catch (err) { /* ignore */ }
      }
      if (!id || !st.byId[id]) return;
      var tier = row.getAttribute('data-tier');
      if (!tier) return;
      ev.preventDefault();
      ev.stopPropagation();
      clearTierDragUi(state);
      state.dragId = '';
      if (state.pending[id]) return;
      if (characterRarity(st.byId[id]).badge === tier) return;
      moveTierCard(state, id, tier);
    });
    board.addEventListener('error', function (ev) {
      var img = ev.target;
      if (img && img.tagName === 'IMG' && img.closest && img.closest('.tier-card')) img.style.display = 'none';
    }, true);
  }

  function moveTierCard(state, id, tier) {
    var c = st.byId[id];
    var card = cardById(id);
    if (!c || !card) {
      cfg.toast('人物卡不存在，无法修改稀有度');
      return;
    }
    state.pending[id] = tier;
    var pendingCards = state.board ? state.board.querySelectorAll('.tier-card') : [];
    for (var i = 0; i < pendingCards.length; i++) {
      if (pendingCards[i].getAttribute('data-id') !== id) continue;
      pendingCards[i].classList.add('pending');
      pendingCards[i].setAttribute('draggable', 'false');
    }
    cfg.api('/api/characters/' + encodeURIComponent(id) + '/rarity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rarity: tier })
    }).then(function (res) {
      delete state.pending[id];
      var nextRarity = (res && res.rarity) || tier;
      setCardRarity(cardById(id) || card, nextRarity);
      applyNodeRarities();
      if (st.selected === id && st.active) {
        st.detailSig = '';
        renderDetail();
      }
      if (!state.closed) renderRarityBoard(state);
      var who = '「' + (c.cnName || c.name || c.id) + '」';
      cfg.toast(res && res.unchanged
        ? who + '的稀有度已是 ' + nextRarity
        : '已将' + who + '的稀有度设为 ' + nextRarity);
    }).catch(function (e) {
      delete state.pending[id];
      if (!state.closed) renderRarityBoard(state);
      cfg.toast('稀有度保存失败：' + (e && e.message ? e.message : String(e)));
    });
  }

  function openRarityBoard() {
    if (!st.cards || !Object.keys(st.cards).length) {
      cfg.toast('人物卡正在加载，请稍后再试');
      var waiting = st.cardsLoading || loadCards(true);
      if (waiting && waiting.then) {
        waiting.then(function () {
          if (st.cards && Object.keys(st.cards).length) openRarityBoard();
        });
      }
      return;
    }
    var state = { board: null, dragId: '', hoverRow: null, pending: {}, closed: false };
    cfg.openModal({
      title: '稀有度评级',
      modalClass: 'tier-modal',
      buildBody: function (body) {
        body.innerHTML = '<div class="tier-board" id="tierBoard"></div>';
        state.board = body.querySelector('#tierBoard');
        bindRarityBoard(state);
        renderRarityBoard(state);
      },
      buttons: [
        { label: '完成', kind: 'primary', id: 'tierBoardDone', onClick: function (h) { h.close(); } }
      ],
      onClose: function () {
        state.closed = true;
        state.dragId = '';
        clearTierDragUi(state);
        if (st.active && st.selected) { st.detailSig = ''; renderDetail(); }
      }
    });
  }

  function openCardsExport() {
    cfg.openModal({
      title: '导出人物卡',
      buildBody: function (body) {
        body.innerHTML = '<div class="card-io">' +
          '<div class="card-io-row"><b>Markdown 模板</b><span>与人物卡模板一致的分节文本，适合存档或逐个编辑后导入。</span></div>' +
          '<div class="card-io-row"><b>CSV 表格</b><span>所有字段展开为列，可用 Excel 批量修改多个人物卡后再导入。</span></div>' +
          '<div class="card-io-note">共 ' + esc(String(Object.keys(st.cards).length)) + ' 张人物卡；导出文件会下载到浏览器默认下载目录。</div>' +
          '</div>';
      },
      buttons: [
        { label: '取消', kind: 'ghost', onClick: function (h) { h.close(); } },
        { label: '导出 Markdown', kind: 'primary', id: 'cardsExportMd', onClick: function (h) { exportCards('md', h); } },
        { label: '导出 CSV 表格', kind: 'primary', id: 'cardsExportCsv', onClick: function (h) { exportCards('csv', h); } }
      ]
    });
  }

  function readFileText(file) {
    if (file && typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('读取文件失败')); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function showImportResult(res) {
    var errors = (res && res.errors) || [];
    var warnings = (res && res.warnings) || [];
    cfg.openModal({
      title: '导入结果',
      buildBody: function (body) {
        var ok = '已导入 <b>' + esc(String(res.updated || 0)) + '</b> 张人物卡';
        if (res && res.charactersAdded) ok += '，新建 <b>' + esc(String(res.charactersAdded)) + '</b> 个人物节点';
        if (res && res.namesUpdated) ok += '，同步 <b>' + esc(String(res.namesUpdated)) + '</b> 位人物中文名';
        if (res && res.relationsUpdated) ok += '，更新 <b>' + esc(String(res.relationsUpdated)) + '</b> 位人物的关系网';
        ok += errors.length ? '，未导入 ' + esc(String(errors.length)) + ' 条。' : '。';
        var h = '<div class="card-io"><div class="card-io-ok">' + ok + '</div>';
        if (errors.length) {
          h += '<div class="card-io-errors">' + errors.map(function (e) { return '<div>' + esc(e) + '</div>'; }).join('') + '</div>';
        }
        if (warnings.length) {
            h += '<div class="card-io-warnings"><div class="ciw-head">有 ' + esc(String(warnings.length)) +
              ' 条提示，部分内容未生效：</div>' +
            warnings.map(function (e) { return '<div>' + esc(e) + '</div>'; }).join('') + '</div>';
        }
        h += '</div>';
        body.innerHTML = h;
      },
      buttons: [{ label: '知道了', kind: 'primary', onClick: function (h) { h.close(); } }]
    });
  }

  function openCardsImport() {
    var chosenFile = null;
    var fileInput = null;
    var dropZone = null;
    var fileLabel = null;

    function setChosen(file) {
      chosenFile = file || null;
      if (!fileLabel) return;
      if (!chosenFile) {
        fileLabel.textContent = '尚未选择文件';
        if (dropZone) dropZone.classList.remove('has-file');
        return;
      }
      var fmt = /\.csv$/i.test(chosenFile.name) ? 'CSV 表格' : 'Markdown 模板';
      var kb = Math.max(1, Math.round(chosenFile.size / 1024));
      fileLabel.textContent = chosenFile.name + ' · ' + fmt + ' · ' + kb + ' KB';
      if (dropZone) dropZone.classList.add('has-file');
    }

    function doImport(handle) {
      if (!chosenFile) { cfg.setModalError('请先选择要导入的文件'); return; }
      var format = /\.csv$/i.test(chosenFile.name) ? 'csv' : 'md';
      handle.setBusy(true);
      cfg.setModalError('');
      readFileText(chosenFile).then(function (text) {
        return cfg.api('/api/cards/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: format, content: text })
        });
      }).then(function (res) {
        handle.setBusy(false);
        handle.close();
        loadCards(true);
        if (res && (res.relationsUpdated || res.charactersAdded || res.namesUpdated)) {
          refreshGraphData().catch(function (e) {
            cfg.toast('人物关系网刷新失败：' + (e && e.message ? e.message : e));
          });
        }
        if (res && ((res.errors && res.errors.length) || (res.warnings && res.warnings.length))) {
          showImportResult(res);
        } else {
          cfg.toast('已导入 ' + ((res && res.updated) || 0) + ' 张人物卡' +
            (res && res.charactersAdded ? '，新建 ' + res.charactersAdded + ' 个人物节点' : '') +
            (res && res.namesUpdated ? '，同步 ' + res.namesUpdated + ' 位人物中文名' : '') +
            (res && res.relationsUpdated ? '，已更新人物关系网' : ''));
        }
      }).catch(function (e) {
        handle.setBusy(false);
        cfg.setModalError('导入失败：' + (e && e.message ? e.message : e));
      });
    }

    cfg.openModal({
      title: '导入人物卡',
      buildBody: function (body) {
        body.innerHTML = '<div class="card-io">' +
          '<div class="card-io-note">支持导出的 <b>Markdown 模板（.md / .txt）</b> 与 <b>CSV 表格（.csv）</b>。按「角色编号」匹配人物卡，文件中出现的人物会被覆盖，未出现的人物保持不变。</div>' +
          '<div class="card-io-upload" id="cardsImportDrop" tabindex="0">' +
            '<b>点击选择文件，或将文件拖到此处</b>' +
            '<span id="cardsImportFileName">尚未选择文件</span>' +
            '<input id="cardsImportFile" type="file" accept=".md,.markdown,.txt,.csv,text/plain,text/csv" hidden>' +
          '</div>' +
          '<div class="card-io-note">CSV 建议先「导出 CSV 表格」，改完整表导入；只修改部分列时，未包含的列保持原值，空单元格会清空该字段。</div>' +
          '<div class="card-io-note">人物卡中的「关系网」按 <b>英文名（关系名）、英文名（关系名）</b> 的格式解析：导入时会整组覆盖该人物原有关系，无效人名或格式会跳过并在结果中提示。</div>' +
          '<div class="card-io-note">人物卡「姓名/称号」中的中文名会在导入时同步到关系网与人物节点；如果该名字已被其他人物使用，会在结果中提示并保留原名。</div>' +
          '<div class="card-io-note">遇到新的角色编号会自动创建人物节点（缺少图片时头像区域留空），之后把 PNG / JPG / WebP 图片拖到节点上即可设为头像。</div>' +
          '</div>';
        fileInput = body.querySelector('#cardsImportFile');
        dropZone = body.querySelector('#cardsImportDrop');
        fileLabel = body.querySelector('#cardsImportFileName');
        dropZone.addEventListener('click', function () { if (fileInput) fileInput.click(); });
        dropZone.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (fileInput) fileInput.click(); }
        });
        fileInput.addEventListener('change', function () {
          setChosen(fileInput.files && fileInput.files[0] ? fileInput.files[0] : null);
          cfg.setModalError('');
        });
        ['dragenter', 'dragover'].forEach(function (evt) {
          dropZone.addEventListener(evt, function (e) {
            e.preventDefault(); e.stopPropagation();
            dropZone.classList.add('dragging');
          });
        });
        ['dragleave', 'dragend'].forEach(function (evt) {
          dropZone.addEventListener(evt, function (e) {
            e.preventDefault(); e.stopPropagation();
            dropZone.classList.remove('dragging');
          });
        });
        dropZone.addEventListener('drop', function (e) {
          e.preventDefault(); e.stopPropagation();
          dropZone.classList.remove('dragging');
          var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) { setChosen(f); cfg.setModalError(''); }
        });
      },
      buttons: [
        { label: '取消', kind: 'ghost', onClick: function (h) { h.close(); } },
        { label: '开始导入', kind: 'primary', id: 'cardsImportGo', onClick: function (h) { doImport(h); } }
      ]
    });
  }

  // ------------------------------------------------------------ scene ----

  function buildScene() {
    var stage = $('graphStage');
    var bg = $('graphBg');
    var edges = $('graphEdges');
    var nodesBox = $('graphNodes');
    var labelsBox = $('graphLabels');
    var relBox = $('graphRelLabels');
    var W = st.layout.width, H = st.layout.height;

    stage.style.width = W + 'px';
    stage.style.height = H + 'px';
    bg.setAttribute('width', W); bg.setAttribute('height', H);
    bg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    edges.setAttribute('width', W); edges.setAttribute('height', H);
    edges.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

    // ---- 背景：六边形蜂窝领地 ----
    st.hexGroups = {};
    st.factionBoundaries = {};
    st.factionHalos = {};
    st.squadBoundaries = {};
    var geom = buildHoneycombGeometry();
    var bgHtml = '';
    st.factions.forEach(function (f) {
      var d = (geom.factionEdges[f.id] || []).join('');
      if (d) bgHtml += '<path class="g-faction-halo" data-fid="' + esc(f.id) + '" d="' + d + '"></path>';
    });
    st.factions.forEach(function (f) {
      bgHtml += '<g class="g-faction-cells" data-fid="' + esc(f.id) + '">';
      st.chars.forEach(function (c) {
        if (c.factionId !== f.id) return;
        bgHtml += '<path class="g-hex-cell" data-id="' + esc(c.id) + '" data-fid="' + esc(f.id) +
          '" data-sid="' + esc(c.squadId) + '" d="' + hexPath(c.x, c.y, geom.hexR) +
          '" fill="' + esc(f.color) + '"></path>';
      });
      bgHtml += '</g>';
    });
    st.squads.forEach(function (s) {
      var d = (geom.squadEdges[s.id] || []).join('');
      if (d) bgHtml += '<path class="g-squad-boundary" data-sid="' + esc(s.id) + '" d="' + d + '"></path>';
    });
    st.factions.forEach(function (f) {
      var d = (geom.factionEdges[f.id] || []).join('');
      if (d) bgHtml += '<path class="g-faction-boundary" data-fid="' + esc(f.id) + '" d="' + d + '"></path>';
    });
    bg.innerHTML = bgHtml;
    Array.prototype.forEach.call(bg.querySelectorAll('.g-faction-cells'), function (g) {
      st.hexGroups[g.getAttribute('data-fid')] = g;
    });
    Array.prototype.forEach.call(bg.querySelectorAll('.g-squad-boundary'), function (p) {
      st.squadBoundaries[p.getAttribute('data-sid')] = p;
    });
    Array.prototype.forEach.call(bg.querySelectorAll('.g-faction-boundary'), function (p) {
      st.factionBoundaries[p.getAttribute('data-fid')] = p;
    });
    Array.prototype.forEach.call(bg.querySelectorAll('.g-faction-halo'), function (p) {
      st.factionHalos[p.getAttribute('data-fid')] = p;
    });

    // ---- 关系线层 ----
    // 只有当前选中人物的关系线才绘制（在 applySelectionUI 中生成），未选中或其他人物的关系线全部隐藏。
    edges.innerHTML = '<g id="graphEdgeActive"></g>';
    st.edgeActiveG = edges.querySelector('#graphEdgeActive');

    // ---- 人物节点 ----
    nodesBox.innerHTML = '';
    st.nodeEls = {};
    var nodeFrag = document.createDocumentFragment();
    st.chars.forEach(function (c) {
      var f = st.factionById[c.factionId];
      var node = document.createElement('div');
      node.className = 'g-node';
      node.setAttribute('data-id', c.id);
      node.style.left = c.x + 'px';
      node.style.top = c.y + 'px';
      if (f) node.style.setProperty('--fc', f.color);

      var card = document.createElement('div');
      card.className = 'g-node-card';
      var bar = document.createElement('div');
      bar.className = 'g-node-codebar';
      bar.innerHTML = '<span>' + esc(c.id || '') + '</span>';
      var photo = document.createElement('div');
      photo.className = 'g-node-photo';
      if (c.avatar) {
        var img = document.createElement('img');
        img.alt = c.cnName || c.name || '';
        img.src = avatarUrl(c);
        // 节点头像只用于展示，禁止从关系图内部拖出或拖到其他节点。
        img.draggable = false;
        img.addEventListener('dragstart', function (ev) { ev.preventDefault(); });
        img.addEventListener('error', function () {
          photo.classList.add('noimg');
          if (img.parentNode === photo) photo.removeChild(img);
          var ini = document.createElement('span');
          ini.className = 'g-node-initial';
          ini.textContent = initialOf(c);
          photo.appendChild(ini);
        });
        photo.appendChild(img);
      } else {
        photo.classList.add('noimg');
      }
      var name = document.createElement('div');
      name.className = 'g-node-name';
      name.textContent = c.cnName || c.name || c.id;
      card.appendChild(bar); card.appendChild(photo); card.appendChild(name);
      node.appendChild(card);
      node.addEventListener('click', function (ev) {
        ev.stopPropagation();
        selectCharacter(c.id, { zoom: true });
      });
      node.addEventListener('dblclick', function (ev) {
        ev.stopPropagation();
        var b = st.bindings[c.id];
        if (b) openModelViewer(c);
      });
      st.nodeEls[c.id] = node;
      nodeFrag.appendChild(node);
    });
    nodesBox.appendChild(nodeFrag);
    applyNodeRarities();

    // ---- 势力 / 小队标签 ----
    labelsBox.innerHTML = '';
    st.factionLabels = {};
    st.squadLabels = {};
    st.factions.forEach(function (f) {
      var parts = String(f.name).split(' / ');
      var main = parts[0], sub = parts.slice(1).join(' / ');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-faction-label';
      btn.setAttribute('data-fid', f.id);
      btn.style.left = (f.cx - f.w / 2) + 'px';
      btn.style.top = (f.cy - f.h / 2 - 6) + 'px';
      btn.style.setProperty('--fc', f.color);
      var info = sub
        ? esc(sub) + '<em>' + f.characterCount + '人</em>'
        : '<em style="margin-left:0">' + f.characterCount + ' 人 · ' + f.squadCount + ' 队</em>';
      btn.innerHTML = '<span class="g-fl-text"><b>' + esc(main) + '</b><i>' + info + '</i></span>';
      btn.title = f.name + ' · ' + f.squadCount + ' 支小队 / ' + f.characterCount + ' 人';
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        focusFaction(f.id);
      });
      labelsBox.appendChild(btn);
      st.factionLabels[f.id] = btn;
    });
    st.squads.forEach(function (s) {
      var f = st.factionById[s.factionId];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-squad-label';
      btn.setAttribute('data-sid', s.id);
      btn.style.left = (s.cx - s.w / 2 + 4) + 'px';
      btn.style.top = (s.cy - s.h / 2 + 8) + 'px';
      btn.style.setProperty('--fc', f ? f.color : '#8ab4ff');
      btn.innerHTML = '<span class="g-sq-dot"></span><span class="short">' + esc(s.shortName || s.name) +
        '</span><span class="full">' + esc(s.name) + '</span><span class="g-sq-count">' + s.characterCount + '</span>';
      btn.title = s.name + '（' + s.characterCount + ' 人）';
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        focusSquad(s.id);
      });
      labelsBox.appendChild(btn);
      st.squadLabels[s.id] = btn;
    });
    placeSquadLabels();

    buildMinimap();
    st.built = true;
    updateNodeBindingsAll();
    updateHud();
    updateZoomButtons();
  }

  // 小队标签不遮挡人物卡片：在小队包围盒四周找遮挡最少的位置（优先上/下方空隙）。
  function placeSquadLabels() {
    var scaleAssume = 0.9;
    var nodeRects = st.chars.map(function (c) {
      return { x1: c.x - 52, x2: c.x + 52, y1: c.y - 66, y2: c.y + 66 };
    });
    var placed = [];
    var list = st.squads.slice().sort(function (a, b) { return a.cy - b.cy || a.cx - b.cx; });
    function overlapArea(a, b) {
      var w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      var h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      return w > 0 && h > 0 ? w * h : 0;
    }
    function estWidthPx(text) {
      var w = 27;
      for (var i = 0; i < text.length; i++) w += text.charCodeAt(i) > 255 ? 11.2 : 6.2;
      return w;
    }
    list.forEach(function (s) {
      var btn = st.squadLabels[s.id];
      if (!btn) return;
      var lw = estWidthPx(s.name + ' ' + s.characterCount) / scaleAssume;
      var lh = 21 / scaleAssume;
      var x1 = s.cx - s.w / 2, x2 = s.cx + s.w / 2;
      var y1 = s.cy - s.h / 2, y2 = s.cy + s.h / 2;
      var xs = [x1, x1 + (s.w - lw) / 2, x2 - lw, x1 - lw * 0.35, x2 - lw * 0.65];
      var ys = [
        y1 - lh - 2, y1 - lh * 0.55, y2 + 2, y2 - lh * 0.45,
        y1 + 6, y1 + (s.h - lh) / 2, y2 - lh - 6
      ];
      var cands = [];
      for (var i = 0; i < ys.length; i++) {
        for (var j = 0; j < xs.length; j++) {
          if (i < 4) cands.push({ x: xs[j], y: ys[i] });
        }
      }
      // 左右外侧竖排候选
      for (var k = 0; k < 3; k++) {
        cands.push({ x: x1 - lw - 2, y: y1 + (s.h - lh) * (k / 2) });
        cands.push({ x: x2 + 2, y: y1 + (s.h - lh) * (k / 2) });
      }
      var best = null;
      for (var ci = 0; ci < cands.length; ci++) {
        var cd = cands[ci];
        var r = { x1: cd.x, x2: cd.x + lw, y1: cd.y, y2: cd.y + lh };
        var nodeOverlap = 0;
        for (var ni = 0; ni < nodeRects.length; ni++) nodeOverlap += overlapArea(r, nodeRects[ni]);
        var labelOverlap = 0;
        for (var pi = 0; pi < placed.length; pi++) labelOverlap += overlapArea(r, placed[pi]);
        // 尽量避免压住卡片和别的标签；同等条件下优先靠近自己小队的上/下方。
        var distPenalty = Math.abs((r.x1 + r.x2) / 2 - s.cx) * 0.4 + Math.abs((r.y1 + r.y2) / 2 - s.cy) * 0.25;
        var score = nodeOverlap * 12 + labelOverlap * 12 + distPenalty + (ci * 0.6);
        if (!best || score < best.score) best = { score: score, rect: r };
      }
      var br = best.rect;
      placed.push(br);
      btn.style.left = br.x1 + 'px';
      btn.style.top = br.y2 + 'px';
    });
  }

  function updateHud() {
    var hud = $('graphHud');
    if (!hud) return;
    var bound = 0;
    st.chars.forEach(function (c) { if (st.bindings[c.id]) bound++; });
    hud.innerHTML = '<div class="gh-sub"><b>人物图鉴</b> · ' + st.chars.length + ' 位人物 · ' + st.factions.length + ' 个势力 · ' +
      st.squads.length + ' 支小队 · 已绑定模型 ' + bound + '</div>';
  }

  function nodeParticleSeed(id) {
    var h = 2166136261;
    var text = String(id || '');
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) || 1;
  }

  // 已绑定模型的节点在四周生成少量光点粒子，颜色继承节点的稀有度变量。
  function buildNodeParticles(id) {
    var box = document.createElement('div');
    box.className = 'g-node-particles';
    box.setAttribute('aria-hidden', 'true');
    var seed = nodeParticleSeed(id);
    function rand() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    var anchors = [
      [18, -4], [50, -5], [83, -4],
      [108, 24], [109, 63], [108, 100],
      [84, 136], [51, 137], [19, 136],
      [-4, 100], [-5, 63], [-4, 24]
    ];
    for (var i = 0; i < anchors.length; i++) {
      var x = anchors[i][0] + (rand() - 0.5) * 5;
      var y = anchors[i][1] + (rand() - 0.5) * 5;
      var angle = Math.atan2(y - 66, x - 52) + (rand() - 0.5) * 0.7;
      var dist = 9 + rand() * 14;
      var dx = Math.cos(angle) * dist;
      var dy = Math.sin(angle) * dist - 2 - rand() * 4;
      var size = 3.0 + rand() * 2.6;
      var dur = 2.2 + rand() * 1.9;
      var delay = -rand() * dur;
      var sc = 0.55 + rand() * 0.45;
      var p = document.createElement('i');
      p.className = 'g-node-particle';
      p.style.left = x.toFixed(1) + 'px';
      p.style.top = y.toFixed(1) + 'px';
      p.style.setProperty('--dx', dx.toFixed(1) + 'px');
      p.style.setProperty('--dy', dy.toFixed(1) + 'px');
      p.style.setProperty('--s', size.toFixed(1) + 'px');
      p.style.setProperty('--dur', dur.toFixed(2) + 's');
      p.style.setProperty('--delay', delay.toFixed(2) + 's');
      p.style.setProperty('--sc', sc.toFixed(2));
      box.appendChild(p);
    }
    return box;
  }

  function syncNodeParticles(node, id, bound) {
    var existing = node.querySelector('.g-node-particles');
    if (!bound) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      return;
    }
    if (existing) return;
    node.insertBefore(buildNodeParticles(id), node.firstChild);
  }

  function updateNodeBinding(id) {
    var node = st.nodeEls[id];
    var c = st.byId[id];
    if (!node || !c) return;
    var b = st.bindings[id];
    node.classList.toggle('has-model', !!b);
    syncNodeParticles(node, id, !!b);
    var f = st.factionById[c.factionId];
    var sq = st.squadById[c.squadId];
    var title = (c.cnName || c.name) + (c.name && c.name !== c.cnName ? '（' + c.name + '）' : '') +
      (c.title ? ' · ' + c.title : '') + '\n' +
      (f ? f.name : '') + (sq ? ' / ' + sq.name : '') + '\n' +
      (b ? '已绑定模型：' + (b.modelName || b.modelId) : '未绑定模型');
    node.title = title;
  }

  function updateNodeBindingsAll() {
    Object.keys(st.nodeEls).forEach(updateNodeBinding);
  }

  function showEmpty(html) {
    var el = $('graphEmpty');
    if (!el) return;
    el.innerHTML = html || '';
    el.hidden = false;
  }

  function hideEmpty() {
    var el = $('graphEmpty');
    if (el) el.hidden = true;
  }

  // ------------------------------------------------------ view transform --

  function viewportSize() {
    var vp = $('graphViewport');
    return { w: vp ? vp.clientWidth : 0, h: vp ? vp.clientHeight : 0 };
  }

  function clampScale(s) {
    return Math.min(st.maxScale, Math.max(st.minScale || 0.08, s));
  }

  function applyView() {
    var stage = $('graphStage');
    if (!stage) return;
    var v = st.view;
    stage.style.transform = 'translate(' + v.x.toFixed(2) + 'px,' + v.y.toFixed(2) + 'px) scale(' + v.scale.toFixed(4) + ')';
    stage.style.setProperty('--inv', (1 / v.scale).toFixed(4));
    var lod = v.scale < 0.34 ? 'far' : (v.scale < 0.58 ? 'mid' : 'near');
    if (stage.dataset.lod !== lod) stage.dataset.lod = lod;
    var scaleEl = $('gzScale');
    if (scaleEl) scaleEl.textContent = Math.round(v.scale * 100) + '%';
    updateMinimapView();
  }

  function cancelAnim() {
    if (st.animId) { cancelAnimationFrame(st.animId); st.animId = 0; }
  }

  function animateTo(target) {
    cancelAnim();
    var from = { x: st.view.x, y: st.view.y, scale: st.view.scale };
    var t0 = performance.now();
    var dur = 300;
    function step(now) {
      var k = Math.min(1, (now - t0) / dur);
      var e = 1 - Math.pow(1 - k, 3);
      st.view.x = from.x + (target.x - from.x) * e;
      st.view.y = from.y + (target.y - from.y) * e;
      st.view.scale = from.scale + (target.scale - from.scale) * e;
      applyView();
      if (k < 1) st.animId = requestAnimationFrame(step);
      else { st.animId = 0; saveStateSoon(); }
    }
    st.animId = requestAnimationFrame(step);
  }

  function fitMetrics(vp) {
    var w = st.layout.width, h = st.layout.height;
    var padX = 36, topPad = 56, bottomPad = 30;
    var availW = vp.w - padX * 2;
    var availH = vp.h - topPad - bottomPad;
    var s = Math.min(availW / w, availH / h);
    s = Math.max(0.07, Math.min(s, 1.2));
    return {
      fitScale: s,
      minScale: Math.max(0.05, s * 0.72),
      target: { scale: s, x: (vp.w - w * s) / 2, y: topPad + (availH - h * s) / 2 }
    };
  }

  function fitAll(animate) {
    var vp = viewportSize();
    if (vp.w < 40 || vp.h < 40) return;
    var fit = fitMetrics(vp);
    st.fitScale = fit.fitScale;
    st.minScale = fit.minScale;
    if (animate) animateTo(fit.target);
    else { st.view = fit.target; applyView(); updateZoomButtons(); saveStateSoon(); }
  }

  function focusRect(rect, opts) {
    opts = opts || {};
    var vp = viewportSize();
    if (vp.w < 40) return;
    var panel = (!($('graphDetail') && $('graphDetail').hidden) && vp.w > 700) ? 448 : 0;
    var availW = Math.max(260, vp.w - panel - 10);
    var availH = vp.h;
    var pad = opts.pad == null ? 46 : opts.pad;
    var s = Math.min(availW / (rect.w + pad * 2), availH / (rect.h + pad * 2));
    if (opts.minScale != null) s = Math.max(s, opts.minScale);
    if (opts.maxScale != null) s = Math.min(s, opts.maxScale);
    s = clampScale(s);
    var cx = availW / 2;
    var cy = availH / 2;
    animateTo({ scale: s, x: cx - rect.cx * s, y: cy - rect.cy * s });
  }

  function boundsOf(ids, marginX, marginY) {
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    ids.forEach(function (id) {
      var c = st.byId[id];
      if (!c) return;
      var hw = (st.layout.nodeW || 104) / 2 + marginX;
      var hh = (st.layout.nodeH || 132) / 2 + marginY;
      minX = Math.min(minX, c.x - hw); maxX = Math.max(maxX, c.x + hw);
      minY = Math.min(minY, c.y - hh); maxY = Math.max(maxY, c.y + hh);
    });
    if (!isFinite(minX)) return null;
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY };
  }

  function focusNeighborhood(id) {
    var c = st.byId[id];
    if (!c) return;
    var ids = [id];
    (st.incident[id] || []).forEach(function (it) { ids.push(it.otherId); });
    var rect = boundsOf(ids, 34, 34);
    if (!rect) return;
    focusRect(rect, { pad: 34, minScale: 0.34, maxScale: 1.08 });
  }

  function focusSquad(sid) {
    var s = st.squadById[sid];
    if (!s) return;
    focusRect({ cx: s.cx, cy: s.cy - 8, w: s.w + 16, h: s.h + 36 }, { pad: 36, minScale: 0.52, maxScale: 1.06 });
  }

  function focusFaction(fid) {
    var f = st.factionById[fid];
    if (!f) return;
    focusRect({ cx: f.cx, cy: f.cy - 18, w: f.w + 24, h: f.h + 70 }, { pad: 30, minScale: 0.4, maxScale: 0.86 });
  }

  function zoomAt(mx, my, factor) {
    cancelAnim();
    var old = st.view.scale;
    var ns = clampScale(old * factor);
    var k = ns / old;
    st.view.x = mx - (mx - st.view.x) * k;
    st.view.y = my - (my - st.view.y) * k;
    st.view.scale = ns;
    applyView();
    updateZoomButtons();
    saveStateSoon();
  }

  function updateZoomButtons() {
    var focusBtn = $('gzFocus');
    if (focusBtn) focusBtn.disabled = !st.selected;
    var scaleEl = $('gzScale');
    if (scaleEl) scaleEl.textContent = Math.round(st.view.scale * 100) + '%';
  }

  // ---------------------------------------------------------- minimap ----

  // 右下角小地图：每个势力按格子画成色块，白色矩形标出当前视口范围。
  function buildMinimap() {
    var svg = $('graphMinimapSvg');
    if (!svg || !st.layout) return;
    var W = st.layout.width, H = st.layout.height;
    var r = st.layout.hexR || 92;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    var html = '<g class="gm-factions">';
    st.factions.forEach(function (f) {
      html += '<g fill="' + esc(f.color || '#8ab4ff') + '">';
      st.chars.forEach(function (c) {
        if (c.factionId !== f.id) return;
        html += '<path class="gm-hex" d="' + hexPath(c.x, c.y, r * 0.97) + '"></path>';
      });
      html += '</g>';
    });
    html += '</g>' +
      '<circle id="graphMinimapSel" class="gm-sel" cx="0" cy="0" r="0" visibility="hidden"></circle>' +
      '<rect id="graphMinimapView" class="gm-view" x="0" y="0" width="0" height="0" visibility="hidden"></rect>';
    svg.innerHTML = html;
    updateMinimapSelection();
    updateMinimapView();
  }

  function updateMinimapView() {
    var rect = $('graphMinimapView');
    if (!rect || !st.layout) return;
    var vp = viewportSize();
    var v = st.view;
    if (!(vp.w > 0 && vp.h > 0 && v.scale > 0)) return;
    var W = st.layout.width, H = st.layout.height;
    var x1 = Math.max(0, Math.min(W, -v.x / v.scale));
    var y1 = Math.max(0, Math.min(H, -v.y / v.scale));
    var x2 = Math.max(0, Math.min(W, (vp.w - v.x) / v.scale));
    var y2 = Math.max(0, Math.min(H, (vp.h - v.y) / v.scale));
    var w = x2 - x1, h = y2 - y1;
    if (w <= 0 || h <= 0) {
      rect.setAttribute('visibility', 'hidden');
      return;
    }
    rect.setAttribute('visibility', 'visible');
    rect.setAttribute('x', x1.toFixed(1));
    rect.setAttribute('y', y1.toFixed(1));
    rect.setAttribute('width', w.toFixed(1));
    rect.setAttribute('height', h.toFixed(1));
  }

  function updateMinimapSelection() {
    var dot = $('graphMinimapSel');
    if (!dot) return;
    var c = st.selected && st.byId[st.selected];
    if (!c || !st.layout) {
      dot.setAttribute('visibility', 'hidden');
      return;
    }
    dot.setAttribute('cx', c.x.toFixed(1));
    dot.setAttribute('cy', c.y.toFixed(1));
    dot.setAttribute('r', String(Math.round((st.layout.hexR || 92) * 1.3)));
    dot.setAttribute('visibility', 'visible');
  }

  // 首次拿到视口尺寸时恢复上次页面状态。画布尺寸变了（重新生成过布局）只恢复选中人物与搜索词，位置回到适应全图。
  function applySavedState(vp) {
    var saved = st.savedUi || null;
    if (saved) {
      if (saved.selected && st.byId[saved.selected]) st.selected = saved.selected;
      if (typeof saved.query === 'string') st.query = saved.query;
    }
    var fit = fitMetrics(vp);
    st.fitScale = fit.fitScale;
    st.minScale = fit.minScale;
    var view = saved && saved.view;
    var sameLayout = saved && Number(saved.layoutWidth) === st.layout.width && Number(saved.layoutHeight) === st.layout.height;
    if (view && sameLayout && isFinite(view.x) && isFinite(view.y) && isFinite(view.scale) && view.scale > 0) {
      st.view = { x: Number(view.x), y: Number(view.y), scale: clampScale(Number(view.scale)) };
      applyView();
    } else {
      fitAll(false);
    }
    var searchEl = $('search');
    if (searchEl) searchEl.value = st.query;
    applySelectionUI();
    if (st.selected) renderDetail();
    refreshSearchUI(true);
    hideSearchResults();
    updateZoomButtons();
  }

  function pumpView() {
    if (st.viewPump) cancelAnimationFrame(st.viewPump);
    var tries = 0;
    function tick() {
      var vp = viewportSize();
      if (vp.w < 40 || vp.h < 40) {
        if (st.active && tries++ < 40) st.viewPump = requestAnimationFrame(tick);
        return;
      }
      st.viewPump = 0;
      if (!st.viewReady) {
        st.viewReady = true;
        applySavedState(vp);
        return;
      } else {
        applyView();
      }
      if (st.selected) { applySelectionUI(); renderDetail(); }
    }
    st.viewPump = requestAnimationFrame(tick);
  }

  // -------------------------------------------------------- selection ----

  function selectCharacter(id, opts) {
    if (!st.byId[id]) return;
    opts = opts || {};
    if (st.selected === id) {
      if (opts.zoom) focusNeighborhood(id);
      renderDetail();
      return;
    }
    if (st.modelViewer) closeModelViewer();
    st.selected = id;
    applySelectionUI();
    renderDetail();
    if (opts.zoom) focusNeighborhood(id);
    updateZoomButtons();
    saveStateSoon();
  }

  function selectNone() {
    if (st.selected == null) return;
    if (st.modelViewer) closeModelViewer();
    st.selected = null;
    applySelectionUI();
    renderDetail();
    updateZoomButtons();
    saveStateSoon();
  }

  function applySelectionUI() {
    var stage = $('graphStage');
    if (!stage) return;
    var sel = st.selected;
    updateMinimapSelection();
    var neighbors = {};
    if (sel && st.incident[sel]) st.incident[sel].forEach(function (it) { neighbors[it.otherId] = true; });

    Object.keys(st.nodeEls).forEach(function (id) {
      var el = st.nodeEls[id];
      el.classList.toggle('sel', id === sel);
      el.classList.toggle('nbr', !!neighbors[id]);
    });

    stage.classList.toggle('has-selection', !!sel);
    Object.keys(st.hexGroups).forEach(function (fid) {
      var on = !!sel && st.byId[sel] && st.byId[sel].factionId === fid;
      st.hexGroups[fid].classList.toggle('active', on);
      if (st.factionBoundaries[fid]) st.factionBoundaries[fid].classList.toggle('active', on);
      if (st.factionHalos[fid]) st.factionHalos[fid].classList.toggle('active', on);
      if (st.factionLabels[fid]) st.factionLabels[fid].classList.toggle('active', on);
    });
    Object.keys(st.squadBoundaries).forEach(function (sid) {
      var on = !!sel && st.byId[sel] && st.byId[sel].squadId === sid;
      st.squadBoundaries[sid].classList.toggle('active', on);
      if (st.squadLabels[sid]) st.squadLabels[sid].classList.toggle('active', on);
    });

    if (st.edgeActiveG) {
      while (st.edgeActiveG.firstChild) st.edgeActiveG.removeChild(st.edgeActiveG.firstChild);
    }
    var relBox = $('graphRelLabels');
    if (relBox) relBox.innerHTML = '';
    if (!sel || !st.byId[sel]) return;
    var c = st.byId[sel];
    var inc = st.incident[sel] || [];

    var placedRects = [];
    inc.forEach(function (it) {
      var o = st.byId[it.otherId];
      if (!o) return;
      if (st.edgeActiveG) {
        ['edge-glow', 'edge-main'].forEach(function (cls) {
          var ln = document.createElementNS(SVG_NS, 'line');
          ln.setAttribute('class', cls);
          ln.setAttribute('x1', c.x); ln.setAttribute('y1', c.y);
          ln.setAttribute('x2', o.x); ln.setAttribute('y2', o.y);
          st.edgeActiveG.appendChild(ln);
        });
      }
      var lab = document.createElement('div');
      lab.className = 'g-rel-label' + (it.reverse ? ' rev' : '');
      lab.textContent = (it.reverse ? '← ' : '') + it.label;
      lab.title = it.reverse
        ? '对方对当前人物的称呼：' + it.label + '（点击查看 ' + (o.cnName || o.name) + '）'
        : '当前人物对 ' + (o.cnName || o.name) + ' 的称呼：' + it.label;
      lab.addEventListener('click', function (ev) {
        ev.stopPropagation();
        selectCharacter(o.id, { zoom: true });
      });
      if (relBox) relBox.appendChild(lab);
      placeRelLabel(lab, c, o, placedRects);
    });
  }

  // 把关系名称放在连线附近不遮挡人物卡片的位置（优先线段中点，被第三张卡片挡住时换位置或上下偏移）。
  function placeRelLabel(lab, a, b, placed) {
    var scaleAssume = 0.95;
    var w = (lab.offsetWidth || 56) / scaleAssume;
    var h = (lab.offsetHeight || 22) / scaleAssume;
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy) || 1;
    var px = -dy / len, py = dx / len;
    var clear = (Math.abs(px) >= Math.abs(py) ? 40 + h / 2 : 28 + w / 2) + 6;
    var ts = [0.5, 0.35, 0.65, 0.25, 0.75, 0.18, 0.82];
    var offs = [0, clear, -clear];
    function collides(r) {
      for (var i = 0; i < st.chars.length; i++) {
        var c = st.chars[i];
        // 用卡片内圈（面板/头像主体）做碰撞检测，允许标签压住一点卡片边缘。
        if (r.x1 < c.x + 28 && r.x2 > c.x - 28 && r.y1 < c.y + 40 && r.y2 > c.y - 40) return true;
      }
      for (var j = 0; j < placed.length; j++) {
        var p = placed[j];
        if (r.x1 < p.x2 + 6 && r.x2 + 6 > p.x1 && r.y1 < p.y2 + 6 && r.y2 + 6 > p.y1) return true;
      }
      return false;
    }
    for (var ti = 0; ti < ts.length; ti++) {
      for (var oi = 0; oi < offs.length; oi++) {
        var t = ts[ti], off = offs[oi];
        var cx = a.x + dx * t + px * off;
        var cy = a.y + dy * t + py * off;
        var r = { x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2 };
        if (!collides(r)) {
          placed.push(r);
          lab.style.left = cx + 'px';
          lab.style.top = cy + 'px';
          return;
        }
      }
    }
    var fx = a.x + dx * 0.5, fy = a.y + dy * 0.5;
    placed.push({ x1: fx - w / 2, x2: fx + w / 2, y1: fy - h / 2, y2: fy + h / 2 });
    lab.style.left = fx + 'px';
    lab.style.top = fy + 'px';
  }

  // --------------------------------------------------------- detail -------

  function latestJobFor(charId) {
    for (var i = 0; i < st.jobs.length; i++) {
      if (st.jobs[i].bindCharacter === charId) return st.jobs[i];
    }
    return null;
  }

  // 已完成且已经绑定成功的导入任务不再占用详情面板，只在进行中或失败/取消时展示。
  function visibleJobFor(charId) {
    var j = latestJobFor(charId);
    if (!j) return null;
    if (isActiveJob(j) || j.status === 'failed') return j;
    if (j.status === 'cancelled' && !st.bindings[charId]) return j;
    return null;
  }

  function jobStatusText(j) {
    var p = j.progress;
    if (j.status === 'queued') return '排队等待导入';
    if (j.status === 'converting') {
      if (p && p.total > 0) return '转换 GLB · ' + (p.label || '') + ' ' + p.done + '/' + p.total + ' · ' + Math.round(p.done / p.total * 100) + '%';
      return '转换 GLB · ' + ((p && p.label) || '准备转换');
    }
    if (j.status === 'importing') return '写入模型库';
    if (j.status === 'duplicate') return '等待确认重复模型';
    if (j.status === 'thumbnail') return '生成缩略图';
    if (j.status === 'ready') return '导入完成';
    if (j.status === 'failed') return '导入失败';
    if (j.status === 'cancelled') return '已取消';
    return j.status || '';
  }

  function detailSignature(charId) {
    var b = st.bindings[charId];
    var j = visibleJobFor(charId);
    var bp = b ? [b.modelId, b.modelName, b.hasThumbnail, b.thumbVersion].join('|') : '-';
    var jp = j ? [j.id, j.status, j.error || '', j.progress ? (j.progress.done + '/' + j.progress.total + '/' + (j.progress.label || '')) : ''].join('|') : '-';
    return charId + '#' + bp + '#' + jp;
  }

  // ------------------------------------------------------- rename cn name --

  function highlightName(text, name) {
    text = String(text == null ? '' : text);
    name = String(name || '');
    if (!name) return esc(text);
    var out = '';
    var i = 0;
    var idx;
    while ((idx = text.indexOf(name, i)) >= 0) {
      out += esc(text.slice(i, idx)) + '<mark class="gd-match-mark">' + esc(name) + '</mark>';
      i = idx + name.length;
    }
    return out + esc(text.slice(i));
  }

  function cancelRenameEdit() {
    st.renaming = false;
    st.renameBusy = false;
    st.renameError = '';
    st.renameDraft = '';
    if (st.active && st.selected) renderDetail();
  }

  // ------------------------------------------------------ rarity editing --

  function cancelRarityEdit() {
    if (st.rarityBusy) return;
    st.rarityEditing = false;
    st.rarityBusy = false;
    st.rarityError = '';
    st.rarityDraft = '';
    if (st.active && st.selected) renderDetail();
  }

  function submitRarityEdit(c) {
    if (st.rarityBusy) return;
    var card = cardById(c.id);
    if (!card) {
      cfg.toast('人物卡不存在，无法修改稀有度');
      return;
    }
    var rarity = String(st.rarityDraft || '').trim().toUpperCase();
    if (RARITY_OPTIONS.indexOf(rarity) < 0) {
      st.rarityError = '稀有度只能是 SSR、SR 或 R';
      renderDetail();
      return;
    }
    st.rarityBusy = true;
    st.rarityError = '';
    renderDetail();
    cfg.api('/api/characters/' + encodeURIComponent(c.id) + '/rarity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rarity: rarity })
    }).then(function (res) {
      var nextRarity = (res && res.rarity) || rarity;
      setCardRarity(cardById(c.id) || card, nextRarity);
      applyNodeRarities();
      if (st.selected !== c.id) {
        st.detailSig = '';
        return;
      }
      st.rarityBusy = false;
      st.rarityEditing = false;
      st.rarityError = '';
      st.rarityDraft = nextRarity;
      renderDetail();
      var who = '「' + (c.cnName || c.name) + '」';
      cfg.toast(res && res.unchanged
        ? who + '的稀有度已是 ' + nextRarity
        : '已将' + who + '的稀有度设为 ' + nextRarity);
    }).catch(function (e) {
      if (st.selected !== c.id) return;
      st.rarityBusy = false;
      st.rarityError = (e && e.message) ? e.message : String(e);
      renderDetail();
    });
  }

  // 先查旧名在人物卡里出现的段落，有关联时让用户勾选要替换的段落，再提交改名。
  function submitRenamePreview(c, currentCn) {
    if (st.renameBusy) return;
    var draft = String(st.renameDraft || '').trim();
    if (!draft) {
      st.renameError = '中文名不能为空';
      renderDetail();
      return;
    }
    if (draft === currentCn) {
      cancelRenameEdit();
      cfg.toast('中文名没有变化');
      return;
    }
    st.renameBusy = true;
    st.renameError = '';
    renderDetail();
    cfg.api('/api/characters/' + encodeURIComponent(c.id) + '/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnName: draft, preview: true })
    }).then(function (res) {
      st.renameBusy = false;
      if (res && res.unchanged) { cancelRenameEdit(); cfg.toast('中文名没有变化'); return; }
      var newName = (res && res.newName) || draft;
      st.renameDraft = newName;
      var matches = (res && res.matches) || [];
      if (!matches.length) {
        applyRename(c, newName, [], null);
      } else {
        renderDetail();
        openRenameMatches(c, newName, (res && res.oldName) || currentCn, matches);
      }
    }).catch(function (e) {
      st.renameBusy = false;
      st.renameError = (e && e.message) ? e.message : String(e);
      renderDetail();
    });
  }

  function openRenameMatches(c, newName, oldName, matches) {
    var matchByKey = {};
    var totalOcc = 0;
    matches.forEach(function (m) {
      matchByKey[m.key] = m;
      totalOcc += Number(m.count) || 0;
    });
    function selectedKeys() {
      var out = [];
      var checks = document.querySelectorAll('#renameList .rename-check');
      for (var i = 0; i < checks.length; i++) if (checks[i].checked) out.push(checks[i].getAttribute('data-key'));
      return out;
    }
    function refreshCount() {
      var keys = selectedKeys();
      var occ = 0;
      for (var i = 0; i < keys.length; i++) {
        var m = matchByKey[keys[i]];
        if (m) occ += Number(m.count) || 0;
      }
      var all = document.getElementById('renameAll');
      if (all) {
        all.checked = keys.length === matches.length;
        all.indeterminate = keys.length > 0 && keys.length < matches.length;
      }
      var cnt = document.getElementById('renameCount');
      if (cnt) cnt.textContent = String(keys.length);
      var occEl = document.getElementById('renameOcc');
      if (occEl) occEl.textContent = String(occ);
      var btn = document.getElementById('renameApply');
      if (btn) {
        btn.disabled = keys.length === 0;
        btn.textContent = '替换所选（' + keys.length + '）';
      }
    }
    var rows = matches.map(function (m) {
      var oc = st.byId[m.cardId];
      var cardLabel = oc ? (oc.cnName || oc.name) : m.cardName;
      var cnt = Number(m.count) || 1;
      return '<label class="rename-item"><input type="checkbox" class="rename-check" data-key="' + esc(m.key) + '" checked>' +
        '<span class="rename-item-body"><span class="rename-item-meta"><b>' + esc(cardLabel || '') + '</b>' +
        '<span>' + esc(m.label || '') + '</span>' + (cnt > 1 ? '<em>×' + esc(String(cnt)) + '</em>' : '') + '</span>' +
        '<span class="rename-item-text">' + highlightName(m.value, oldName) + '</span></span></label>';
    }).join('');

    cfg.openModal({
      title: '确认替换文本中的旧名',
      buildBody: function (body) {
        body.innerHTML = '<div class="rename-modal">' +
          '<div class="rename-summary">将「<b>' + esc(oldName) + '</b>」改为「<b>' + esc(newName) + '</b>」。以下段落提到了旧名，取消勾选可保留原文不替换：</div>' +
          '<label class="rename-all"><input type="checkbox" id="renameAll" checked> ' +
          '<span>全选 · 已选 <b id="renameCount">' + matches.length + '</b> 段，共 <b id="renameOcc">' + totalOcc + '</b> 处</span></label>' +
          '<div class="rename-list" id="renameList">' + rows + '</div>' +
          '</div>';
        var all = body.querySelector('#renameAll');
        if (all) {
          all.addEventListener('change', function () {
            var checks = body.querySelectorAll('.rename-check');
            for (var i = 0; i < checks.length; i++) checks[i].checked = all.checked;
            refreshCount();
          });
        }
        var checks = body.querySelectorAll('.rename-check');
        for (var i = 0; i < checks.length; i++) checks[i].addEventListener('change', refreshCount);
      },
      buttons: [
        { label: '取消', kind: 'ghost', onClick: function (h) { h.close(); } },
        { label: '仅改姓名', kind: 'ghost', id: 'renameOnly', onClick: function (h) { applyRename(c, newName, [], h); } },
        {
          label: '替换所选（' + matches.length + '）', kind: 'primary', id: 'renameApply',
          onClick: function (h) {
            var keys = selectedKeys();
            if (!keys.length) return;
            applyRename(c, newName, keys, h);
          }
        }
      ]
    });
  }

  function applyRename(c, newName, keys, modalHandle) {
    if (st.renameBusy) return;
    st.renameBusy = true;
    st.renameError = '';
    if (modalHandle) {
      modalHandle.setBusy(true);
      if (cfg.setModalError) cfg.setModalError('');
    } else {
      renderDetail();
    }
    cfg.api('/api/characters/' + encodeURIComponent(c.id) + '/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnName: newName, replaceKeys: keys || [] })
    }).then(function (res) {
      st.renameBusy = false;
      st.renaming = false;
      st.renameDraft = '';
      st.renameError = '';
      if (modalHandle) modalHandle.close();
      var finalName = (res && res.newName) || newName;
      var msg = '已将中文名改为「' + finalName + '」';
      if (res && res.replacedOccurrences) msg += '，人物卡正文替换 ' + res.replacedOccurrences + ' 处';
      if (res && res.replacedFields) msg += '（' + res.replacedFields + ' 段）';
      return loadCards(true).then(refreshGraphData).then(function () {
        if (st.active && st.selected === c.id) { st.detailSig = ''; renderDetail(); }
        cfg.toast(msg);
      }).catch(function (e) {
        cfg.toast('中文名已保存，但刷新界面失败：' + (e && e.message ? e.message : e));
      });
    }).catch(function (e) {
      st.renameBusy = false;
      var message = (e && e.message) ? e.message : String(e);
      if (modalHandle) {
        modalHandle.setBusy(false);
        if (cfg.setModalError) cfg.setModalError('改名失败：' + message);
      } else {
        st.renameError = message;
        renderDetail();
      }
    });
  }

  function renderDetail() {
    var panel = $('graphDetail');
    if (!panel) return;
    var sel = st.selected;
    var c = sel && st.byId[sel];
    if (!c) {
      panel.hidden = true;
      panel.innerHTML = '';
      st.detailCharId = '';
      st.detailSig = '';
      st.detailTab = 0;
      st.rarityEditing = false;
      st.rarityBusy = false;
      st.rarityError = '';
      st.rarityDraft = '';
      return;
    }
    var sameChar = st.detailCharId === c.id;
    var scrollTop = sameChar ? panel.scrollTop : 0;
    if (!sameChar) {
      st.detailTab = 0;
      st.renaming = false;
      st.renameDraft = '';
      st.renameBusy = false;
      st.renameError = '';
      st.rarityEditing = false;
      st.rarityDraft = '';
      st.rarityBusy = false;
      st.rarityError = '';
    }
    st.detailCharId = c.id;
    st.detailSig = detailSignature(c.id);

    var f = st.factionById[c.factionId];
    var sq = st.squadById[c.squadId];
    var fcolor = f ? f.color : '#8ab4ff';
    var b = st.bindings[c.id];
    var job = visibleJobFor(c.id);
    var jobActive = isActiveJob(job);
    var model = b ? findModel(b.modelId) : null;
    var card = cardById(c.id);
    var sections = card && Array.isArray(card.sections) ? card.sections : [];
    if (st.detailTab < 0 || st.detailTab >= sections.length) st.detailTab = 0;
    var total = Object.keys(st.cards).length;
    var nm = card
      ? parseCardName(cardHeaderValue(card, '姓名/称号'), c.name || card.name, c.cnName || c.name || card.name, c.title || '')
      : { en: c.name || '', cn: c.cnName || c.name || '', title: c.title || '' };
    var rar = cardRarity(card ? cardHeaderValue(card, '稀有度') : 'R');

    panel.className = 'graph-detail rar-' + rar.tier;

    var h = '';
    h += '<button type="button" class="gd-close" id="gdClose" title="关闭并取消选中">×</button>';

    h += '<div class="gd-topbar">' +
      '<span class="gd-top-tag">' + (card ? '人物档案' : '人物') + '</span>' +
      '<span class="gd-top-code">' + esc(c.id || '') + '</span>' +
      (card && card.order ? '<span class="gd-top-order">No.' + pad3(card.order) + (total ? ' / ' + pad3(total) : '') + '</span>' : '') +
      '</div>';

    var nameHtml = '';
    if (st.renaming) {
      nameHtml = '<div class="gd-rename">' +
        '<div class="gd-rename-row">' +
        '<input type="text" id="gdRenameInput" class="gd-rename-input" maxlength="24" value="' + esc(st.renameDraft) +
        '" placeholder="输入新的中文名" autocomplete="off" spellcheck="false"' + (st.renameBusy ? ' disabled' : '') + '>' +
        '<button type="button" class="gd-act gd-act-main" id="gdRenameSave"' + (st.renameBusy ? ' disabled' : '') + '>' +
        (st.renameBusy ? '保存中…' : '保存') + '</button>' +
        '<button type="button" class="gd-act" id="gdRenameCancel"' + (st.renameBusy ? ' disabled' : '') + '>取消</button>' +
        '</div>' +
        (st.renameError ? '<div class="gd-rename-err">' + esc(st.renameError) + '</div>' : '') +
        '<div class="gd-rename-hint">改名会同步到关系网和人物卡姓名栏；正文中提到的旧名可逐段确认是否替换。</div>' +
        '</div>';
    } else {
      nameHtml = '<div class="gd-cn-wrap"><div class="gd-cn">' + esc(nm.cn) + '</div>' +
        '<button type="button" class="gd-cn-edit" id="gdRenameOpen" title="修改中文名" aria-label="修改中文名">' +
        '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M11.7 1.5a1.5 1.5 0 0 1 2.1 2.1l-.9.9-2.1-2.1.9-.9zM9.8 3.4 2.3 10.9 1.5 14l3.1-.8 7.5-7.5-2.3-2.3z"/></svg>' +
        '</button></div>';
    }

    var rarityHtml = '';
    if (card && st.rarityEditing) {
      rarityHtml = '<div class="gd-rar-edit">' +
        '<select id="gdRaritySelect" class="gd-rar-select" aria-label="选择稀有度"' + (st.rarityBusy ? ' disabled' : '') + '>' +
        RARITY_OPTIONS.map(function (value) {
          return '<option value="' + value + '"' + (value === st.rarityDraft ? ' selected' : '') + '>' + value + '</option>';
        }).join('') + '</select>' +
        '<button type="button" class="gd-act gd-act-main" id="gdRaritySave"' + (st.rarityBusy ? ' disabled' : '') + '>' +
        (st.rarityBusy ? '保存中…' : '保存') + '</button>' +
        '<button type="button" class="gd-act" id="gdRarityCancel"' + (st.rarityBusy ? ' disabled' : '') + '>取消</button>' +
        '</div>' +
        (st.rarityError ? '<div class="gd-rarity-err" id="gdRarityErr">' + esc(st.rarityError) + '</div>' : '');
    } else if (card) {
      rarityHtml = '<div class="gd-rar-row">' +
        '<button type="button" class="gd-rar-pill" id="gdRarityOpen" title="修改稀有度（SSR / SR / R）" aria-label="修改稀有度">' +
        '<span>' + esc(rar.badge) + '</span>' +
        '<svg class="gd-rar-pen" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M11.7 1.5a1.5 1.5 0 0 1 2.1 2.1l-.9.9-2.1-2.1.9-.9zM9.8 3.4 2.3 10.9 1.5 14l3.1-.8 7.5-7.5-2.3-2.3z"/></svg>' +
        '</button><span class="gd-rar-text">修改稀有度</span></div>';
    }

    h += '<div class="gd-hero">' + avatarBox(c, 'gd-avatar') +
      '<div class="gd-names">' + nameHtml +
      (nm.en && nm.en !== nm.cn ? '<div class="gd-en">' + esc(nm.en) + '</div>' : '') +
      (nm.title ? '<div class="gd-title">“' + esc(nm.title) + '”</div>' : '') +
      rarityHtml +
      '</div></div>';

    h += '<div class="gd-chips">' +
      (f ? '<button type="button" class="gd-chip gd-chip-faction" data-fid="' + esc(f.id) + '" style="--fc:' + esc(fcolor) + '" title="点击聚焦势力"><i></i>' + esc(f.name) + '</button>' : '') +
      (sq ? '<button type="button" class="gd-chip gd-chip-squad" data-sid="' + esc(sq.id) + '" style="--fc:' + esc(fcolor) + '" title="点击聚焦小队"><i></i>' + esc(sq.name) + '</button>' : '') +
      '</div>';

    if (card) {
      var headerItems = (card.header || []).filter(function (it) {
        return it && it.label && !/^(角色编号|姓名\/称号|稀有度|阵营|所属小队)$/.test(it.label);
      });
      if (headerItems.length) {
        h += '<div class="gd-stats">' + headerItems.map(function (it) {
          var wide = it.label === '公开职司' || it.label === '机密身份';
          return '<div class="gd-stat' + (wide ? ' wide' : '') + '"><span class="gd-stat-k">' + esc(it.label) + '</span>' +
            '<span class="gd-stat-v">' + esc(it.value || '—') + '</span></div>';
        }).join('') + '</div>';
      }
    }

    // ---- 人物模型（紧凑条） ----
    h += '<div class="gd-model-sec">' +
      '<div class="gd-sec-h"><span>人物模型</span><span>' + (b ? '已绑定' : '未绑定') + '</span></div>';
    if (b && !jobActive) {
      var srcName = model ? (model.sourceType === 'p2c' ? 'VaM 导出' : 'GLB') : '模型库';
      var tris = model && model.glb && model.glb.triangles ? Math.round(model.glb.triangles).toLocaleString('en-US') + ' 三角面' : '';
      h += '<div class="gd-model-row">' +
        '<div class="gd-model-thumb">' +
        (b.hasThumbnail ? '<img src="' + esc(thumbUrl(b.modelId, b.thumbVersion)) + '" alt="" onerror="this.style.display=\'none\'">' : esc((b.modelName || '?').charAt(0))) +
        '</div>' +
        '<div class="gd-model-info"><div class="gd-model-name">' + esc(b.modelName || (model && model.name) || b.modelId) + '</div>' +
        '<div class="gd-model-meta"><span class="gd-bound-pill">● 已绑定</span><span>' + esc(srcName) + '</span>' +
        (tris ? '<span>·</span><span>' + esc(tris) + '</span>' : '') + '</div></div>' +
        '<div class="gd-model-acts">' +
        '<button type="button" class="gd-act gd-act-main" id="gdOpenModel">查看</button>' +
        '<button type="button" class="gd-act" id="gdChangeBind" title="更换绑定的模型">更换</button>' +
        '<button type="button" class="gd-act" id="gdUnbind" title="解除绑定">解绑</button>' +
        '</div></div>';
    } else if (!b) {
      h += '<div class="gd-model-empty">' +
        '<div class="gd-model-empty-txt"><b>尚未绑定模型</b>' +
        '<span>把 <span class="k">.glb</span> / <span class="k">.assetbundle</span> 拖到人物节点，导入后自动绑定。</span></div>' +
        '<button type="button" class="gd-act gd-act-main" id="gdPickBind">绑定已有模型…</button></div>';
    }
    if (job && (jobActive || job.status === 'failed' || (job.status === 'cancelled' && !b))) {
      var active = isActiveJob(job);
      var failed = job.status === 'failed' || job.status === 'cancelled';
      h += '<div class="gd-job">' +
        '<div class="gd-job-top"><span>' + esc(jobStatusText(job)) + '</span>' +
        (active ? '<button type="button" class="gd-job-cancel" data-job="' + esc(job.id) + '">取消导入</button>' : '') +
        '</div>';
      if (active) {
        var p = job.progress;
        if (p && p.total > 0) {
          var pct = Math.max(0, Math.min(100, Math.round(p.done / p.total * 100)));
          h += '<div class="gd-job-bar"><i style="width:' + pct + '%"></i></div>';
        } else {
          h += '<div class="gd-job-bar ind"><i></i></div>';
        }
      }
      if (failed && job.error) h += '<div class="gd-job-err">' + esc(job.error) + '</div>';
      h += '</div>';
    }
    h += '</div>';

    // ---- 人物卡档案（页签） ----
    if (card && sections.length) {
      h += '<nav class="gd-tabs" role="tablist">' + sections.map(function (s, i) {
        var tabTitle = String((s && s.title) || '').replace(/（[^）]*）/g, '').trim() || ('档案 ' + (i + 1));
        return '<button type="button" role="tab" class="gd-tab' + (i === st.detailTab ? ' on' : '') +
          '" data-gd-tab="' + i + '" aria-selected="' + (i === st.detailTab ? 'true' : 'false') + '">' + esc(tabTitle) + '</button>';
      }).join('') + '</nav>' +
        '<div class="gd-pane" id="gdPane">' + renderCardPane(sections[st.detailTab], c.id) + '</div>';
    } else {
      var inc0 = st.incident[c.id] || [];
      h += '<div class="gd-pane gd-pane-plain"><div class="gd-row-rel">' +
        '<div class="gd-row-k"><span>关系网</span><em>' + inc0.length + ' 条</em></div>' +
        (inc0.length ? detailRelList(c.id) : '<div class="gd-none">暂无人物卡内容</div>') +
        '</div></div>';
    }

    panel.innerHTML = h;
    panel.hidden = false;

    var closeBtn = panel.querySelector('#gdClose');
    if (closeBtn) closeBtn.addEventListener('click', function (ev) { ev.stopPropagation(); selectNone(); });
    var renameOpen = panel.querySelector('#gdRenameOpen');
    if (renameOpen) {
      renameOpen.addEventListener('click', function (ev) {
        ev.stopPropagation();
        st.renaming = true;
        st.renameDraft = nm.cn;
        st.renameError = '';
        renderDetail();
        var inp = $('gdRenameInput');
        if (inp) { inp.focus(); inp.select(); }
      });
    }
    var renameInput = panel.querySelector('#gdRenameInput');
    if (renameInput) {
      renameInput.addEventListener('input', function () { st.renameDraft = renameInput.value; st.renameError = ''; });
      renameInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); submitRenamePreview(c, nm.cn); }
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancelRenameEdit(); }
      });
    }
    var renameSave = panel.querySelector('#gdRenameSave');
    if (renameSave) renameSave.addEventListener('click', function () { submitRenamePreview(c, nm.cn); });
    var renameCancel = panel.querySelector('#gdRenameCancel');
    if (renameCancel) renameCancel.addEventListener('click', cancelRenameEdit);
    var rarityOpen = panel.querySelector('#gdRarityOpen');
    if (rarityOpen) {
      rarityOpen.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (st.rarityBusy) return;
        st.rarityEditing = true;
        st.rarityDraft = rar.badge;
        st.rarityError = '';
        renderDetail();
        var rareSel = $('gdRaritySelect');
        if (rareSel) rareSel.focus();
      });
    }
    var raritySelect = panel.querySelector('#gdRaritySelect');
    if (raritySelect) {
      raritySelect.addEventListener('change', function () {
        st.rarityDraft = raritySelect.value;
        st.rarityError = '';
        var rareErr = panel.querySelector('#gdRarityErr');
        if (rareErr) rareErr.hidden = true;
      });
      raritySelect.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); submitRarityEdit(c); }
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancelRarityEdit(); }
      });
    }
    var raritySave = panel.querySelector('#gdRaritySave');
    if (raritySave) raritySave.addEventListener('click', function () { submitRarityEdit(c); });
    var rarityCancel = panel.querySelector('#gdRarityCancel');
    if (rarityCancel) rarityCancel.addEventListener('click', cancelRarityEdit);
    var openBtn = panel.querySelector('#gdOpenModel');
    if (openBtn) openBtn.addEventListener('click', function () { openModelViewer(c); });
    var changeBtn = panel.querySelector('#gdChangeBind');
    if (changeBtn) changeBtn.addEventListener('click', function () { openModelPicker(c); });
    var pickBtn = panel.querySelector('#gdPickBind');
    if (pickBtn) pickBtn.addEventListener('click', function () { openModelPicker(c); });
    var unbindBtn = panel.querySelector('#gdUnbind');
    if (unbindBtn) unbindBtn.addEventListener('click', function () { unbindChar(c); });
    var cancelBtn = panel.querySelector('.gd-job-cancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        var jid = cancelBtn.getAttribute('data-job');
        var targetJob = null;
        st.jobs.forEach(function (j) { if (j.id === jid) targetJob = j; });
        if (targetJob && cfg.cancelJob) {
          cfg.cancelJob(targetJob);
          cancelBtn.disabled = true;
          cancelBtn.textContent = '取消中…';
        }
      });
    }
    Array.prototype.forEach.call(panel.querySelectorAll('.gd-tab'), function (btn) {
      btn.addEventListener('click', function () {
        st.detailTab = parseInt(btn.getAttribute('data-gd-tab'), 10) || 0;
        renderDetail();
      });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('.gd-chip[data-fid]'), function (btn) {
      btn.addEventListener('click', function () { focusFaction(btn.getAttribute('data-fid')); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('.gd-chip[data-sid]'), function (btn) {
      btn.addEventListener('click', function () { focusSquad(btn.getAttribute('data-sid')); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('.gd-rel-item'), function (btn) {
      btn.addEventListener('click', function () {
        selectCharacter(btn.getAttribute('data-target'), { zoom: true });
      });
    });
    panel.scrollTop = scrollTop;
  }

  function loadModelCardWidth() {
    if (!cfg || !cfg.api) return;
    cfg.api('/api/settings').then(function (res) {
      if (st.modelWidthTouched) return;
      var w = Number(res && res.settings && res.settings.graphModelWidth);
      if (!isFinite(w) || w < MODEL_WIDTH_MIN) return;
      st.modelWidth = Math.round(w);
      applyModelCardWidth();
    }).catch(function () { /* keep the responsive default */ });
  }

  function modelCardWidthBounds(card) {
    var host = card && card.parentElement;
    var hostWidth = host ? (host.clientWidth || host.getBoundingClientRect().width) : window.innerWidth;
    var reserve = 468;
    try {
      var raw = window.getComputedStyle(card).getPropertyValue('--gm-reserve');
      var parsed = parseFloat(raw);
      if (isFinite(parsed) && parsed > 0) reserve = parsed;
    } catch (e) { /* keep desktop default */ }
    var available = Math.max(0, hostWidth - reserve);
    return {
      min: Math.min(MODEL_WIDTH_MIN, available),
      max: Math.min(MODEL_WIDTH_MAX, available)
    };
  }

  function syncModelResizeGrip() {
    var grip = $('gmResize');
    var card = $('graphModel');
    if (!grip || !card) return;
    var bounds = modelCardWidthBounds(card);
    var width = card.getBoundingClientRect().width;
    grip.setAttribute('aria-valuemin', String(Math.round(bounds.min)));
    grip.setAttribute('aria-valuemax', String(Math.round(bounds.max)));
    grip.setAttribute('aria-valuenow', String(Math.round(width)));
  }

  function applyModelCardWidth() {
    var card = $('graphModel');
    if (!card) return;
    if (st.modelWidth > 0) card.style.setProperty('--gm-width', Math.round(st.modelWidth) + 'px');
    else card.style.removeProperty('--gm-width');
    syncModelResizeGrip();
  }

  function scheduleModelWidthSave() {
    if (st.modelWidthSaveTimer) clearTimeout(st.modelWidthSaveTimer);
    st.modelWidthSaveTimer = setTimeout(function () {
      st.modelWidthSaveTimer = 0;
      var width = Math.round(st.modelWidth);
      cfg.api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graphModelWidth: width })
      }).catch(function (e) {
        if (cfg.toast) cfg.toast('模型卡片宽度保存失败：' + (e && e.message ? e.message : e));
      });
    }, 180);
  }

  function setModelCardWidth(width, persist) {
    st.modelWidthTouched = true;
    st.modelWidth = Math.max(0, Math.round(Number(width) || 0));
    applyModelCardWidth();
    if (persist) scheduleModelWidthSave();
  }

  function bindModelResizeGrip(grip) {
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var card = $('graphModel');
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      try { grip.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
      var startX = e.clientX;
      var startWidth = card.getBoundingClientRect().width;
      var bounds = modelCardWidthBounds(card);
      var pointerId = e.pointerId;
      var changed = false;
      try { grip.setPointerCapture(pointerId); } catch (err) { /* ignore */ }
      card.classList.add('resizing');
      document.body.classList.add('gm-resizing');

      function onMove(ev) {
        if (ev.pointerId !== pointerId) return;
        var width = startWidth + (ev.clientX - startX);
        width = Math.max(bounds.min, Math.min(bounds.max, width));
        width = Math.round(width);
        if (width === st.modelWidth) return;
        st.modelWidthTouched = true;
        st.modelWidth = width;
        changed = true;
        applyModelCardWidth();
      }

      function onEnd(ev) {
        if (ev.pointerId !== pointerId) return;
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onEnd);
        grip.removeEventListener('pointercancel', onEnd);
        grip.removeEventListener('lostpointercapture', onEnd);
        try { grip.releasePointerCapture(pointerId); } catch (err) { /* ignore */ }
        card.classList.remove('resizing');
        document.body.classList.remove('gm-resizing');
        if (changed) scheduleModelWidthSave();
        else syncModelResizeGrip();
      }

      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onEnd);
      grip.addEventListener('pointercancel', onEnd);
      grip.addEventListener('lostpointercapture', onEnd);
    });

    grip.addEventListener('dblclick', function (e) {
      e.preventDefault();
      e.stopPropagation();
      setModelCardWidth(0, true);
      if (cfg.toast) cfg.toast('模型卡片宽度已恢复默认');
    });

    grip.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      var card = $('graphModel');
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      var bounds = modelCardWidthBounds(card);
      var step = e.shiftKey ? 48 : 16;
      var base = st.modelWidth > 0 ? st.modelWidth : card.getBoundingClientRect().width;
      var next = base + (e.key === 'ArrowRight' ? step : -step);
      next = Math.max(bounds.min, Math.min(bounds.max, next));
      setModelCardWidth(next, true);
    });
  }

  function closeModelViewer() {
    var card = $('graphModel');
    if (card) {
      card.hidden = true;
      card.innerHTML = '';
    }
    st.modelViewer = null;
  }

  function openModelViewer(c) {
    var b = st.bindings[c.id];
    if (!b) return;
    if (st.selected !== c.id) selectCharacter(c.id, {});
    var card = $('graphModel');
    if (!card) return;
    st.modelViewer = { charId: c.id, modelId: b.modelId };
    card.innerHTML = '';
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'gm-close';
    close.id = 'gmClose';
    close.title = '关闭模型查看';
    close.setAttribute('aria-label', '关闭模型查看');
    close.textContent = '×';
    close.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closeModelViewer();
    });
    var frame = document.createElement('iframe');
    frame.id = 'gmFrame';
    frame.title = '模型查看：' + (b.modelName || (b.modelId || ''));
    frame.setAttribute('allow', 'autoplay');
    frame.src = '/view/' + encodeURIComponent(b.modelId) + '?embed=1';
    card.appendChild(close);
    card.appendChild(frame);
    var grip = document.createElement('div');
    grip.className = 'gm-resize';
    grip.id = 'gmResize';
    grip.tabIndex = 0;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('aria-label', '拖动调整模型卡片宽度');
    grip.title = '拖动调整模型卡片宽度；双击恢复默认；方向键微调（Shift 加速）';
    bindModelResizeGrip(grip);
    card.appendChild(grip);
    card.hidden = false;
    applyModelCardWidth();
  }

  function updateSelectedNodeBadge(id) {
    updateNodeBinding(id);
    updateHud();
    st.detailSig = '';
  }

  function bindModel(c, modelId, modalHandle) {
    if (modalHandle.busy) return;
    if (cfg.setModalError) cfg.setModalError('');
    modalHandle.setBusy(true);
    cfg.api('/api/characters/' + encodeURIComponent(c.id) + '/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: modelId })
    }).then(function (res) {
      if (res && res.binding) st.bindings[c.id] = res.binding;
      if (st.modelViewer && st.modelViewer.charId === c.id) closeModelViewer();
      modalHandle.close();
      updateSelectedNodeBadge(c.id);
      if (st.selected === c.id) renderDetail();
      cfg.toast('已为「' + (c.cnName || c.name) + '」绑定模型《' + ((res.binding && res.binding.modelName) || modelId) + '》');
    }).catch(function (e) {
      modalHandle.setBusy(false);
      if (cfg.setModalError) cfg.setModalError(e.message);
    });
  }

  function unbindChar(c) {
    cfg.api('/api/characters/' + encodeURIComponent(c.id) + '/bind', { method: 'DELETE' }).then(function () {
      delete st.bindings[c.id];
      if (st.modelViewer && st.modelViewer.charId === c.id) closeModelViewer();
      updateSelectedNodeBadge(c.id);
      if (st.selected === c.id) renderDetail();
      cfg.toast('已解除「' + (c.cnName || c.name) + '」的模型绑定');
    }).catch(function (e) {
      cfg.toast('解除绑定失败：' + e.message);
    });
  }

  function findBoundOther(modelId, selfCharId) {
    var out = [];
    Object.keys(st.bindings).forEach(function (cid) {
      if (cid !== selfCharId && st.bindings[cid] && st.bindings[cid].modelId === modelId) {
        var c = st.byId[cid];
        if (c) out.push(c.cnName || c.name);
      }
    });
    return out;
  }

  function openModelPicker(c) {
    var list = (cfg.getModels() || []).slice().sort(function (a, b) {
      return new Date(b.importedAt || 0).getTime() - new Date(a.importedAt || 0).getTime();
    });
    if (!list.length) {
      cfg.toast('模型库还是空的：可以先导入模型，或把模型文件直接拖到人物节点');
      return;
    }
    var cur = st.bindings[c.id] ? st.bindings[c.id].modelId : '';
    var inputEl, listEl, emptyEl;
    var modal = cfg.openModal({
      title: '为「' + (c.cnName || c.name) + '」绑定模型',
      buildBody: function (body) {
        inputEl = document.createElement('input');
        inputEl.type = 'text';
        inputEl.className = 'modal-input mp-search';
        inputEl.placeholder = '搜索模型名或源文件名…';
        inputEl.setAttribute('autocomplete', 'off');
        body.appendChild(inputEl);
        listEl = document.createElement('div');
        listEl.className = 'mp-list';
        body.appendChild(listEl);
        emptyEl = document.createElement('div');
        emptyEl.className = 'mp-empty';
        emptyEl.textContent = '没有匹配的模型';
        emptyEl.hidden = true;
        body.appendChild(emptyEl);
        function renderList() {
          var q = (inputEl.value || '').trim().toLowerCase();
          listEl.innerHTML = '';
          var shown = 0;
          list.forEach(function (m) {
            if (q) {
              var hay = ((m.name || '') + '\n' + (m.sourceFile || '')).toLowerCase();
              if (hay.indexOf(q) < 0) return;
            }
            shown++;
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'mp-item' + (m.id === cur ? ' cur' : '');
            row.setAttribute('data-model', m.id);
            var th = document.createElement('div');
            th.className = 'mp-thumb';
            if (m.hasThumbnail) {
              var im = document.createElement('img');
              im.src = thumbUrl(m.id, m.thumbVersion);
              im.alt = '';
              th.appendChild(im);
            } else {
              th.textContent = String(m.name || '?').trim().charAt(0).toUpperCase();
            }
            var info = document.createElement('div');
            info.className = 'mp-info';
            var nm = document.createElement('div');
            nm.className = 'mp-name';
            nm.textContent = m.name || m.id;
            var meta = document.createElement('div');
            meta.className = 'mp-meta';
            var badge = document.createElement('span');
            badge.className = 'src-badge ' + (m.sourceType === 'p2c' ? 'p2c' : 'glb');
            badge.textContent = m.sourceType === 'p2c' ? 'VaM' : 'GLB';
            meta.appendChild(badge);
            if (m.sourceFile) {
              var sf = document.createElement('span');
              sf.textContent = m.sourceFile;
              meta.appendChild(sf);
            }
            if (m.id === cur) {
              var cu = document.createElement('span');
              cu.className = 'mp-cur';
              cu.textContent = '当前绑定';
              meta.appendChild(cu);
            }
            var others = findBoundOther(m.id, c.id);
            if (others.length) {
              var ob = document.createElement('span');
              ob.textContent = '已绑定：' + others.join('、');
              meta.appendChild(ob);
            }
            info.appendChild(nm); info.appendChild(meta);
            row.appendChild(th); row.appendChild(info);
            row.addEventListener('click', function () { bindModel(c, m.id, modal); });
            listEl.appendChild(row);
          });
          emptyEl.hidden = shown > 0;
        }
        renderList();
        inputEl.addEventListener('input', renderList);
        setTimeout(function () { try { inputEl.focus(); } catch (e) { /* ignore */ } }, 0);
      },
      buttons: [{ label: '取消', kind: 'ghost', onClick: function (h) { h.close(); } }],
      onClose: function () {
        var m = document.querySelector('#modalMask .modal');
        if (m) m.style.width = '';
      }
    });
    var mEl = document.querySelector('#modalMask .modal');
    if (mEl) mEl.style.width = 'min(560px, 100%)';
    return modal;
  }

  // ------------------------------------------------------ batch binding --

  // 模型名包含角色英文名（不区分大小写）即视为候选；角色名两侧不是字母或数字时记为「整词匹配」，更可信。
  function matchModelCharName(modelName, charName) {
    var mn = String(modelName || '').toLowerCase();
    var cn = String(charName || '').trim().toLowerCase();
    if (!mn || !cn) return null;
    var idx = mn.indexOf(cn);
    if (idx < 0) return null;
    var before = idx > 0 ? mn.charAt(idx - 1) : '';
    var after = mn.charAt(idx + cn.length);
    return {
      strong: !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after),
      index: idx,
      length: cn.length
    };
  }

  // 每个有候选的人物一组：组内列出全部匹配模型（可切换），默认选择排序最靠前的模型。
  function buildBatchBindGroups() {
    var models = (cfg.getModels && cfg.getModels()) || [];
    var groups = [];
    st.chars.forEach(function (c) {
      var en = String(c.name || '').trim();
      if (!en) return;
      var cur = st.bindings[c.id] || null;
      var options = [];
      models.forEach(function (m) {
        if (!m || !m.id) return;
        if (cur && cur.modelId === m.id) return; // 已经绑定这个模型
        var info = matchModelCharName(m.name, en);
        if (!info) return;
        var usedBy = [];
        Object.keys(st.bindings).forEach(function (cid) {
          if (cid === c.id) return;
          var b = st.bindings[cid];
          if (!b || b.modelId !== m.id) return;
          var other = st.byId[cid];
          if (other) usedBy.push(other.cnName || other.name || cid);
        });
        options.push({
          model: m,
          strong: info.strong,
          index: info.index,
          length: info.length,
          usedBy: usedBy,
          importedAt: new Date(m.importedAt || 0).getTime() || 0
        });
      });
      if (!options.length) return;
      options.sort(function (a, b) {
        return (b.strong ? 1 : 0) - (a.strong ? 1 : 0) ||
          (a.usedBy.length ? 1 : 0) - (b.usedBy.length ? 1 : 0) ||
          (b.model.hasThumbnail ? 1 : 0) - (a.model.hasThumbnail ? 1 : 0) ||
          (b.importedAt - a.importedAt) ||
          String(a.model.name || '').localeCompare(String(b.model.name || ''));
      });
      var best = options[0];
      // 已绑定其他模型、模型已被别的角色占用、或只是部分包含的候选默认不勾选，避免误覆盖。
      var checked = !cur && best.strong && !best.usedBy.length;
      groups.push({
        c: c,
        cur: cur,
        options: options,
        chosen: 0,
        checked: checked,
        order: rarityBoardSortKey(c)
      });
    });
    groups.sort(function (a, b) {
      return (a.checked ? 0 : 1) - (b.checked ? 0 : 1) || (a.order - b.order) ||
        String(a.c.name || '').localeCompare(String(b.c.name || ''));
    });
    return groups;
  }

  function batchBindCheckedCount(groups) {
    var n = 0;
    (groups || []).forEach(function (g) { if (g.checked) n++; });
    return n;
  }

  function highlightModelMatch(name, length, index) {
    var raw = String(name || '');
    if (!(length > 0) || !(index >= 0) || index + length > raw.length) return esc(raw);
    return esc(raw.slice(0, index)) + '<mark class="bb-hl">' + esc(raw.slice(index, index + length)) + '</mark>' +
      esc(raw.slice(index + length));
  }

  function batchBindOptionHtml(g, opt, idx) {
    var m = opt.model;
    var sel = idx === g.chosen;
    var srcClass = m.sourceType === 'p2c' ? 'p2c' : 'glb';
    var meta = '<span class="src-badge ' + srcClass + '">' + (m.sourceType === 'p2c' ? 'VaM' : 'GLB') + '</span>' +
      (opt.strong
        ? '<span class="bb-tag ok">整词匹配</span>'
        : '<span class="bb-tag weak" title="角色英文名出现在模型名中间，可能与预期不符">部分包含</span>');
    if (opt.usedBy.length) meta += '<span class="bb-tag warn">已绑定给 ' + esc(opt.usedBy.join('、')) + '</span>';
    var initial = String(m.name || '?').trim().charAt(0).toUpperCase() || '?';
    var thumb = '<span class="bb-mthumb"><span class="bb-mthumb-initial">' + esc(initial) + '</span>' +
      (m.hasThumbnail ? '<img src="' + esc(thumbUrl(m.id, m.thumbVersion)) + '" alt="" loading="lazy">' : '') + '</span>';
    return '<button type="button" class="bb-opt' + (sel ? ' sel' : '') + '" data-cid="' + esc(g.c.id) +
      '" data-opt="' + idx + '" role="radio" aria-checked="' + (sel ? 'true' : 'false') + '" title="点击选择此模型">' +
      thumb +
      '<span class="bb-opt-info">' +
      '<span class="bb-mname">' + highlightModelMatch(m.name || m.id, opt.length, opt.index) + '</span>' +
      '<span class="bb-meta">' + meta + '</span>' +
      '</span>' +
      '<span class="bb-radio" aria-hidden="true"></span>' +
      '</button>';
  }

  function batchBindRowHtml(g) {
    var c = g.c;
    var cn = c.cnName || c.name || '';
    var avatar = '<span class="bb-av"><span class="bb-av-initial">' + esc(initialOf(c)) + '</span>' +
      (c.avatar ? '<img src="' + esc(avatarUrl(c)) + '" alt="" loading="lazy">' : '') + '</span>';
    var curHtml = g.cur
      ? '<div class="bb-cur" title="勾选并确认后会更换当前绑定">当前绑定：' + esc(g.cur.modelName || g.cur.modelId) + '</div>'
      : '';
    return '<div class="bb-item' + (g.checked ? ' on' : '') + '" data-cid="' + esc(c.id) + '">' +
      '<label class="bb-pick" title="勾选后确认绑定">' +
      '<input type="checkbox" class="bb-check" data-cid="' + esc(c.id) + '"' + (g.checked ? ' checked' : '') +
      ' aria-label="绑定「' + esc(cn) + '」">' +
      avatar +
      '</label>' +
      '<div class="bb-who">' +
      '<div class="bb-cn" title="' + esc(cn) + '">' + esc(cn) + '</div>' +
      '<div class="bb-en" title="' + esc(c.name || '') + '">' + esc(c.name || '') + '</div>' +
      curHtml +
      '</div>' +
      '<div class="bb-arrow" aria-hidden="true">→</div>' +
      '<div class="bb-opts" role="radiogroup" aria-label="为「' + esc(cn) + '」选择模型">' +
      g.options.map(function (opt, idx) { return batchBindOptionHtml(g, opt, idx); }).join('') +
      '</div>' +
      '</div>';
  }

  function renderBatchBindBoard(state) {
    var board = state.board;
    if (!board || !document.body.contains(board)) return;
    var host = board.closest ? board.closest('.modal-body') : null;
    var scrollTop = host ? host.scrollTop : 0;
    var groups = state.groups || [];
    if (!groups.length) {
      board.innerHTML = '<div class="bb-empty"><b>没有找到匹配的模型</b>' +
        '<span>当前模型名都没有包含任何人物英文名（不区分大小写）；已经绑定对应模型的组合不会再列出。</span></div>';
      if (host) host.scrollTop = 0;
      return;
    }
    var picked = batchBindCheckedCount(groups);
    board.innerHTML = '<div class="bb-head">' +
      '<div class="bb-summary">找到 <b>' + groups.length + '</b> 位人物可绑定模型，<b id="bbPickCount">' + picked +
      '</b> 位已勾选<span>模型名包含角色英文名即列为候选（不区分大小写），请核对头像与缩略图后确认</span></div>' +
      '<label class="bb-all"><input type="checkbox" id="bbCheckAll"><span>全选</span></label>' +
      '</div>' +
      '<div class="bb-list" id="bbList">' + groups.map(batchBindRowHtml).join('') + '</div>';
    var all = board.querySelector('#bbCheckAll');
    if (all) {
      all.checked = picked === groups.length;
      all.indeterminate = picked > 0 && picked < groups.length;
    }
    if (host) host.scrollTop = scrollTop;
  }

  function updateBatchBindFooter(state, picked) {
    var btn = $('bbConfirm');
    if (!btn) return;
    if (picked == null) picked = batchBindCheckedCount(state.groups || []);
    btn.disabled = picked === 0;
    btn.textContent = picked > 0 ? '确认绑定（' + picked + ' 位）' : '确认绑定';
  }

  function updateBatchBindSelection(state) {
    var board = state.board;
    if (!board) return;
    var picked = 0, total = 0;
    Array.prototype.forEach.call(board.querySelectorAll('.bb-item'), function (row) {
      var g = state.byCid[row.getAttribute('data-cid')];
      if (!g) return;
      total++;
      if (g.checked) picked++;
      row.classList.toggle('on', !!g.checked);
      var cb = row.querySelector('.bb-check');
      if (cb) cb.checked = !!g.checked;
      Array.prototype.forEach.call(row.querySelectorAll('.bb-opt'), function (btn) {
        var on = (parseInt(btn.getAttribute('data-opt'), 10) || 0) === g.chosen;
        btn.classList.toggle('sel', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    });
    var cnt = $('bbPickCount');
    if (cnt) cnt.textContent = String(picked);
    var all = $('bbCheckAll');
    if (all) {
      all.checked = total > 0 && picked === total;
      all.indeterminate = picked > 0 && picked < total;
    }
    updateBatchBindFooter(state, picked);
  }

  function bindBatchBindBoard(state) {
    var board = state.board;
    if (!board) return;
    board.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t) return;
      if (t.id === 'bbCheckAll') {
        var on = !!t.checked;
        (state.groups || []).forEach(function (g) { g.checked = on; });
        updateBatchBindSelection(state);
        return;
      }
      if (t.classList && t.classList.contains('bb-check')) {
        var g = state.byCid[t.getAttribute('data-cid')];
        if (!g) return;
        g.checked = !!t.checked;
        updateBatchBindSelection(state);
      }
    });
    board.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.bb-opt') : null;
      if (!btn) return;
      var g = state.byCid[btn.getAttribute('data-cid')];
      if (!g) return;
      var idx = parseInt(btn.getAttribute('data-opt'), 10) || 0;
      g.chosen = Math.max(0, Math.min(g.options.length - 1, idx));
      g.checked = true;
      updateBatchBindSelection(state);
    });
    board.addEventListener('error', function (ev) {
      var img = ev.target;
      if (img && img.tagName === 'IMG') img.style.display = 'none';
    }, true);
  }

  function applyBatchBind(state, handle) {
    if (handle.busy) return;
    var picks = [];
    (state.groups || []).forEach(function (g) {
      if (!g.checked) return;
      var opt = g.options[g.chosen];
      if (opt) picks.push({ c: g.c, m: opt.model });
    });
    if (!picks.length) {
      if (cfg.setModalError) cfg.setModalError('请先勾选要绑定的人物');
      return;
    }
    handle.setBusy(true);
    if (cfg.setModalError) cfg.setModalError('');
    var btn = $('bbConfirm');
    var done = 0;
    var failed = [];
    var chain = Promise.resolve();
    picks.forEach(function (p, i) {
      chain = chain.then(function () {
        if (btn) btn.textContent = '正在绑定 ' + (i + 1) + ' / ' + picks.length + '…';
        return cfg.api('/api/characters/' + encodeURIComponent(p.c.id) + '/bind', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId: p.m.id })
        }).then(function (res) {
          st.bindings[p.c.id] = (res && res.binding) || {
            modelId: p.m.id,
            modelName: p.m.name || '',
            boundAt: new Date().toISOString(),
            hasThumbnail: !!p.m.hasThumbnail,
            thumbVersion: p.m.thumbVersion || 0
          };
          if (st.modelViewer && st.modelViewer.charId === p.c.id) closeModelViewer();
          done++;
        }).catch(function (e) {
          failed.push('「' + (p.c.cnName || p.c.name) + '」' + (e && e.message ? e.message : String(e)));
        });
      });
    });
    chain.then(function () {
      handle.setBusy(false);
      if (done) {
        updateNodeBindingsAll();
        updateHud();
        st.detailSig = '';
        if (st.active && st.selected) renderDetail();
      }
      if (state.closed) return;
      var successText = '已为 ' + done + ' 位人物绑定模型';
      if (!failed.length) {
        handle.close();
        cfg.toast(successText);
        return;
      }
      // 部分失败：按最新绑定重建候选（已成功的组合不再出现），保留失败原因。
      state.groups = buildBatchBindGroups();
      state.byCid = {};
      state.groups.forEach(function (g) { state.byCid[g.c.id] = g; });
      if (!state.groups.length) {
        handle.close();
        cfg.toast(successText + '，' + failed.length + ' 位绑定失败');
        return;
      }
      renderBatchBindBoard(state);
      updateBatchBindFooter(state);
      if (cfg.setModalError) cfg.setModalError(successText + '，' + failed.length + ' 位绑定失败：' + failed.join('；'));
      if (done) cfg.toast(successText);
    });
  }

  function openBatchBind() {
    var models = (cfg.getModels && cfg.getModels()) || [];
    if (!models.length) {
      cfg.toast('模型库还是空的：可以先导入模型，或把模型文件直接拖到人物节点');
      return;
    }
    if (!st.chars.length) {
      cfg.toast('人物关系数据还在加载，请稍后再试');
      return;
    }
    var groups = buildBatchBindGroups();
    var state = { board: null, groups: groups, byCid: {}, closed: false };
    groups.forEach(function (g) { state.byCid[g.c.id] = g; });
    var picked = batchBindCheckedCount(groups);
    var buttons = groups.length
      ? [
          { label: '取消', kind: 'ghost', onClick: function (h) { h.close(); } },
          {
            label: picked > 0 ? '确认绑定（' + picked + ' 位）' : '确认绑定', kind: 'primary', id: 'bbConfirm',
            onClick: function (h) { applyBatchBind(state, h); }
          }
        ]
      : [{ label: '关闭', kind: 'primary', onClick: function (h) { h.close(); } }];
    var modal = cfg.openModal({
      title: '批量绑定模型',
      modalClass: 'bb-modal',
      buildBody: function (body) {
        body.innerHTML = '<div class="bb-board" id="batchBindBoard"></div>';
        state.board = body.querySelector('#batchBindBoard');
        bindBatchBindBoard(state);
        renderBatchBindBoard(state);
      },
      buttons: buttons,
      onClose: function () { state.closed = true; }
    });
    updateBatchBindFooter(state);
    return modal;
  }

  // ----------------------------------------------------------- search ----

  function computeMatches(q) {
    var term = String(q || '').trim().toLowerCase();
    if (!term) return [];
    var scored = [];
    st.chars.forEach(function (c) {
      var f = st.factionById[c.factionId];
      var sq = st.squadById[c.squadId];
      var name = String(c.name || '').toLowerCase();
      var cn = String(c.cnName || '').toLowerCase();
      var title = String(c.title || '').toLowerCase();
      var faction = String(f ? f.name : '').toLowerCase();
      var squad = String(sq ? sq.name : '').toLowerCase();
      var id = String(c.id || '').toLowerCase();
      var score = 0;
      if (name === term || cn === term) score = 120;
      else if (name.indexOf(term) === 0 || cn.indexOf(term) === 0) score = 95;
      else if (name.indexOf(term) >= 0 || cn.indexOf(term) >= 0) score = 78;
      else if (title.indexOf(term) >= 0) score = 58;
      else if (squad.indexOf(term) >= 0) score = 46;
      else if (faction.indexOf(term) >= 0) score = 38;
      else if (id.indexOf(term) >= 0) score = 30;
      if (score > 0) scored.push({ c: c, score: score, f: f, sq: sq });
    });
    scored.sort(function (a, b) {
      return b.score - a.score || String(a.c.name).localeCompare(String(b.c.name));
    });
    return scored.slice(0, 8).map(function (x) { return x.c; });
  }

  function getQuery() { return st.query; }

  function setQuery(q) {
    st.query = String(q == null ? '' : q);
    refreshSearchUI(false);
    saveStateSoon();
  }

  function refreshSearchUI(force) {
    if (!st.built) return;
    var stage = $('graphStage');
    var q = st.query.trim();
    st.matches = computeMatches(q);
    st.matchHit = {};
    st.matches.forEach(function (c) { st.matchHit[c.id] = true; });
    if (stage) stage.classList.toggle('has-query', !!q);
    Object.keys(st.nodeEls).forEach(function (id) {
      var el = st.nodeEls[id];
      el.classList.toggle('search-hit', !!q && !!st.matchHit[id]);
      el.classList.toggle('search-miss', !!q && !st.matchHit[id]);
    });
    if (st.searchKb >= st.matches.length) st.searchKb = -1;
    renderSearchResults();
  }

  function renderSearchResults() {
    var box = $('graphSearchResults');
    if (!box) return;
    var q = st.query.trim();
    if (!st.active || !q) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.innerHTML = '';
    if (!st.matches.length) {
      var emp = document.createElement('div');
      emp.className = 'sr-empty';
      emp.textContent = '没有匹配的人物、势力或小队';
      box.appendChild(emp);
      box.hidden = false;
      return;
    }
    var head = document.createElement('div');
    head.className = 'sr-head';
    head.innerHTML = '<span>匹配 ' + st.matches.length + ' 项</span><span>Enter 定位 · Esc 关闭</span>';
    box.appendChild(head);
    st.matches.forEach(function (c, idx) {
      var f = st.factionById[c.factionId];
      var sq = st.squadById[c.squadId];
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'sr-item' + (idx === st.searchKb ? ' kb' : '');
      item.setAttribute('data-id', c.id);
      item.innerHTML = avatarBox(c, 'sr-av') +
        '<div class="sr-txt"><div class="sr-name">' + esc(c.cnName || c.name) + '<small>' + esc(c.name) + '</small></div>' +
        '<div class="sr-sub">' + esc(f ? f.name : '') + (sq ? ' · ' + sq.name : '') + '</div></div>';
      item.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      item.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        chooseSearchResult(c.id);
      });
      box.appendChild(item);
    });
    box.hidden = false;
  }

  function hideSearchResults() {
    var box = $('graphSearchResults');
    if (box) box.hidden = true;
  }

  function chooseSearchResult(id) {
    if (!st.byId[id]) return;
    st.searchKb = -1;
    var searchEl = $('search');
    st.query = '';
    if (searchEl) searchEl.value = '';
    refreshSearchUI(false);
    saveStateSoon();
    hideSearchResults();
    selectCharacter(id, { zoom: true });
    if (searchEl) searchEl.blur();
  }

  function bindStaticEvents() {
    var vp = $('graphViewport');
    if (!vp) return;

    vp.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      if (e.target && e.target.closest &&
        e.target.closest('.graph-model,.graph-detail,.graph-zoom,.graph-hud,.graph-drop-hint,.graph-minimap,.g-node,.g-faction-label,.g-squad-label,.g-rel-label,button,a,input')) return;
      var fid = e.target && e.target.getAttribute ? e.target.getAttribute('data-fid') : null;
      st.drag = { px: e.clientX, py: e.clientY, vx: st.view.x, vy: st.view.y, moved: false, fid: fid };
      try { vp.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      vp.classList.add('dragging');
    });
    vp.addEventListener('pointermove', function (e) {
      var d = st.drag;
      if (!d) return;
      var dx = e.clientX - d.px, dy = e.clientY - d.py;
      if (!d.moved && (dx * dx + dy * dy) < 16) return;
      if (!d.moved) { d.moved = true; cancelAnim(); }
      st.view.x = d.vx + dx;
      st.view.y = d.vy + dy;
      applyView();
    });
    function endDrag(e) {
      var d = st.drag;
      if (!d) return;
      st.drag = null;
      vp.classList.remove('dragging');
      try { vp.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (!d.moved) {
        if (d.fid) focusFaction(d.fid);
        else selectNone();
      }
      saveStateSoon();
    }
    vp.addEventListener('pointerup', endDrag);
    vp.addEventListener('pointercancel', function () {
      st.drag = null;
      vp.classList.remove('dragging');
    });

    vp.addEventListener('wheel', function (e) {
      // 侧边栏（人物卡）内滚轮只滚动内容，不缩放关系图
      var t = e.target;
      if (t && t.closest && t.closest('#graphDetail,#graphModel,.graph-minimap')) return;
      e.preventDefault();
      var rect = vp.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 32;
      else if (e.deltaMode === 2) dy *= 360;
      var factor = Math.exp(-dy * 0.0013);
      factor = Math.max(0.65, Math.min(1.55, factor));
      zoomAt(mx, my, factor);
    }, { passive: false });

    $('gzIn').addEventListener('click', function () {
      var vpS = viewportSize();
      zoomAt(vpS.w / 2, vpS.h / 2, 1.22);
    });
    $('gzOut').addEventListener('click', function () {
      var vpS = viewportSize();
      zoomAt(vpS.w / 2, vpS.h / 2, 0.82);
    });
    $('gzFit').addEventListener('click', function () { fitAll(true); });
    $('gzFocus').addEventListener('click', function () {
      if (st.selected) focusNeighborhood(st.selected);
    });

    // 小地图：点击或拖动把主画布视口中心移到对应位置。
    var mini = $('graphMinimap');
    if (mini) {
      var miniDragId = null;
      function minimapWorld(e) {
        var svg = $('graphMinimapSvg');
        if (!svg || !st.layout) return null;
        var r = svg.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return null;
        var W = st.layout.width, H = st.layout.height;
        var k = Math.min(r.width / W, r.height / H);
        var ox = (r.width - W * k) / 2, oy = (r.height - H * k) / 2;
        var x = (e.clientX - r.left - ox) / k;
        var y = (e.clientY - r.top - oy) / k;
        return { x: Math.max(0, Math.min(W, x)), y: Math.max(0, Math.min(H, y)) };
      }
      function jumpMini(e) {
        var pt = minimapWorld(e);
        if (!pt) return false;
        var vpS = viewportSize();
        if (!(vpS.w > 40 && vpS.h > 40)) return false;
        cancelAnim();
        st.view.x = vpS.w / 2 - pt.x * st.view.scale;
        st.view.y = vpS.h / 2 - pt.y * st.view.scale;
        applyView();
        return true;
      }
      mini.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (!jumpMini(e)) return;
        miniDragId = e.pointerId;
        mini.classList.add('dragging');
        try { mini.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      });
      mini.addEventListener('pointermove', function (e) {
        if (miniDragId !== e.pointerId) return;
        jumpMini(e);
      });
      function endMiniDrag(e) {
        if (miniDragId !== e.pointerId) return;
        miniDragId = null;
        mini.classList.remove('dragging');
        try { mini.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        saveStateSoon();
      }
      mini.addEventListener('pointerup', endMiniDrag);
      mini.addEventListener('pointercancel', endMiniDrag);
      mini.addEventListener('wheel', function (e) { e.preventDefault(); e.stopPropagation(); }, { passive: false });
    }

    var cardsExportBtn = $('cardsExportBtn');
    if (cardsExportBtn) cardsExportBtn.addEventListener('click', openCardsExport);
    var cardsImportBtn = $('cardsImportBtn');
    if (cardsImportBtn) cardsImportBtn.addEventListener('click', openCardsImport);
    var rarityBoardBtn = $('rarityBoardBtn');
    if (rarityBoardBtn) rarityBoardBtn.addEventListener('click', openRarityBoard);
    var batchBindBtn = $('batchBindBtn');
    if (batchBindBtn) batchBindBtn.addEventListener('click', openBatchBind);
    var searchEl = $('search');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        if (!st.active) return;
        setQuery(this.value || '');
      });
      searchEl.addEventListener('keydown', function (e) {
        if (!st.active || !st.query.trim()) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          var pick = st.matches[st.searchKb] || st.matches[0];
          if (pick) chooseSearchResult(pick.id);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (st.matches.length) {
            st.searchKb = (st.searchKb + 1) % st.matches.length;
            renderSearchResults();
          }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (st.matches.length) {
            st.searchKb = st.searchKb <= 0 ? st.matches.length - 1 : st.searchKb - 1;
            renderSearchResults();
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          hideSearchResults();
          searchEl.blur();
        }
      });
    }
    document.addEventListener('mousedown', function (e) {
      if (!st.active) return;
      var box = $('graphSearchResults');
      if (box && !box.hidden) {
        var t = e.target;
        if (!(t && t.closest && t.closest('.search'))) hideSearchResults();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(function () {
        if (!st.active || !st.loaded) return;
        if (!st.viewReady) pumpView();
        else updateMinimapView();
      });
      ro.observe(vp);
    }
    window.addEventListener('resize', function () {
      if (!st.active) return;
      if (!st.viewReady) pumpView();
      if (st.modelViewer) syncModelResizeGrip();
    });

    // 嵌入的模型查看页按 Esc 时只关闭左侧卡片，不导航整个关系网页面。
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin) return;
      if (!e.data || e.data.type !== 'mb-close-model-viewer') return;
      var frame = $('gmFrame');
      if (frame && e.source === frame.contentWindow) closeModelViewer();
    });
    window.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !st.modelViewer || !st.active) return;
      var mask = $('modalMask');
      if (mask && !mask.hidden) return;
      var t = e.target;
      if (t && t.tagName && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
      closeModelViewer();
    });
    window.addEventListener('pagehide', function () { if (st.loaded && st.built) flushState(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && st.loaded && st.built) flushState();
    });
  }

  // ------------------------------------------------------- external API --

  function show() {
    st.active = true;
    var gv = $('graphView');
    if (gv) gv.hidden = false;
    if (!st.loaded) {
      showEmpty('<b>正在读取人物关系…</b>');
      if (!st.loading) loadGraph();
    } else {
      hideEmpty();
      refreshBindings();
      refreshSearchUI(true);
      pumpView();
      if (st.selected) { applySelectionUI(); renderDetail(); }
      updateZoomButtons();
    }
  }

  function hide() {
    st.active = false;
    cancelAnim();
    if (st.modelViewer) closeModelViewer();
    hideSearchResults();
    setDropHover(null);
    flushState();
  }

  function markPendingImport(characterId, job) {
    if (job) {
      var exists = false;
      for (var i = 0; i < st.jobs.length; i++) if (st.jobs[i].id === job.id) { exists = true; break; }
      if (!exists) {
        st.jobs = [job].concat(st.jobs);
        if (st.selected === characterId) { st.detailSig = ''; renderDetail(); }
      }
    }
  }

  function onModels(models) {
    st.models = (models || []).slice();
    if (st.modelViewer && !st.models.some(function (m) { return m && m.id === st.modelViewer.modelId; })) {
      closeModelViewer();
    }
    if (st.active && st.selected) {
      st.detailSig = '';
      renderDetail();
    }
  }

  function onJobs(jobs) {
    st.jobs = jobs || [];
    var bindingChanged = false;
    st.jobs.forEach(function (j) {
      if (j.bindCharacter && j.modelId && (j.status === 'thumbnail' || j.status === 'ready')) {
        var prev = st.bindings[j.bindCharacter];
        if (!prev || prev.modelId !== j.modelId) {
          st.bindings[j.bindCharacter] = {
            modelId: j.modelId,
            modelName: j.modelName || '',
            boundAt: new Date().toISOString(),
            hasThumbnail: false,
            thumbVersion: 0
          };
          bindingChanged = true;
        }
      }
    });
    if (bindingChanged) {
      updateNodeBindingsAll();
      updateHud();
    }
    var needRefresh = false;
    st.jobs.forEach(function (j) {
      if (!j.bindCharacter) return;
      if (j.status === 'ready') {
        if (!st.jobReadySeen[j.id]) { st.jobReadySeen[j.id] = true; needRefresh = true; }
      } else {
        st.jobReadySeen[j.id] = false;
      }
    });
    if (needRefresh) scheduleBindingsRefresh();
    if (st.active && st.selected) {
      if (detailSignature(st.selected) !== st.detailSig) renderDetail();
    }
  }

  function nodeIdAtPoint(clientX, clientY) {
    if (!st.active) return null;
    if (typeof document.elementFromPoint !== 'function') return null;
    var el = document.elementFromPoint(clientX, clientY);
    var node = el && el.closest ? el.closest('.g-node') : null;
    return node ? node.getAttribute('data-id') : null;
  }

  function setDropHover(id) {
    if (st.dropHover === id) return;
    if (st.dropHover && st.nodeEls[st.dropHover]) st.nodeEls[st.dropHover].classList.remove('drop-target');
    st.dropHover = id || null;
    var hint = $('graphDropHint');
    if (st.dropHover && st.nodeEls[st.dropHover] && st.byId[st.dropHover]) {
      st.nodeEls[st.dropHover].classList.add('drop-target');
      if (hint) {
        hint.textContent = '松开将模型导入并绑定到「' + (st.byId[st.dropHover].cnName || st.byId[st.dropHover].name) + '」，或拖入图片设为头像';
        hint.hidden = false;
      }
    } else {
      st.dropHover = null;
      if (hint) hint.hidden = true;
    }
  }

  function refreshBindingsNow() {
    if (!st.loaded) return;
    refreshBindings();
  }

  window.MBGraph = {
    init: init,
    show: show,
    hide: hide,
    count: function () { return st.chars.length; },
    getQuery: getQuery,
    setQuery: setQuery,
    onModels: onModels,
    onJobs: onJobs,
    refreshBindings: refreshBindingsNow,
    nodeIdAtPoint: nodeIdAtPoint,
    setDropHover: setDropHover,
    uploadAvatarFile: uploadAvatarFile,
    selectById: function (id) { if (st.byId[id]) selectCharacter(id, { zoom: true }); },
    markPendingImport: markPendingImport
  };
})();
