"""关系网小地图与视图记忆自测：小地图绘制 / 点击拖动跳转 / 状态落盘 / 刷新与重启恢复。

用法：python tests/graph_minimap_selftest.py [--shot-dir docs] [--keep]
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
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9371


def kill_tree(proc):
    if proc is not None:
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)


def wait_server(data_dir, offset=0, timeout=45):
    log = os.path.join(data_dir, "logs", "shell.log")
    end = time.time() + timeout
    while time.time() < end:
        if os.path.isfile(log):
            try:
                with open(log, "rb") as f:
                    f.seek(offset)
                    text = f.read().decode("utf-8", "replace")
            except OSError:
                text = ""
            m = re.findall(r"baseUrl=http://127\.0\.0\.1:(\d+)/", text)
            if m and "WEB_READY" in text:
                return int(m[-1])
        time.sleep(0.3)
    raise AssertionError("timeout waiting for app server")


def launch_chrome(base, prof):
    return subprocess.Popen([
        CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
        "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
        "--force-device-scale-factor=1", "--no-first-run", "--no-default-browser-check",
        "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
        "--window-size=1440,900", base + "/",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def open_page(base):
    def page_ws():
        data = json.loads(OPENER.open("http://127.0.0.1:%d/json" % DEBUG_PORT, timeout=5).read())
        for t in data:
            if t.get("type") == "page" and t.get("url", "").startswith(base):
                return t["webSocketDebuggerUrl"]
        return None

    ws = WS(wait_for(page_ws, 30, "chrome page target"))
    ws.call("Page.enable")
    ws.call("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False})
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
    wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length >= 4"), 20, "library tabs")
    wait_for(lambda: ws.ev("document.getElementById('tabCharCount').textContent === '191' && document.querySelectorAll('.g-node').length === 191"), 20, "graph loaded")
    wait_for(lambda: ws.ev("document.getElementById('graphStage').style.transform.indexOf('translate') === 0"), 10, "graph view applied")
    wait_for(lambda: ws.ev("!!document.getElementById('graphMinimapView') && document.getElementById('graphMinimapView').getAttribute('visibility') === 'visible'"), 10, "minimap drawn")
    return ws


def stage_view(ws):
    return ws.ev("""
        (function () {
          var t = document.getElementById('graphStage').style.transform;
          var m = /translate\\(([-\\d.]+)px,\\s*([-\\d.]+)px\\)\\s*scale\\(([-\\d.]+)\\)/.exec(t);
          var vp = document.getElementById('graphViewport');
          return { x: parseFloat(m[1]), y: parseFloat(m[2]), scale: parseFloat(m[3]), vw: vp.clientWidth, vh: vp.clientHeight };
        })()
    """)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot-dir", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_graph_minimap_")
    os.makedirs(work, exist_ok=True)
    data_dir = os.path.join(work, "data")
    settings = os.path.join(work, "settings.json")
    env = os.environ.copy()
    env["MODELBROWSER_SETTINGS"] = settings
    app = None
    chrome = None
    try:
        def start_app(offset):
            p = subprocess.Popen([exe, "--data=" + data_dir], cwd=pub, env=env)
            return p, wait_server(data_dir, offset)

        app, port = start_app(0)
        base = "http://127.0.0.1:%d" % port
        html = OPENER.open(base + "/", timeout=10).read().decode("utf-8", "replace")
        token = re.search(r'window\.__MB_TOKEN__="([0-9a-f]+)"', html).group(1)

        def http_json(path, method="GET", body=None, raw=None, token_ok=True):
            headers = {}
            if token_ok:
                headers["X-MB-Token"] = token
            data = None
            if body is not None:
                headers["Content-Type"] = "application/json"
                data = json.dumps(body).encode("utf-8")
            elif raw is not None:
                headers["Content-Type"] = "application/json"
                data = raw.encode("utf-8")
            req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
            try:
                with OPENER.open(req, timeout=15) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                txt = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(txt)
                except Exception:
                    return e.code, {"raw": txt}

        # -------------------------------------------------- 服务端状态接口 --
        st, _ = http_json("/api/graph/ui", token_ok=False)
        assert st == 401, st
        st, body = http_json("/api/graph/ui", "POST", raw="{bad")
        assert st == 400, (st, body)
        st, body = http_json("/api/graph/ui", "POST", {"selected": "ARC-10-001", "view": {"x": 0, "y": 0, "scale": 0}})
        assert st == 400, (st, body)
        st, body = http_json("/api/graph/ui", "POST", {
            "selected": "ARC-10-001", "query": "茶",
            "view": {"x": -120, "y": -60, "scale": 0.4}, "layoutWidth": 5228, "layoutHeight": 3552,
        })
        assert st == 200 and body["selected"] == "ARC-10-001" and body["query"] == "茶", (st, body)
        st, body = http_json("/api/graph/ui")
        assert st == 200 and body == {"selected": "ARC-10-001", "view": {"x": -120.0, "y": -60.0, "scale": 0.4},
                                      "query": "茶", "layoutWidth": 5228.0, "layoutHeight": 3552.0}, body
        st, graph = http_json("/api/graph")
        assert st == 200 and graph.get("ui", {}).get("selected") == "ARC-10-001", graph.get("ui")
        ui_path = os.path.join(data_dir, "characters", "ui.json")
        assert os.path.isfile(ui_path), ui_path
        # 清空后状态文件一并删除，避免空状态长期留在数据目录里。
        st, body = http_json("/api/graph/ui", "POST", {"selected": None, "query": "", "view": None})
        assert st == 200 and not os.path.exists(ui_path), (st, body)
        # 桌面窗口自带的页面会在启动后写下自己的初始适应状态；等它落盘后再清一次，保证下面的页面从干净状态开始。
        time.sleep(0.6)
        st, body = http_json("/api/graph/ui", "POST", {"selected": None, "query": "", "view": None})
        assert st == 200, (st, body)
        st, body = http_json("/api/graph/ui")
        assert st == 200 and body.get("selected") is None and body.get("view") is None, body
        print("PASS  /api/graph/ui validates payloads, persists to characters/ui.json and clears empty state")

        # ---------------------------------------------------------- 小地图 --
        prof = os.path.join(work, "chrome-prof")
        chrome = launch_chrome(base, prof)
        ws = open_page(base)

        def shot(name):
            if not args.shot_dir:
                return
            os.makedirs(args.shot_dir, exist_ok=True)
            data = ws.call("Page.captureScreenshot", {"format": "png"})
            path = os.path.join(args.shot_dir, name)
            with open(path, "wb") as f:
                f.write(base64.b64decode(data["data"]))
            print("shot", path)

        mini = ws.ev("""
            (function () {
              var vp = document.getElementById('graphViewport').getBoundingClientRect();
              var m = document.getElementById('graphMinimap').getBoundingClientRect();
              var svg = document.getElementById('graphMinimapSvg');
              var v = document.getElementById('graphMinimapView');
              var paths = document.querySelectorAll('#graphMinimapSvg .gm-hex');
              var colors = {};
              Array.prototype.forEach.call(paths, function (p) { colors[p.getAttribute('fill') || p.parentNode.getAttribute('fill')] = 1; });
              return {
                hex: paths.length,
                fills: Object.keys(colors).length,
                viewVisible: v.getAttribute('visibility') === 'visible',
                viewW: parseFloat(v.getAttribute('width')),
                viewH: parseFloat(v.getAttribute('height')),
                mapRight: vp.right - m.right,
                mapBottom: vp.bottom - m.bottom,
                mapW: m.width,
                selVisible: document.getElementById('graphMinimapSel').getAttribute('visibility') === 'visible'
              };
            })()
        """)
        assert mini["hex"] == 191 and mini["fills"] == 14, mini
        assert mini["viewVisible"] and mini["viewW"] > 0 and mini["viewH"] > 0, mini
        assert abs(mini["mapRight"] - 16) < 2 and abs(mini["mapBottom"] - 16) < 2, mini
        assert not mini["selVisible"], mini
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("graph-minimap-overview.png")
        print("PASS  minimap renders 191 hex cells in 14 faction colors at bottom-right with a visible viewport frame")

        # 初始全图时视口框应接近整张画布
        assert mini["viewW"] > 5228 * 0.8 and mini["viewH"] > 3552 * 0.8, mini

        # 放大后点击小地图 25%,30% 处，主画布中心应落到对应世界坐标
        for _ in range(5):
            ws.ev("document.getElementById('gzIn').click(); true")
        view1 = stage_view(ws)
        assert view1["scale"] > 0.35, view1
        click = ws.ev("""
            (function () {
              var r = document.getElementById('graphMinimapSvg').getBoundingClientRect();
              var cx = r.left + r.width * 0.25, cy = r.top + r.height * 0.3;
              var mini = document.getElementById('graphMinimap');
              ['pointerdown', 'pointerup'].forEach(function (t) {
                mini.dispatchEvent(new PointerEvent(t, {bubbles: true, cancelable: true, button: 0, pointerId: 7, clientX: cx, clientY: cy}));
              });
              return true;
            })()
        """)
        assert click
        view2 = stage_view(ws)
        cxw = (view2["vw"] / 2 - view2["x"]) / view2["scale"]
        cyw = (view2["vh"] / 2 - view2["y"]) / view2["scale"]
        assert abs(cxw - 5228 * 0.25) < 60 and abs(cyw - 3552 * 0.3) < 60, (cxw, cyw)
        rect2 = ws.ev("""
            (function () {
              var v = document.getElementById('graphMinimapView');
              return { x: parseFloat(v.getAttribute('x')), y: parseFloat(v.getAttribute('y')),
                       w: parseFloat(v.getAttribute('width')), h: parseFloat(v.getAttribute('height')) };
            })()
        """)
        exp_x = max(0.0, min(5228.0, -view2["x"] / view2["scale"]))
        exp_y = max(0.0, min(3552.0, -view2["y"] / view2["scale"]))
        assert abs(rect2["x"] - exp_x) < 12 and abs(rect2["y"] - exp_y) < 12, (rect2, exp_x, exp_y)
        print("PASS  clicking the minimap jumps the main canvas to the matching world position and moves the viewport frame")

        # 在小地图上拖动：视口跟着移动到 65%,65%
        drag = ws.ev("""
            (function () {
              var r = document.getElementById('graphMinimapSvg').getBoundingClientRect();
              var mini = document.getElementById('graphMinimap');
              var x1 = r.left + r.width * 0.3, y1 = r.top + r.height * 0.3;
              var x2 = r.left + r.width * 0.65, y2 = r.top + r.height * 0.65;
              function fire(t, x, y) {
                mini.dispatchEvent(new PointerEvent(t, {bubbles: true, cancelable: true, button: 0, pointerId: 9, clientX: x, clientY: y}));
              }
              fire('pointerdown', x1, y1);
              fire('pointermove', (x1 + x2) / 2, (y1 + y2) / 2);
              fire('pointermove', x2, y2);
              fire('pointerup', x2, y2);
              return true;
            })()
        """)
        assert drag
        view3 = stage_view(ws)
        cxw = (view3["vw"] / 2 - view3["x"]) / view3["scale"]
        cyw = (view3["vh"] / 2 - view3["y"]) / view3["scale"]
        assert abs(cxw - 5228 * 0.65) < 60 and abs(cyw - 3552 * 0.65) < 60, (cxw, cyw)
        assert abs(view3["scale"] - view2["scale"]) < 1e-6, (view3, view2)
        print("PASS  dragging on the minimap pans the viewport while keeping the zoom scale")

        # 拖动主画布：小地图视口框同步反向移动
        before = ws.ev("parseFloat(document.getElementById('graphMinimapView').getAttribute('x'))")
        ws.ev("""
            (function () {
              var vp = document.getElementById('graphViewport');
              function fire(t, x, y) {
                vp.dispatchEvent(new PointerEvent(t, {bubbles: true, cancelable: true, button: 0, pointerId: 3, clientX: x, clientY: y}));
              }
              fire('pointerdown', 700, 450);
              fire('pointermove', 780, 500);
              fire('pointerup', 780, 500);
              return true;
            })()
        """)
        view4 = stage_view(ws)
        after = ws.ev("parseFloat(document.getElementById('graphMinimapView').getAttribute('x'))")
        assert abs((view4["x"] - view3["x"]) - 80) < 2 and abs((view4["y"] - view3["y"]) - 50) < 2, (view3, view4)
        assert after < before - 10, (before, after)
        print("PASS  panning the main canvas moves the minimap viewport frame in sync")

        # 选中人物：小地图出现位置标记，详情打开时小地图让到侧栏左侧
        ws.ev("window.MBGraph.selectById('ARC-10-001'); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphDetail').hidden && !!document.querySelector('.g-node.sel')"), 6, "selection restored")
        time.sleep(0.55)
        sel = ws.ev("""
            (function () {
              var vp = document.getElementById('graphViewport').getBoundingClientRect();
              var m = document.getElementById('graphMinimap').getBoundingClientRect();
              var d = document.getElementById('graphDetail').getBoundingClientRect();
              var c = document.getElementById('graphMinimapSel');
              return { vis: c.getAttribute('visibility'), cx: parseFloat(c.getAttribute('cx')), cy: parseFloat(c.getAttribute('cy')),
                       right: vp.right - m.right, mapRight: m.right, detailLeft: d.left };
            })()
        """)
        chars = graph["characters"]
        aaelia = next(c for c in chars if c["id"] == "ARC-10-001")
        assert sel["vis"] == "visible" and abs(sel["cx"] - aaelia["x"]) < 0.5 and abs(sel["cy"] - aaelia["y"]) < 0.5, sel
        assert abs(sel["right"] - 452) < 3 and sel["mapRight"] <= sel["detailLeft"], sel
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("graph-minimap-selected.png")
        print("PASS  selected character is marked on the minimap and the minimap shifts left of the detail panel")

        # 设置搜索过滤词，等状态落盘
        ws.ev("(function(){var s=document.getElementById('search'); s.value='aaelia'; s.dispatchEvent(new Event('input',{bubbles:true}));})()")
        time.sleep(0.4)
        view_saved = stage_view(ws)
        saved = wait_for(lambda: (lambda st_b: st_b[1] if st_b[0] == 200 and st_b[1].get("selected") == "ARC-10-001"
                                  and st_b[1].get("query") == "aaelia" and st_b[1].get("view")
                                  and abs(st_b[1]["view"]["scale"] - view_saved["scale"]) < 1e-4
                                  and abs(st_b[1]["view"]["x"] - view_saved["x"]) < 0.5
                                  and abs(st_b[1]["view"]["y"] - view_saved["y"]) < 0.5 else None)(http_json("/api/graph/ui")), 6, "ui state saved")
        assert saved["layoutWidth"] == 5228 and saved["layoutHeight"] == 3552, saved
        assert os.path.isfile(ui_path), ui_path
        print("PASS  selection, viewport and filter query are persisted to data/characters/ui.json")

        # 刷新页面：选中人物、画布视口、搜索词都恢复
        ws.call("Page.reload", {"ignoreCache": True})
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('.g-node').length === 191 && !document.getElementById('graphDetail').hidden"), 20, "restored after reload")
        time.sleep(0.5)
        v_reload = stage_view(ws)
        assert abs(v_reload["scale"] - view_saved["scale"]) < 1e-4 and abs(v_reload["x"] - view_saved["x"]) < 0.5 and abs(v_reload["y"] - view_saved["y"]) < 0.5, (v_reload, view_saved)
        state_reload = ws.ev("""
            (function () {
              return { sel: document.querySelector('.g-node.sel') && document.querySelector('.g-node.sel').getAttribute('data-id'),
                       query: document.getElementById('search').value,
                       misses: document.querySelectorAll('.g-node.search-miss').length,
                       detail: document.getElementById('graphDetail').innerText.indexOf('阿埃莉亚') >= 0 };
            })()
        """)
        assert state_reload == {"sel": "ARC-10-001", "query": "aaelia", "misses": 190, "detail": True}, state_reload
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  page reload restores selected character, viewport transform and search filter")

        # 重启程序：同一数据目录重新打开，状态仍从服务端恢复
        log = os.path.join(data_dir, "logs", "shell.log")
        kill_tree(chrome)
        chrome = None
        kill_tree(app)
        app = None
        time.sleep(0.8)
        offset = os.path.getsize(log) if os.path.isfile(log) else 0
        app, port2 = start_app(offset)
        base2 = "http://127.0.0.1:%d" % port2
        assert base2 != base or port2 != port, "restart should get a fresh port"
        prof2 = os.path.join(work, "chrome-prof-2")
        chrome = launch_chrome(base2, prof2)
        ws = open_page(base2)
        time.sleep(0.5)
        v_restart = stage_view(ws)
        assert abs(v_restart["scale"] - view_saved["scale"]) < 1e-4 and abs(v_restart["x"] - view_saved["x"]) < 0.5 and abs(v_restart["y"] - view_saved["y"]) < 0.5, (v_restart, view_saved)
        state_restart = ws.ev("""
            (function () {
              var v = document.getElementById('graphMinimapView');
              var c = document.getElementById('graphMinimapSel');
              return { sel: document.querySelector('.g-node.sel') && document.querySelector('.g-node.sel').getAttribute('data-id'),
                       query: document.getElementById('search').value,
                       misses: document.querySelectorAll('.g-node.search-miss').length,
                       detail: document.getElementById('graphDetail').innerText.indexOf('阿埃莉亚') >= 0,
                       selVisible: c.getAttribute('visibility') === 'visible',
                       frameW: parseFloat(v.getAttribute('width')) };
            })()
        """)
        assert state_restart["sel"] == "ARC-10-001" and state_restart["query"] == "aaelia", state_restart
        assert state_restart["misses"] == 190 and state_restart["detail"], state_restart
        assert state_restart["selVisible"], state_restart
        exp_visible_w = v_restart["vw"] / v_restart["scale"]
        assert abs(state_restart["frameW"] - min(5228.0, exp_visible_w)) < 20, (state_restart, exp_visible_w)
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("graph-minimap-restarted.png")
        print("PASS  after a full app restart the graph restores selection, viewport, minimap frame and search filter")

    finally:
        kill_tree(chrome)
        kill_tree(app)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("GRAPH MINIMAP SELFTEST PASS")


if __name__ == "__main__":
    main()
