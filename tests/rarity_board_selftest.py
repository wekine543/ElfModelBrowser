"""稀有度评级表自测：批量列表、拖拽改稀有度、节点与侧边栏即时更新并落盘。"""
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
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9363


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
    work = tempfile.mkdtemp(prefix="mb_rarity_board_")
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
            with OPENER.open(req, timeout=20) as r:
                return json.loads(r.read().decode("utf-8"))

        cards = http_json("/api/cards")["cards"]
        by_id = {c["id"]: c for c in cards}
        expected = {"SSR": 0, "SR": 0, "R": 0}
        for c in cards:
            expected[tier_of(c)] += 1
        r_ids = [c["id"] for c in cards if tier_of(c) == "R"]
        target_id = r_ids[0]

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
        assert ws.ev("!!document.getElementById('rarityBoardBtn') && document.getElementById('rarityBoardBtn').offsetParent !== null"), "rarity board button must be visible"
        ws.ev("window.MBGraph.selectById(%s); true" % json.dumps(target_id))
        wait_for(lambda: ws.ev("!!document.querySelector('#graphDetail .gd-rar-pill') && document.querySelector('#graphDetail .gd-rar-pill').textContent === 'R'"), 10, "target detail shown")
        ws.ev("document.getElementById('rarityBoardBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '稀有度评级'"), 10, "rarity board modal")
        wait_for(lambda: ws.ev("document.querySelectorAll('#tierBoard .tier-card').length === 191"), 15, "all tier cards rendered")

        info = ws.ev("""(function(){
          var counts = {};
          ['SSR', 'SR', 'R'].forEach(function(t){
            counts[t] = document.querySelectorAll('.tier-row[data-tier="' + t + '"] .tier-card').length;
          });
          var first = document.querySelector('.tier-card');
          var imgs = document.querySelectorAll('.tier-card .tier-card-av img').length;
          var named = 0;
          document.querySelectorAll('.tier-card').forEach(function(x){ if (x.querySelector('.tier-card-name').textContent.trim()) named++; });
          return {
            counts: counts,
            tierModal: !!document.querySelector('.modal.tier-modal'),
            rows: document.querySelectorAll('#tierBoard .tier-row').length,
            imgs: imgs, named: named,
            firstDraggable: first ? first.getAttribute('draggable') : '',
            firstImgDraggable: first && first.querySelector('img') ? first.querySelector('img').getAttribute('draggable') : '',
            hint: document.querySelector('.tier-board-head') ? document.querySelector('.tier-board-head').innerText : '',
            modalWidth: document.querySelector('.modal.tier-modal').getBoundingClientRect().width,
            viewportWidth: window.innerWidth
          };
        })()""")
        assert info["counts"] == expected, (info, expected)
        assert info["tierModal"] and info["rows"] == 3, info
        assert info["imgs"] == 191 and info["named"] == 191, info
        assert info["firstDraggable"] == "true" and info["firstImgDraggable"] == "false", info
        assert "拖拽" in info["hint"] and "191" in info["hint"], info
        assert info["viewportWidth"] - info["modalWidth"] <= 60, info
        print("PASS  rarity board button opens a 3-tier board with all avatars and names grouped by current rarity")
        shot_path = os.environ.get("MB_RARITY_SHOT")
        if shot_path:
            data = ws.call("Page.captureScreenshot", {"format": "png"})
            with open(shot_path, "wb") as f:
                f.write(base64.b64decode(data["data"]))
            print("shot", shot_path)

        # 将一位 R 人物拖到 SSR 行，等待保存并刷新界面。
        drag = ws.ev("""(function(){
          var id = %s;
          var src = document.querySelector('.tier-card[data-id="' + id + '"]');
          if (!src) return { error: 'source missing' };
          var target = document.querySelector('.tier-row[data-tier="SSR"]');
          var r = target.getBoundingClientRect();
          var dt = new DataTransfer();
          var cx = r.left + 20, cy = r.top + 20;
          src.dispatchEvent(new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:dt}));
          target.dispatchEvent(new DragEvent('dragover', {bubbles:true, cancelable:true, dataTransfer:dt, clientX:cx, clientY:cy}));
          var hover = target.classList.contains('drag-over');
          target.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt, clientX:cx, clientY:cy}));
          src.dispatchEvent(new DragEvent('dragend', {bubbles:true, cancelable:true, dataTransfer:dt}));
          return { id: id, hover: hover };
        })()""" % json.dumps(target_id))
        assert not drag.get("error") and drag["hover"] is True, drag
        wait_for(lambda: ws.ev("!!document.querySelector('.tier-row[data-tier=\"SSR\"] .tier-card[data-id=%s]')" % json.dumps(target_id)), 10, "card moved to SSR row")
        wait_for(lambda: ws.ev("document.querySelector('.g-node[data-id=%s]').classList.contains('rar-ssr')" % json.dumps(target_id)), 10, "node border updated")
        wait_for(lambda: ws.ev("document.querySelector('#graphDetail').classList.contains('rar-ssr') && document.querySelector('#graphDetail .gd-rar-pill').textContent === 'SSR'"), 10, "sidebar rarity updated")
        now = http_json("/api/cards")["cards"]
        now_target = next(c for c in now if c["id"] == target_id)
        assert tier_of(now_target) == "SSR", (target_id, tier_of(now_target), now_target.get("header"))
        with open(os.path.join(data_dir, "characters", "cards.json"), encoding="utf-8") as f:
            saved = json.load(f)
        saved_target = next(c for c in saved["cards"] if c["id"] == target_id)
        assert tier_of(saved_target) == "SSR", (target_id, tier_of(saved_target))
        info = ws.ev("""({
          ssr: document.querySelectorAll('.tier-row[data-tier="SSR"] .tier-card').length,
          r: document.querySelectorAll('.tier-row[data-tier="R"] .tier-card').length,
          toast: document.getElementById('toast').textContent
        })""")
        assert info["ssr"] == expected["SSR"] + 1 and info["r"] == expected["R"] - 1, info
        assert "SSR" in info["toast"], info
        print("PASS  dragging a card to another tier saves rarity and updates counts, node border, sidebar, and cards.json")

        ws.ev("document.getElementById('tierBoardDone').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 5, "rarity board closed")
        assert ws.ev("document.querySelector('#graphDetail .gd-rar-pill').textContent") == "SSR"
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("RARITY BOARD SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
