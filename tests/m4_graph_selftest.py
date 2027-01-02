"""M4 人物关系网自测：数据集、浏览交互、搜索、模型绑定 / 拖入导入绑定、查看页往返与回归。

用法：python tests/m4_graph_selftest.py [--shot-dir docs] [--keep]
"""
import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from m2_ui_selftest import WS, wait_for, make_cube_glb, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9357


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot-dir", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_m4_graph_")
    os.makedirs(work, exist_ok=True)
    data_dir = os.path.join(work, "data")
    env = os.environ.copy()
    env["MODELBROWSER_SETTINGS"] = os.path.join(work, "settings.json")
    app = subprocess.Popen([exe, "--data=" + data_dir], cwd=pub, env=env)
    chrome = None
    try:
        log = os.path.join(data_dir, "logs", "shell.log")

        def shell_text():
            if not os.path.isfile(log):
                return ""
            with open(log, encoding="utf-8-sig", errors="replace") as f:
                return f.read()

        def port_ready():
            t = shell_text()
            m = re.search(r"baseUrl=http://127\.0\.0\.1:(\d+)/", t)
            if not m or "WEB_READY" not in t:
                return None
            return int(m.group(1))

        port = wait_for(port_ready, 45, "app server")
        base = "http://127.0.0.1:%d" % port
        html = OPENER.open(base + "/", timeout=10).read().decode("utf-8", "replace")
        token = re.search(r'window\.__MB_TOKEN__="([0-9a-f]+)"', html).group(1)

        def http_json(path, method="GET", body=None, token_ok=True):
            headers = {}
            if token_ok:
                headers["X-MB-Token"] = token
            data = None
            if body is not None:
                headers["Content-Type"] = "application/json"
                data = json.dumps(body).encode("utf-8")
            req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
            try:
                with OPENER.open(req, timeout=15) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except Exception:
                    return e.code, {"raw": raw}

        # -------------------------------------------------- 后端 / 数据集 --
        st, _ = http_json("/api/graph", token_ok=False)
        assert st == 401, "graph API must require token"
        st, graph = http_json("/api/graph")
        assert st == 200, st
        chars = graph["characters"]
        factions = graph["factions"]
        squads = graph["squads"]
        edges = graph["edges"]
        assert len(chars) == 191 and len(factions) == 14 and len(squads) == 38 and len(edges) == 386, (
            len(chars), len(factions), len(squads), len(edges))
        assert sum(len(e["labels"]) for e in edges) == 772
        assert all(r.get("targetId") for c in chars for r in c["relations"]), "all relations resolved"
        assert len({c["id"] for c in chars}) == 191
        assert len({c["name"] for c in chars}) == 191
        avatars = [c for c in chars if c.get("avatar")]
        assert len(avatars) == 191, len(avatars)
        for c in avatars:
            p = os.path.join(ROOT, "publish", "web", "graph", c["avatar"].replace("/", os.sep))
            assert os.path.isfile(p), p
        aaelia = next(c for c in chars if c["name"] == "aaelia")
        assert aaelia["cnName"] == "阿埃莉亚" and aaelia["title"] == "白茶花"
        assert any(r["target"] == "anaya" and r["label"] == "店长" for r in aaelia["relations"])
        assert graph.get("bindings") == {}
        # 六边形蜂窝：每个人物占唯一格子，小队 / 势力格子连通，势力之间至少隔一格；
        # 同一势力的不同小队整体略微推开一条窄缝（小队内部仍严格贴边对齐网格）。
        layout = graph["layout"]
        R, H = layout["hexR"], layout["hexH"]
        assert R >= 90 and abs(H - R * 3 ** 0.5) < 0.2, layout
        cells = {}
        for c in chars:
            k = (c["q"], c["r"])
            assert k not in cells, ("duplicate hex cell", k, c["name"], cells[k]["name"])
            cells[k] = c
        # 每个小队内部共用一个网格偏移（整支小队为刚性平移）。
        for s_obj in squads:
            mine = [c for c in chars if c["squadId"] == s_obj["id"]]
            xs_shift = [round(c["x"] - 1.5 * R * c["q"], 1) for c in mine]
            ys_shift = [round(c["y"] - H * (c["r"] + c["q"] / 2), 1) for c in mine]
            assert max(xs_shift) - min(xs_shift) < 0.3 and max(ys_shift) - min(ys_shift) < 0.3, (
                "squad hex grid alignment", s_obj["name"])
        NB = [(1, 0), (0, 1), (-1, 1), (-1, 0), (0, -1), (1, -1)]

        def connected(keys):
            keys = set(keys)
            start = next(iter(keys))
            seen = {start}
            stack = [start]
            while stack:
                q, r = stack.pop()
                for dq, dr in NB:
                    nb = (q + dq, r + dr)
                    if nb in keys and nb not in seen:
                        seen.add(nb)
                        stack.append(nb)
            return len(seen) == len(keys)

        for s_obj in squads:
            ks = [(c["q"], c["r"]) for c in chars if c["squadId"] == s_obj["id"]]
            assert len(ks) == s_obj["characterCount"] and connected(ks), s_obj["name"]
        for f_obj in factions:
            ks = [(c["q"], c["r"]) for c in chars if c["factionId"] == f_obj["id"]]
            assert len(ks) == f_obj["characterCount"] and connected(ks), f_obj["name"]
        faction_of = {(c["q"], c["r"]): c["factionId"] for c in chars}
        for (q, r), fid in faction_of.items():
            for dq, dr in NB:
                nb = faction_of.get((q + dq, r + dr))
                assert nb is None or nb == fid, ("factions touch without gap", (q, r), fid, nb)
        # 相邻格子：小队内部中心距等于贴边距离 √3R；同势力不同小队被推开一条窄缝；跨势力不相邻。
        squad_gaps = []
        for c in chars:
            for dq, dr in NB:
                nb = cells.get((c["q"] + dq, c["r"] + dr))
                if nb is None:
                    continue
                dist = ((nb["x"] - c["x"]) ** 2 + (nb["y"] - c["y"]) ** 2) ** 0.5
                if nb["squadId"] == c["squadId"]:
                    assert abs(dist - H) < 0.5, ("squad cells must stay edge to edge", c["id"], nb["id"], dist)
                elif nb["factionId"] == c["factionId"]:
                    squad_gaps.append(dist - H)
        assert squad_gaps and min(squad_gaps) > 5, ("squads not visually separated", min(squad_gaps) if squad_gaps else None)
        assert max(squad_gaps) < 25, ("squad gap too large", max(squad_gaps))
        # 排布多样：同人数的小队与同人数的大势力都不再共用一种蜂窝形状。
        def normalized_shape(members):
            mq = min(c["q"] for c in members)
            mr = min(c["r"] for c in members)
            return tuple(sorted((c["q"] - mq, c["r"] - mr) for c in members))
        shapes_by_size = {}
        for s_obj in squads:
            mine = [c for c in chars if c["squadId"] == s_obj["id"]]
            shapes_by_size.setdefault(len(mine), set()).add(normalized_shape(mine))
        assert len(shapes_by_size[5]) >= 8, ("five-member squads should not all share one shape", len(shapes_by_size[5]))
        big_faction_shapes = {normalized_shape([c for c in chars if c["factionId"] == f_obj["id"]])
                              for f_obj in factions if f_obj["characterCount"] == 20}
        assert len(big_faction_shapes) >= 3, ("large factions should not all share one outline", len(big_faction_shapes))
        print("PASS  hex honeycomb: 191 unique cells, squads contiguous with a narrow visual gap between squads, a cell ring separates factions")
        print("PASS  graph dataset: 191 characters / 14 factions / 38 squads / 386 edges / 772 relation labels / 191 avatars")

        st, body = http_json("/api/characters/NOPE/bind", "POST", {"modelId": "20260101-000000-aaaa"})
        assert st == 404, (st, body)
        st, body = http_json("/api/characters/ARC-10-001/bind", "POST", {})
        assert st == 400, (st, body)
        st, body = http_json("/api/characters/ARC-10-001/bind", "POST", {"modelId": "20260101-000000-aaaa"})
        assert st == 404, (st, body)
        st, body = http_json("/api/import/paths", "POST", {"paths": [exe], "bindCharacter": "NOPE"})
        assert st == 400, (st, body)
        print("PASS  graph bind / import validation errors -> 400/404")

        # ------------------------------------------------------------ UI --
        prof = os.path.join(work, "chrome-prof")
        chrome = subprocess.Popen([
            CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
            "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
            "--force-device-scale-factor=1", "--no-first-run", "--no-default-browser-check",
            "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
            "--window-size=1440,900", base + "/",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def page_ws():
            data = json.loads(OPENER.open("http://127.0.0.1:%d/json" % DEBUG_PORT, timeout=5).read())
            for t in data:
                if t.get("type") == "page":
                    return t["webSocketDebuggerUrl"]
            return None

        ws = WS(wait_for(page_ws, 30, "chrome page target"))
        ws.call("Page.enable")
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False})

        def shot(name):
            if not args.shot_dir:
                return
            os.makedirs(args.shot_dir, exist_ok=True)
            data = ws.call("Page.captureScreenshot", {"format": "png"})
            path = os.path.join(args.shot_dir, name)
            with open(path, "wb") as f:
                f.write(base64.b64decode(data["data"]))
            print("shot", path)

        stub = """
window.chrome = window.chrome || {};
window.chrome.webview = {
  _listeners: [], _sent: [],
  addEventListener: function (t, fn) { if (t === 'message') this._listeners.push(fn); },
  postMessage: function (m) { this._sent.push(m); },
  postMessageWithAdditionalObjects: function (m, objs) { this._sent.push({ msg: m, files: objs }); },
  _emit: function (m) { this._listeners.forEach(function (fn) { fn({ data: m }); }); }
};
window.__errs = [];
window.addEventListener('error', function (e) { window.__errs.push(String(e.message) + ' @ ' + e.filename + ':' + e.lineno); });
"""
        ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": stub})
        ws.call("Page.reload", {"ignoreCache": True})
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length >= 3"), 20, "library tabs")
        tabs_order = ws.ev("Array.prototype.map.call(document.querySelectorAll('#libTabs button'), function(b){return b.getAttribute('data-tab');})")
        assert tabs_order == ["characters", "models", "motions", "poses"], tabs_order
        assert ws.ev("document.querySelector('#libTabs button.on').getAttribute('data-tab')") == "characters", "程序启动默认应打开人物页签"
        assert ws.ev("document.getElementById('libTitle').textContent") == "人物关系网", "启动标题应为人物关系网"
        wait_for(lambda: ws.ev("document.getElementById('tabCharCount').textContent === '191'"), 15, "graph loaded")
        assert ws.ev("window.chrome.webview._sent.some(function(m){return m && m.type === 'ready';})"), "bridge ready sent"

        ws.ev("document.querySelector('#libTabs button[data-tab=\"characters\"]').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphView').hidden && document.querySelectorAll('.g-node').length === 191"), 15, "graph visible")
        counts = ws.ev("({hex: document.querySelectorAll('.g-hex-cell').length, fg: document.querySelectorAll('.g-faction-cells').length, sb: document.querySelectorAll('.g-squad-boundary').length, fb: document.querySelectorAll('.g-faction-boundary').length, e: document.querySelectorAll('#graphEdges line').length, fl: document.querySelectorAll('.g-faction-label').length, sl: document.querySelectorAll('.g-squad-label').length, img: document.querySelectorAll('.g-node-photo img').length, ph: document.querySelectorAll('.g-node-photo.noimg').length})")
        assert counts == {"hex": 191, "fg": 14, "sb": 38, "fb": 14, "e": 0, "fl": 14, "sl": 38, "img": 191, "ph": 0}, counts
        assert ws.ev("document.getElementById('graphStage').dataset.lod") == "far", "overview starts at far LOD"
        assert ws.ev("document.body.classList.contains('characters-mode')")
        assert ws.ev("document.querySelector('#sourceFilter').offsetParent === null"), "source filter hidden in graph mode"
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        wait_for(lambda: ws.ev("Array.prototype.every.call(document.querySelectorAll('.g-node-photo img'), function(i){return i.complete && i.naturalWidth > 0;})"), 15, "avatars loaded")
        shot("m4-overview.png")
        print("PASS  graph view renders 191 hex cells / 191 nodes / 14 factions / 38 squads and hides every relation line before selection, overview LOD")

        # 势力聚焦 -> 近景
        ws.ev("document.querySelector('.g-faction-label[data-fid=\"F01\"]').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('graphStage').dataset.lod === 'near'"), 5, "faction zoom")
        time.sleep(0.45)
        assert "translate(" in ws.ev("document.getElementById('graphStage').style.transform")
        shot("m4-faction.png")
        ws.ev("document.getElementById('gzFit').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('graphStage').dataset.lod === 'far'"), 5, "fit all")
        print("PASS  faction click zooms in (near LOD) and 适应 returns to overview")

        # 搜索并定位 aaelia
        ws.ev("(function(){var s=document.getElementById('search'); s.value='aaelia'; s.dispatchEvent(new Event('input',{bubbles:true}));})()")
        wait_for(lambda: ws.ev("!document.getElementById('graphSearchResults').hidden && document.querySelectorAll('#graphSearchResults .sr-item').length >= 1"), 5, "search results")
        first = ws.ev("document.querySelector('#graphSearchResults .sr-item .sr-name').textContent")
        assert "阿埃莉亚" in first and "aaelia" in first, first
        assert ws.ev("document.querySelectorAll('.g-node.search-miss').length") == 190
        ws.ev("document.querySelector('#graphSearchResults .sr-item').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphDetail').hidden && document.querySelector('.g-node.sel') && document.querySelector('.g-node.sel').getAttribute('data-id') === 'ARC-10-001'"), 5, "aaelia selected")
        wait_for(lambda: ws.ev("document.getElementById('graphStage').dataset.lod === 'near'"), 5, "selection zoom")
        time.sleep(0.4)
        rels = ws.ev("Array.prototype.map.call(document.querySelectorAll('.g-rel-label'), function(e){return e.textContent;})")
        assert rels == ["店长", "情报线人", "同僚", "茶室保镖", "技术员"], rels
        line_info = ws.ev("({main: document.querySelectorAll('#graphEdges .edge-main').length, glow: document.querySelectorAll('#graphEdges .edge-glow').length, total: document.querySelectorAll('#graphEdges line').length, layers: document.querySelectorAll('#graphEdges > g').length})")
        assert line_info == {"main": 5, "glow": 5, "total": 10, "layers": 1}, line_info
        labels = ws.ev("Array.prototype.map.call(document.querySelectorAll('.g-node.nbr'), function(e){return e.getAttribute('data-id');}).sort()")
        detail_text = ws.ev("document.getElementById('graphDetail').innerText")
        assert "阿埃莉亚" in detail_text and "白茶花" in detail_text and "尚未绑定模型" in detail_text
        assert "星火茶室·下城区情报互助组" in detail_text
        # 人物卡直接显示在侧边栏；人际关系合并进人物卡的「关系网」（位于机密附录页签）
        assert ws.ev("document.querySelectorAll('#graphDetail .gd-tab').length") == 3
        ws.ev("document.querySelectorAll('#graphDetail .gd-tab')[1].click(); true")
        wait_for(lambda: ws.ev("!!document.querySelector('#graphDetail .gd-row-rel .gd-rel-item')"), 5, "relations merged into card")
        rel_text = ws.ev("document.querySelector('#graphDetail .gd-row-rel').innerText")
        assert "店长" in rel_text and "阿娜雅" in rel_text, rel_text
        assert ws.ev("document.querySelectorAll('#graphDetail .gd-row-rel .gd-rel-item').length") == 5
        assert len(labels) == 5, labels
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("m4-selected.png")
        print("PASS  search + select aaelia: 5 relation lines labelled 店长/情报线人/同僚/茶室保镖/技术员 centered on current character")

        # 取消选中后关系线与标签全部隐藏；再次选中只恢复该人物自己的关系线
        ws.ev("""
            (function () {
              var vp = document.getElementById('graphViewport');
              var o = {bubbles: true, cancelable: true, button: 0, clientX: 6, clientY: 6, pointerId: 1};
              vp.dispatchEvent(new PointerEvent('pointerdown', o));
              vp.dispatchEvent(new PointerEvent('pointerup', o));
              return true;
            })()
        """)
        wait_for(lambda: ws.ev("!document.querySelector('.g-node.sel') && document.querySelectorAll('#graphEdges line').length === 0 && document.querySelectorAll('.g-rel-label').length === 0"), 5, "deselect hides relation lines")
        assert ws.ev("document.querySelectorAll('#graphEdges > g').length") == 1
        ws.ev("window.MBGraph.selectById('ARC-10-001'); true")
        wait_for(lambda: ws.ev("!!document.querySelector('.g-node.sel') && document.querySelectorAll('#graphEdges .edge-main').length === 5"), 5, "reselect restores her relation lines")
        assert ws.ev("document.querySelectorAll('#graphEdges line').length") == 10
        assert ws.ev("document.querySelectorAll('.g-rel-label').length") == 5
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  deselecting hides every relation line; re-selecting aaelia restores only her 5 lines")

        # 绑定已有模型
        cube_a = os.path.join(work, "Cube A.glb")
        with open(cube_a, "wb") as f:
            f.write(make_cube_glb(size=0.5, color=(0.36, 0.56, 0.92, 1.0)))
        st, imp = http_json("/api/import/paths", "POST", {"paths": [cube_a]})
        assert st == 200 and len(imp["jobs"]) == 1
        model_a = wait_for(lambda: next((m for m in http_json("/api/models")[1]["items"] if m["name"] == "Cube A"), None), 30, "cube A imported")
        wait_for(lambda: ws.ev("document.getElementById('tabModelCount').textContent === '1'"), 10, "library UI picked up imported model")
        ws.ev("document.getElementById('gdPickBind').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.querySelectorAll('#modalBody .mp-item').length === 1"), 5, "model picker")
        ws.ev("document.querySelector('#modalBody .mp-item').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden && document.getElementById('graphDetail').innerText.indexOf('已绑定') >= 0"), 5, "bind existing model")
        st, g2 = http_json("/api/graph")
        assert g2["bindings"].get("ARC-10-001", {}).get("modelId") == model_a["id"], g2["bindings"]
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').classList.contains('has-model')")
        assert "Cube A" in ws.ev("document.getElementById('graphDetail').innerText")
        assert "导入完成" not in ws.ev("document.getElementById('graphDetail').innerText")
        shot("m4-bound.png")
        print("PASS  picker binds an existing model; node badge + detail card show it")

        # 解除绑定
        ws.ev("document.getElementById('gdUnbind').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('graphDetail').innerText.indexOf('尚未绑定模型') >= 0"), 5, "unbind")
        assert http_json("/api/graph")[1].get("bindings") == {}
        assert not ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').classList.contains('has-model')")
        print("PASS  unbind clears binding + node badge")

        # 模拟从桌面拖入到当前节点：页面应把 dropFiles + bind 交给外壳；随后走外壳 paths 消息导入并自动绑定
        cube_b = os.path.join(work, "Cube Bind.glb")
        with open(cube_b, "wb") as f:
            f.write(make_cube_glb(size=0.62, color=(0.92, 0.52, 0.28, 1.0)))
        time.sleep(0.35)
        drop_info = ws.ev("""
(function(){
  var node = document.querySelector('.g-node[data-id="ARC-10-001"]');
  var r = node.getBoundingClientRect();
  var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  var dt = new DataTransfer();
  dt.items.add(new File([new Uint8Array([1,2,3])], 'Cube Bind.glb', {type: 'model/gltf-binary'}));
  var over = new DragEvent('dragover', {clientX: cx, clientY: cy, dataTransfer: dt, bubbles: true, cancelable: true});
  window.dispatchEvent(over);
  var hover = node.classList.contains('drop-target');
  var hint = !document.getElementById('graphDropHint').hidden;
  window.chrome.webview._sent.length = 0;
  var drop = new DragEvent('drop', {clientX: cx, clientY: cy, dataTransfer: dt, bubbles: true, cancelable: true});
  window.dispatchEvent(drop);
  var sent = window.chrome.webview._sent.filter(function(x){ return x && x.msg && x.msg.type === 'dropFiles'; })[0];
  return { hover: hover, hint: hint, bind: sent && sent.msg.bind, files: sent && sent.files ? sent.files.length : 0 };
})()
""")
        assert drop_info == {"hover": True, "hint": True, "bind": "ARC-10-001", "files": 1}, drop_info
        print("PASS  dropping a file on a node highlights it and asks shell to import with bind=ARC-10-001")

        items = [{"path": cube_b, "name": os.path.basename(cube_b), "isDir": False, "exists": True, "size": os.path.getsize(cube_b)}]
        ws.ev("window.chrome.webview._emit(%s); true" % json.dumps({"type": "paths", "source": "drop", "bind": "ARC-10-001", "items": items}))
        model_b = wait_for(lambda: next((m for m in http_json("/api/models")[1]["items"] if m["name"] == "Cube Bind"), None), 30, "cube B imported")
        wait_for(lambda: http_json("/api/graph")[1]["bindings"].get("ARC-10-001", {}).get("modelId") == model_b["id"], 10, "auto bound after import")
        wait_for(lambda: ws.ev("document.getElementById('graphDetail').innerText.indexOf('Cube Bind') >= 0"), 10, "bound detail updated")
        dtxt = ws.ev("document.getElementById('graphDetail').innerText")
        assert "已绑定" in dtxt and "未绑定" not in dtxt and "导入完成" not in dtxt
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').classList.contains('has-model')")
        assert ws.ev("document.getElementById('tabModelCount').textContent") == "2"
        assert ws.ev("document.querySelectorAll('.g-rel-label').length") == 5
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("m4-auto-bound.png")
        print("PASS  dropped model imports and auto-binds to the node; detail shows bound model")

        # 查看模型：在关系网左侧打开只读模型卡片，不离开人物关系网
        ws.ev("document.getElementById('gdOpenModel').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphModel').hidden && !!document.getElementById('gmFrame')"), 5, "model card opened")
        assert ws.ev("location.pathname") == "/", "viewing a model must not leave the character graph"
        wait_for(lambda: ws.ev("""
            (function () {
              var f = document.getElementById('gmFrame');
              return !!(f && f.contentWindow && f.contentDocument &&
                f.contentWindow.__MB_VIEWER_READY &&
                f.contentDocument.getElementById('hudName') &&
                f.contentDocument.getElementById('hudName').textContent === 'Cube Bind');
            })()
        """), 30, "embedded viewer ready")
        card_view = ws.ev("""
            (function () {
              var f = document.getElementById('gmFrame');
              var w = f.contentWindow, d = f.contentDocument;
              function shown(sel) {
                var e = d.querySelector(sel);
                if (!e) return false;
                var cs = w.getComputedStyle(e);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getClientRects().length > 0;
              }
              function disp(sel) {
                var e = d.querySelector(sel);
                return e ? w.getComputedStyle(e).display : '';
              }
              var lr = document.getElementById('graphModel').getBoundingClientRect();
              var rr = document.getElementById('graphDetail').getBoundingClientRect();
              return {
                src: f.getAttribute('src'),
                embed: d.body.classList.contains('embed'),
                name: d.getElementById('hudName').textContent,
                hudShown: shown('#hud'),
                backShown: shown('#backBtn'),
                modelSelShown: shown('#modelSel'),
                fpsShown: shown('#hudFps'),
                metaShown: shown('#hudMeta'),
                stateLabel: d.querySelector('#stateBar .sb-label').textContent,
                stateBarShown: shown('#stateBar'),
                stateBarTop: d.getElementById('stateBar').getBoundingClientRect().top,
                matDisplay: disp('#matPanel'),
                hintDisplay: disp('#hint'),
                dockShown: shown('#animBar'),
                motionTabShown: shown('#dockTabMotion'),
                poseTabShown: shown('#dockTabPose'),
                motionStripShown: shown('#abMotionStrip'),
                poseStripShown: shown('#abPoseStrip'),
                captureDisplay: disp('#abPoseCapture'),
                initialDisplay: disp('#abPoseDefault'),
                leftRight: [lr.left, lr.right],
                cardWidth: lr.width,
                detailLeft: rr.left,
                detailOpen: !document.getElementById('graphDetail').hidden,
                cardInsideGraph: document.getElementById('graphView').contains(document.getElementById('graphModel'))
              };
            })()
        """)
        assert card_view["src"].endswith("?embed=1"), card_view
        assert card_view["embed"] and card_view["name"] == "Cube Bind", card_view
        assert not card_view["hudShown"] and card_view["stateBarShown"] and card_view["stateBarTop"] <= 14, card_view
        assert abs(card_view["cardWidth"] - 465) <= 1.5, card_view
        assert not card_view["modelSelShown"] and not card_view["fpsShown"] and not card_view["metaShown"], card_view
        assert card_view["stateLabel"] == "状态", card_view
        assert card_view["matDisplay"] == "none" and card_view["hintDisplay"] == "none", card_view
        # 无骨骼的测试立方体不显示底部动作 / POSE 底栏；编辑类按钮同样隐藏。
        assert not card_view["dockShown"], card_view
        assert card_view["captureDisplay"] == "none" and card_view["initialDisplay"] == "none", card_view
        assert card_view["cardInsideGraph"] and card_view["detailOpen"] and card_view["leftRight"][1] <= card_view["detailLeft"], card_view
        shot("m4-model-card.png")
        print("PASS  查看模型 opens a narrower (465px) read-only card with name row hidden and state bar moved to the top; graph stays visible")

        # 卡片内 Esc 只关闭模型卡片，不导航也不关闭右侧人物卡
        ws.ev("""
            (function () {
              var f = document.getElementById('gmFrame');
              f.contentWindow.focus();
              f.contentWindow.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', bubbles: true}));
              return true;
            })()
        """)
        wait_for(lambda: ws.ev("document.getElementById('graphModel').hidden && !document.getElementById('gmFrame')"), 5, "model card closed by Escape")
        assert ws.ev("location.pathname") == "/"
        assert ws.ev("!document.getElementById('graphDetail').hidden && document.getElementById('graphDetail').innerText.indexOf('Cube Bind') >= 0")
        assert ws.ev("document.querySelector('#libTabs button[data-tab=\"characters\"]').classList.contains('on')")
        assert ws.ev("document.querySelectorAll('.g-rel-label').length") == 5
        print("PASS  Escape inside the embedded model closes only the left card; character detail and graph remain")

        # 切回模型页签：既有功能仍在
        ws.ev("document.querySelector('#libTabs button[data-tab=\"models\"]').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphView').hidden === false && document.querySelectorAll('#grid .card').length === 2"), 5, "model grid back")
        assert ws.ev("!document.body.classList.contains('characters-mode')")
        assert ws.ev("document.querySelector('#sourceFilter').offsetParent !== null")
        print("PASS  switching back to 模型 tab restores the existing card grid")

        # 同一 WebView 会话内刷新仍恢复刚才停留的页签；只有新启动且无保存状态时才回落到人物
        saved_ui = ws.ev("JSON.parse(sessionStorage.getItem('mb_lib_ui_v1') || 'null')")
        assert saved_ui and saved_ui.get("tab") == "models", saved_ui
        ws.call("Page.reload", {"ignoreCache": True})
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelector('#libTabs button.on') && document.querySelector('#libTabs button.on').getAttribute('data-tab') === 'models'"), 15, "saved session tab restored")
        wait_for(lambda: ws.ev("document.querySelectorAll('#grid .card').length === 2 && !document.getElementById('grid').hidden"), 10, "model grid restored after reload")
        print("PASS  same-session reload restores the saved 模型 tab; fresh launch still defaults to 人物")

    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("M4 GRAPH SELFTEST PASS")


if __name__ == "__main__":
    main()
