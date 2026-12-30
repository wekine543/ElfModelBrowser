"""关系网头像拖拽自测：页面内部拖拽不能覆盖头像，外部图片文件仍可设置头像。"""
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
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9362


def main():
    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_avatar_drag_")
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

        def graph_json():
            req = urllib.request.Request(base + "/api/graph", headers={"X-MB-Token": token})
            with OPENER.open(req, timeout=20) as r:
                return json.loads(r.read().decode("utf-8"))

        def avatar_marker(cid):
            return next(c for c in graph_json()["characters"] if c["id"] == cid).get("avatar")

        work_avatars = os.path.join(data_dir, "characters", "avatars")
        gwen_file = os.path.join(work_avatars, "ARC-08-048.jpg")
        gwen_marker = avatar_marker("ARC-08-048")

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
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-08-045\"] .g-node-photo img').draggable === false"), "node images must not be draggable"

        def drag_script(with_dragstart, file_name, mime, bytes_expr):
            dragstart = (
                "var src = document.querySelector('.g-node[data-id=\"ARC-08-045\"] .g-node-photo img');"
                "src.dispatchEvent(new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:dt}));"
                if with_dragstart else ""
            )
            return """(function(){
              var target = document.querySelector('.g-node[data-id="ARC-08-048"]');
              var r = target.getBoundingClientRect();
              var dt = new DataTransfer();
              dt.items.add(new File([%s], %s, {type:%s}));
              var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
              %s
              window.dispatchEvent(new DragEvent('dragenter', {bubbles:true, cancelable:true, dataTransfer:dt, clientX:cx, clientY:cy}));
              window.dispatchEvent(new DragEvent('dragover', {bubbles:true, cancelable:true, dataTransfer:dt, clientX:cx, clientY:cy}));
              var hintShown = !document.getElementById('graphDropHint').hidden;
              window.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt, clientX:cx, clientY:cy}));
              window.dispatchEvent(new DragEvent('dragend', {bubbles:true, cancelable:true, dataTransfer:dt}));
              return { hintShown: hintShown };
            })()""" % (bytes_expr, json.dumps(file_name), json.dumps(mime), dragstart)

        # 内部拖拽（即使 WebView2 在 dataTransfer.files 里带上节点图片文件）必须被忽略。
        info = ws.ev(drag_script(True, "ARC-08-045.jpg", "image/jpeg", "new Uint8Array([255,216,255,217])"))
        assert info["hintShown"] is False, info
        time.sleep(1.0)
        assert avatar_marker("ARC-08-048") == gwen_marker, "internal drag must not change the avatar"
        assert not os.path.exists(gwen_file), "internal drag must not upload an avatar file"
        print("PASS  graph node images are not draggable and in-page drag drops do not overwrite avatars")

        # 外部图片文件拖入仍然有效（隔离数据目录，不影响真实头像）。
        png_expr = (
            "Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1QAAAABJRU5ErkJggg=='),"
            " function(c){return c.charCodeAt(0);})"
        )
        info = ws.ev(drag_script(False, "external-avatar.png", "image/png", png_expr))
        assert info["hintShown"] is True, info
        deadline = time.time() + 10
        while time.time() < deadline and avatar_marker("ARC-08-048") == gwen_marker:
            time.sleep(0.2)
        assert avatar_marker("ARC-08-048") != gwen_marker, "external image file should still update the avatar"
        assert any(os.path.isfile(os.path.join(work_avatars, "ARC-08-048." + ext)) for ext in ("png", "jpg", "webp")), \
            "external drop should write the avatar file"
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  external PNG file drop still updates the avatar")
        print("GRAPH AVATAR DRAG SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
