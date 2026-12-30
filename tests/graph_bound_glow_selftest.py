"""关系网绑定节点自测：取消蓝点，改为随稀有度颜色变化的四周光效。"""
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from m2_ui_selftest import WS, wait_for, make_cube_glb, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9364


def tier_of(card):
    raw = next((f["value"] for f in card["header"] if f["label"] == "稀有度"), "R").strip().upper()
    if "SSR" in raw:
        return "SSR"
    if "SR" in raw:
        return "SR"
    return "R"


def main():
    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_bound_glow_")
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
            text = shell_text()
            m = re.search(r"baseUrl=http://127\.0\.0\.1:(\d+)/", text)
            if not m or "WEB_READY" not in text:
                return None
            return int(m.group(1))

        port = wait_for(port_ready, 45, "app server")
        base = "http://127.0.0.1:%d" % port
        html = OPENER.open(base + "/", timeout=10).read().decode("utf-8", "replace")
        token = re.search(r'window\.__MB_TOKEN__="([0-9a-f]+)"', html).group(1)

        def http_json(path, method="GET", body=None):
            headers = {"X-MB-Token": token}
            data = None
            if body is not None:
                headers["Content-Type"] = "application/json"
                data = json.dumps(body).encode("utf-8")
            req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
            with OPENER.open(req, timeout=30) as r:
                return json.loads(r.read().decode("utf-8"))

        cards = http_json("/api/cards")["cards"]
        by_id = {c["id"]: c for c in cards}
        r_id = next(c["id"] for c in cards if tier_of(c) == "R")
        ssr_id = next(c["id"] for c in cards if tier_of(c) == "SSR")
        plain_id = next(c["id"] for c in cards if c["id"] not in (r_id, ssr_id))
        colors = {"R": "106, 167, 255", "SSR": "255, 179, 71"}

        cube = os.path.join(work, "Bound Glow.glb")
        with open(cube, "wb") as f:
            f.write(make_cube_glb(size=0.5, color=(0.36, 0.56, 0.92, 1.0)))
        http_json("/api/import/paths", "POST", {"paths": [cube]})
        model = wait_for(
            lambda: next((m for m in http_json("/api/models")["items"] if m["name"] == "Bound Glow"), None),
            30, "cube model imported")
        for cid in (r_id, ssr_id):
            http_json("/api/characters/" + cid + "/bind", "POST", {"modelId": model["id"]})

        prof = os.path.join(work, "chrome-prof")
        chrome = subprocess.Popen([
            CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
            "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
            "--force-device-scale-factor=1", "--no-first-run", "--no-default-browser-check",
            "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
            "--window-size=1440,960", base + "/",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def page_ws():
            data = json.loads(OPENER.open("http://127.0.0.1:%d/json" % DEBUG_PORT, timeout=5).read())
            for t in data:
                if t.get("type") == "page":
                    return t["webSocketDebuggerUrl"]
            return None

        ws = WS(wait_for(page_ws, 30, "chrome page target"))
        ws.call("Page.enable")
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 960, "deviceScaleFactor": 1, "mobile": False})
        stub = """
window.chrome = window.chrome || {};
window.chrome.webview = {
  _listeners: [], _sent: [],
  addEventListener: function (t, fn) { if (t === 'message') this._listeners.push(fn); },
  postMessage: function (m) { this._sent.push(m); },
  postMessageWithAdditionalObjects: function (m, objs) { this._sent.push({ msg: m, files: objs }); }
};
window.__errs = [];
window.addEventListener('error', function (e) { window.__errs.push(String(e.message) + ' @ ' + e.filename + ':' + e.lineno); });
"""
        ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": stub})
        ws.call("Page.reload", {"ignoreCache": True})
        wait_for(lambda: ws.ev("document.getElementById('tabCharCount') && document.getElementById('tabCharCount').textContent === '191'"), 20, "graph loaded")
        ws.ev("document.querySelector('#libTabs button[data-tab=\"characters\"]').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphView').hidden && document.querySelectorAll('.g-node').length === 191"), 15, "graph visible")
        wait_for(lambda: ws.ev("document.querySelector('.g-node[data-id=%s]').classList.contains('has-model')" % json.dumps(r_id)), 10, "bound class")

        assert ws.ev("document.querySelectorAll('.g-node-dot').length") == 0, "blue bound-model dot must be removed"

        def glow_info(cid, expected_color):
            info = ws.ev("""(function(){
              var n = document.querySelector('.g-node[data-id=%s]');
              var cs = getComputedStyle(n);
              return {
                hasModel: n.classList.contains('has-model'),
                rarity: n.classList.contains('rar-%s'),
                color: cs.getPropertyValue('--node-rar').trim().toLowerCase(),
                animation: cs.animationName,
                filter: cs.filter,
                dot: n.querySelectorAll('.g-node-dot').length
              };
            })()""" % (json.dumps(cid), expected_color[0]))
            assert info["hasModel"] and info["rarity"], info
            assert info["dot"] == 0, info
            assert info["color"] == expected_color[1], info
            assert "gboundPulse" in info["animation"], info
            assert "drop-shadow" in info["filter"] and expected_color[2] in info["filter"], info
            return info

        glow_info(r_id, ("r", "#6aa7ff", colors["R"]))
        glow_info(ssr_id, ("ssr", "#ffb347", colors["SSR"]))

        def particle_info(cid, expected_rgb):
            info = ws.ev("""(function(){
              var n = document.querySelector('.g-node[data-id=%s]');
              var ps = n.querySelectorAll('.g-node-particles .g-node-particle');
              var first = ps[0];
              var cs = first ? getComputedStyle(first) : null;
              return {
                count: ps.length,
                animation: cs ? cs.animationName : '',
                background: cs ? cs.backgroundImage : '',
                colorVar: cs ? cs.getPropertyValue('--node-rar').trim().toLowerCase() : ''
              };
            })()""" % json.dumps(cid))
            assert info["count"] == 12, info
            assert "gnodeSpark" in info["animation"], info
            assert expected_rgb in info["background"], info
            return info

        particle_info(r_id, colors["R"])
        particle_info(ssr_id, colors["SSR"])
        plain = ws.ev("""(function(){
          var n = document.querySelector('.g-node[data-id=%s]');
          var cs = getComputedStyle(n);
          return { hasModel: n.classList.contains('has-model'), animation: cs.animationName, filter: cs.filter,
            particles: n.querySelectorAll('.g-node-particles').length };
        })()""" % json.dumps(plain_id))
        assert plain["hasModel"] is False and plain["animation"] == "none" and plain["particles"] == 0, plain
        print("PASS  bound nodes have no blue dot, use a pulsing rarity glow, and emit 12 matching light particles")

        shot_path = os.environ.get("MB_GLOW_SHOT")
        if shot_path:
            ws.ev("window.MBGraph.selectById(%s); true" % json.dumps(ssr_id))
            time.sleep(1.2)
            data = ws.call("Page.captureScreenshot", {"format": "png"})
            with open(shot_path, "wb") as f:
                f.write(base64.b64decode(data["data"]))
            print("shot", shot_path)

        # 解绑后光效消失，蓝点仍不会回来。
        http_json("/api/characters/" + r_id + "/bind", "DELETE")
        ws.ev("window.MBGraph.refreshBindings(); true")
        wait_for(lambda: ws.ev("!document.querySelector('.g-node[data-id=%s]').classList.contains('has-model')" % json.dumps(r_id)), 10, "unbind clears glow")
        off = ws.ev("(function(){var n=document.querySelector('.g-node[data-id=%s]'); var cs=getComputedStyle(n); return {a:cs.animationName,f:cs.filter,p:n.querySelectorAll('.g-node-particle').length};})()" % json.dumps(r_id))
        assert off["a"] == "none", off
        assert off["p"] == 0, off
        assert ws.ev("document.querySelectorAll('.g-node-dot').length") == 0
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  unbinding removes the glow and particles and never restores the blue dot")
        print("GRAPH BOUND GLOW SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
