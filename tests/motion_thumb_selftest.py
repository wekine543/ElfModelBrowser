"""动作库缩略图自测。

用 younghwa 模型的隔离副本，在无头 Chrome 查看页首次播放动作库动作，验证：
  * 动作没有缩略图时首次播放会自动截取 720×900 PNG 并写入动作目录
  * /api/motions 返回 hasThumbnail / thumbVersion，/api/motions/<id>/thumb 提供 PNG
  * 缩略图接口校验无效 PNG、尺寸不符、空请求体与未知动作
  * 已有缩略图后再次播放不重复生成
  * 主界面动作页签卡片显示缩略图（失败时回退占位图标）

用法：
  python tests/motion_thumb_selftest.py [--exe publish\\ModelBrowser.exe] [--shot-dir docs]
"""
import argparse
import base64
import json
import os
import re
import shutil
import struct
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

DEBUG_PORT = 9369
MODEL_HINT = "younghwa"
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def png_size(data):
    assert data[:8] == PNG_SIG, "not a PNG: " + repr(data[:8])
    return struct.unpack(">II", data[16:24])


def find_model():
    models_dir = os.path.join(ROOT, "publish", "data", "models")
    for mid in sorted(os.listdir(models_dir)):
        rec = os.path.join(models_dir, mid, "model.json")
        if not os.path.isfile(rec):
            continue
        with open(rec, encoding="utf-8") as f:
            data = json.load(f)
        if MODEL_HINT in (data.get("name") or "").lower():
            return mid, os.path.join(models_dir, mid)
    raise AssertionError("未在 publish/data/models 中找到名字包含 %s 的模型" % MODEL_HINT)


def find_motion():
    motions_dir = os.path.join(ROOT, "publish", "data", "motions")
    for mid in sorted(os.listdir(motions_dir)):
        rec = os.path.join(motions_dir, mid, "motion.json")
        if os.path.isfile(rec):
            return mid, os.path.join(motions_dir, mid)
    raise AssertionError("publish/data/motions 中没有可用动作")


def api(base, token, path, method="GET", body=None, ctype=None):
    req = urllib.request.Request(base + path, data=body, method=method)
    req.add_header("X-MB-Token", token)
    if body is not None and ctype:
        req.add_header("Content-Type", ctype)
    try:
        with OPENER.open(req, timeout=60) as r:
            raw = r.read()
            status = r.status
    except urllib.error.HTTPError as e:
        raw = e.read()
        status = e.code
    try:
        return status, json.loads(raw.decode("utf-8"))
    except Exception:
        return status, raw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=os.path.join(ROOT, "publish", "ModelBrowser.exe"))
    ap.add_argument("--shot-dir", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    exe = os.path.abspath(args.exe)
    pub = os.path.dirname(exe)
    work = os.path.join(tempfile.gettempdir(), "mb_motion_thumb")
    if os.path.isdir(work):
        shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    data_dir = os.path.join(work, "data")

    model_id, model_src = find_model()
    motion_id, motion_src = find_motion()
    model_dst = os.path.join(data_dir, "models", model_id)
    os.makedirs(model_dst)
    for name in ("model.json", "model.glb", "materials.json"):
        src = os.path.join(model_src, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(model_dst, name))
    motion_dst = os.path.join(data_dir, "motions", motion_id)
    shutil.copytree(motion_src, motion_dst)
    thumb_path = os.path.join(motion_dst, "thumbnail.png")
    if os.path.isfile(thumb_path):
        os.remove(thumb_path)  # 隔离副本从无缩略图的状态开始
    if args.shot_dir:
        os.makedirs(args.shot_dir, exist_ok=True)

    log = os.path.join(data_dir, "logs", "shell.log")
    env = os.environ.copy()
    env["MODELBROWSER_SETTINGS"] = os.path.join(work, "settings.json")
    app = subprocess.Popen([exe, "--data=" + data_dir], cwd=pub, env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    chrome = None
    ws = None
    try:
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
            if "restarting webview" in t and "WEB_READY" not in t.split("restarting webview")[-1]:
                return None
            return int(m.group(1))

        port = wait_for(port_ready, 45, "app server")
        base = "http://127.0.0.1:%d" % port
        html = OPENER.open(base + "/", timeout=10).read().decode("utf-8", "replace")
        token = re.search(r'window\.__MB_TOKEN__="([0-9a-f]+)"', html).group(1)
        print("app ready", base, "model", model_id, "motion", motion_id)

        prof = os.path.join(work, "chrome-prof")
        chrome = subprocess.Popen([
            CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
            "--no-first-run", "--no-default-browser-check", "--mute-audio",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--force-device-scale-factor=1", "--window-size=1280,900",
            "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
            base + "/view/" + model_id + "?t=" + token,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def page_ws():
            for host in ("127.0.0.1", "[::1]"):
                try:
                    data = json.loads(OPENER.open("http://%s:%d/json" % (host, DEBUG_PORT), timeout=5).read())
                except Exception:
                    continue
                for t in data:
                    if t.get("type") == "page" and t.get("url", "").startswith(base):
                        return t["webSocketDebuggerUrl"]
            return None

        ws = WS(wait_for(page_ws, 30, "chrome page target"))
        ws.call("Page.enable")
        ws.call("Runtime.enable")

        def shot_file(name):
            res = ws.call("Page.captureScreenshot", {"format": "png"})
            raw = base64.b64decode(res["data"])
            if args.shot_dir:
                path = os.path.join(args.shot_dir, name)
                with open(path, "wb") as f:
                    f.write(raw)
                print("saved", path)
            return raw

        def ev(expr):
            return ws.ev(expr)

        wait_for(lambda: ev(
            "document.getElementById('loadVeil') && document.getElementById('loadVeil').classList.contains('gone') && "
            "!!(window.__MB_CAMERA && window.__MB_CAMERA().eyes) && "
            "(function(){var s=document.getElementById('abMotionStrip'); return !!s && !!s.querySelector('.dock-card[data-motion]');})()"),
            240, "viewer ready")
        print("PASS  younghwa viewer ready")

        # 首次播放动作：没有缩略图时自动截图并上传。
        assert api(base, token, "/api/motions")[1]["motions"][0].get("hasThumbnail") is False
        picked = ev("""(function(){
            var c=document.querySelector('#abMotionStrip .dock-card[data-motion]');
            if(!c) return '';
            var id=c.dataset.motion; c.click(); return id;
        })()""")
        assert picked == motion_id, (picked, motion_id)
        wait_for(lambda: ev("document.getElementById('abPlay').textContent === '暂停'"), 60, "motion playing")
        wait_for(lambda: os.path.isfile(thumb_path) and os.path.getsize(thumb_path) > 0, 30, "auto motion thumbnail")
        time.sleep(0.4)
        print("PASS  first playback auto-captured motion thumbnail", os.path.getsize(thumb_path), "bytes")

        # 底部动作卡显示缩略图、名称、时长与选中态。
        wait_for(lambda: ev("(function(){var i=document.querySelector('#abMotionStrip .dock-card[data-motion] .dock-thumb img'); return !!(i && i.complete && i.naturalWidth === 720);})()"), 15, "motion dock card thumbnail")
        dock = ev("""(function(){
            var c=document.querySelector('#abMotionStrip .dock-card[data-motion]');
            var bar=document.getElementById('animBar').getBoundingClientRect();
            var ctrl=document.getElementById('dockCtrl').getBoundingClientRect();
            var th=c.querySelector('.dock-thumb').getBoundingClientRect();
            var nm=c.querySelector('.dock-name');
            var nr=nm.getBoundingClientRect();
            return {name: nm.textContent, active: c.classList.contains('active'),
                    hasDur: !!c.querySelector('.dock-dur'), hidden: document.getElementById('animBar').hidden,
                    bottom: Math.round(bar.bottom), height: Math.round(bar.height), innerH: window.innerHeight,
                    ctrlAbove: ctrl.height > 0 && ctrl.bottom <= bar.top + 0.5 && ctrl.left < bar.width / 2,
                    thumbH: th.height, thumbBottom: th.bottom, nameBottom: nr.bottom,
                    nameInThumb: nr.left >= th.left - 1 && nr.right <= th.right + 1 && nr.top > th.top,
                    nameCs: getComputedStyle(nm).whiteSpace + '|' + getComputedStyle(nm).overflow + '|' +
                            getComputedStyle(nm).textOverflow,
                    truncated: nm.scrollWidth > nm.clientWidth,
                    sliderW: Math.round(document.getElementById('abTime').getBoundingClientRect().width),
                    captureShown: !!document.getElementById('abPoseCapture').getClientRects().length};
        })()""")
        assert dock["name"] and dock["active"] and dock["hasDur"] and not dock["hidden"], dock
        assert abs(dock["bottom"] - dock["innerH"]) <= 1 and 85 <= dock["height"] <= 120, dock
        assert dock["sliderW"] >= 160, dock
        assert dock["ctrlAbove"], dock
        assert dock["thumbH"] >= dock["height"] - 14, dock
        assert dock["nameInThumb"] and abs(dock["nameBottom"] - dock["thumbBottom"]) <= 2, dock
        assert dock["nameCs"] == "nowrap|hidden|ellipsis" and dock["truncated"], dock
        assert dock["captureShown"], dock
        shot_file("motion-dock.png")
        print("PASS  motion dock card: full-height thumb, name overlaid at bottom (truncated), control bar floating above dock")

        # 播放中鼠标离开底栏后自动隐藏，鼠标接近底部再滑出；暂停时保持显示。
        ih = ev("window.innerHeight")
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 400, "y": ih - 40})
        time.sleep(0.3)
        assert not ev("document.body.classList.contains('dock-auto-hidden')"), "dock hid while pointer was over it"
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 400, "y": 250})
        wait_for(lambda: ev("document.body.classList.contains('dock-auto-hidden')"), 8, "dock auto hidden while playing")
        wait_for(lambda: ev("""(function(){var r=document.getElementById('animBar').getBoundingClientRect();
            return r.top >= window.innerHeight - 2;})()"""), 8, "dock slid off screen")
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 400, "y": ih - 60})
        wait_for(lambda: ev("!document.body.classList.contains('dock-auto-hidden')"), 8, "dock revealed near bottom")
        wait_for(lambda: ev("""(function(){var r=document.getElementById('animBar').getBoundingClientRect();
            return r.top <= window.innerHeight - 85;})()"""), 8, "dock slid back into view")
        ev("document.getElementById('abPlay').click(); true")
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 400, "y": 250})
        time.sleep(1.5)
        assert not ev("document.body.classList.contains('dock-auto-hidden')"), "dock should stay visible when paused"
        print("PASS  dock auto-hides while playing and pointer leaves, slides back near bottom, stays visible when paused")

        st, body = api(base, token, "/api/motions")
        assert st == 200 and len(body["motions"]) == 1, (st, body)
        motion = body["motions"][0]
        assert motion.get("hasThumbnail") is True and motion.get("thumbVersion", 0) > 0, motion
        st, thumb = api(base, token, "/api/motions/%s/thumb" % motion_id)
        assert st == 200 and png_size(thumb) == (720, 900), (st, type(thumb), len(thumb))
        if args.shot_dir:
            with open(os.path.join(args.shot_dir, "motion-thumb.png"), "wb") as f:
                f.write(thumb)
        print("PASS  /api/motions lists hasThumbnail and serves 720x900 PNG", len(thumb), "bytes")

        # 接口校验：非 PNG、错误尺寸、未知动作、空请求体。
        st, _ = api(base, token, "/api/motions/%s/thumbnail" % motion_id, "POST", b"not a png", "image/png")
        assert st == 400, st
        tiny = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
        st, _ = api(base, token, "/api/motions/%s/thumbnail" % motion_id, "POST", tiny, "image/png")
        assert st == 400, st
        st, _ = api(base, token, "/api/motions/20990101-000000-0000/thumbnail", "POST", thumb, "image/png")
        assert st == 404, st
        st, _ = api(base, token, "/api/motions/%s/thumbnail" % motion_id, "POST", b"", "image/png")
        assert st == 400, st
        print("PASS  motion thumbnail API validation")

        # 已有缩略图后再次播放不重复生成。
        mtime = os.path.getmtime(thumb_path)
        replayed = ev("""(function(){
            var c=document.querySelector('#abMotionStrip .dock-card[data-motion=%s]');
            if(!c) return false;
            c.click(); return true;
        })()""" % json.dumps(motion_id))
        assert replayed, "motion dock card missing on replay"
        time.sleep(1.6)
        assert os.path.getmtime(thumb_path) == mtime, "thumbnail regenerated although it already exists"
        print("PASS  existing thumbnail is not regenerated on replay")

        # 主界面动作页签卡片显示缩略图。
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 1280, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        ws.call("Page.navigate", {"url": base + "/"})
        wait_for(lambda: ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length >= 4"), 30, "library tabs")
        ev("document.querySelector('#libTabs button[data-tab=\"motions\"]').click(); true")
        wait_for(lambda: ev("document.body.classList.contains('motions-mode') && document.querySelectorAll('#motionGrid .motion-card').length === 1"), 15, "motion tab card")
        wait_for(lambda: ev("(function(){var i=document.querySelector('#motionGrid .motion-card .motion-cover img'); return !!(i && i.complete && i.naturalWidth === 720);})()"), 15, "motion card image loaded")
        card = ev("""(function(){
            var c=document.querySelector('#motionGrid .motion-card');
            var cover=c.querySelector('.motion-cover');
            var img=cover.querySelector('img');
            return { hasThumb: cover.classList.contains('has-thumb'), src: img ? img.src : '',
                     w: img ? img.naturalWidth : 0, h: img ? img.naturalHeight : 0,
                     dur: !!cover.querySelector('.motion-dur'), icon: !!cover.querySelector('svg') };
        })()""")
        assert card["hasThumb"] and "/api/motions/%s/thumb?" % motion_id in card["src"] and card["w"] == 720 and card["h"] == 900, card
        assert card["dur"] and not card["icon"], card
        shot_file("motion-library.png")
        print("PASS  motion library card shows the captured thumbnail")

        # 缩略图加载失败时回退到占位图标。
        broken = ev("""(async function(){
            var img=document.querySelector('#motionGrid .motion-card .motion-cover img');
            img.src='/api/motions/%s/thumb?t=0&v=missing';
            await new Promise(function(r){ setTimeout(r, 800); });
            var cover=document.querySelector('#motionGrid .motion-card .motion-cover');
            await new Promise(function(r){ setTimeout(r, 300); });
            return { hasThumb: cover.classList.contains('has-thumb'), img: !!cover.querySelector('img'), icon: !!cover.querySelector('svg') };
        })()""" % "00000000-000000-0000")
        assert broken == {"hasThumb": False, "img": False, "icon": True}, broken
        print("PASS  broken thumbnail falls back to the motion placeholder icon")

        # 关系网嵌入卡片（?embed=1）同样执行播放中底栏自动隐藏。
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 465, "height": 640, "deviceScaleFactor": 1, "mobile": False})
        ws.call("Page.navigate", {"url": base + "/view/" + model_id + "?embed=1&t=" + token})
        wait_for(lambda: ev(
            "window.__MB_VIEWER_READY === true && document.body.classList.contains('embed') && "
            "document.querySelectorAll('#abMotionStrip .dock-card[data-motion]').length > 0"), 180, "embed viewer ready")
        ev("document.querySelector('#abMotionStrip .dock-card[data-motion]').click(); true")
        wait_for(lambda: ev("document.getElementById('abPlay').textContent === '暂停'"), 30, "embed playing")
        embed_dock = ev("""(function(){var r=document.getElementById('animBar').getBoundingClientRect();
            var bgm=document.getElementById('bgmBox'); var wasHidden=bgm.hidden; bgm.hidden=false;
            var c=document.getElementById('dockCtrl').getBoundingClientRect();
            var res={height: Math.round(r.height),
                     sliderW: Math.round(document.getElementById('abTime').getBoundingClientRect().width),
                     volW: Math.round(document.getElementById('bgmVol').getBoundingClientRect().width),
                     ctrlW: Math.round(c.width), ctrlRight: Math.round(c.right), ctrlLeft: Math.round(c.left),
                     cardW: Math.round(r.width)};
            bgm.hidden=wasHidden; return res;})()""")
        assert abs(embed_dock["height"] - 92) <= 1 and embed_dock["sliderW"] >= 160, embed_dock
        assert embed_dock["volW"] >= 74 and embed_dock["ctrlRight"] <= embed_dock["cardW"] - 4, embed_dock
        assert embed_dock["ctrlW"] < embed_dock["cardW"] - 16, embed_dock
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 200, "y": 600})
        time.sleep(0.3)
        assert not ev("document.body.classList.contains('dock-auto-hidden')"), "embed dock hid while pointer was over it"
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 200, "y": 120})
        wait_for(lambda: ev("document.body.classList.contains('dock-auto-hidden')"), 8, "embed dock auto hidden")
        wait_for(lambda: ev("""(function(){var r=document.getElementById('animBar').getBoundingClientRect();
            return r.top >= window.innerHeight - 2;})()"""), 8, "embed dock slid off screen")
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 200, "y": 640 - 60})
        wait_for(lambda: ev("!document.body.classList.contains('dock-auto-hidden')"), 8, "embed dock revealed")
        wait_for(lambda: ev("""(function(){var r=document.getElementById('animBar').getBoundingClientRect();
            return r.top <= window.innerHeight - 70;})()"""), 8, "embed dock slid back")
        assert ev("getComputedStyle(document.getElementById('abPoseCapture')).display") == "none"
        assert ev("getComputedStyle(document.getElementById('abPoseDefault')).display") == "none"
        print("PASS  embedded model card auto-hides the dock while playing and reveals it near the bottom")

        print("MOTION THUMB SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        if ws is not None:
            try:
                ws.sock.close()
            except Exception:
                pass
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.5)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)


if __name__ == "__main__":
    main()
