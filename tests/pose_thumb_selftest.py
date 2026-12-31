"""查看页截取姿态时生成 POSE 缩略图的自测。

用 younghwa 模型的隔离副本，在无头 Chrome 中套用动作库动作并点「截取姿态」，验证：
  * 截取后自动生成 720×900 PNG 缩略图并通过 /api/poses/<id>/thumb 提供
  * 缩略图接口校验无效 PNG、超大或尺寸不符的请求
  * POSE 页签卡片显示缩略图（失败时回退占位图标）
  * 无头模式 ?thumb=1&pose=<id> 能用指定 POSE 渲染缩略图，画面与查看页截取一致

用法：
  python tests/pose_thumb_selftest.py [--exe publish\\ModelBrowser.exe] [--shot-dir docs]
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

DEBUG_PORT = 9368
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
    work = os.path.join(tempfile.gettempdir(), "mb_pose_thumb")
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
    shutil.copytree(motion_src, os.path.join(data_dir, "motions", motion_id))
    os.makedirs(os.path.join(data_dir, "poses"))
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

        def toast_has(part, timeout=90):
            return wait_for(lambda: ev("document.getElementById('viewToast').textContent.indexOf(%s) >= 0" % json.dumps(part)),
                            timeout, "toast " + part)

        wait_for(lambda: ev(
            "window.__MB_VIEWER_READY === true && "
            "!!document.querySelector('#abPoseStrip .dock-card[data-pose=\"__rest__\"]') && "
            "!!document.querySelector('#abMotionStrip .dock-card[data-motion]')"), 240, "viewer ready")
        time.sleep(700 / 1000.0)
        print("PASS  younghwa viewer ready")

        # 套用动作库动作并截取姿态，截取时同时生成 720×900 缩略图。
        picked = ev("""(function(){
            var c=document.querySelector('#abMotionStrip .dock-card[data-motion]');
            if(!c) return '';
            var id=c.dataset.motion; c.click(); return id;
        })()""")
        assert picked, "底部动作条没有可用动作"
        wait_for(lambda: ev("document.getElementById('abPlay').textContent === '暂停'"), 60, "motion playing")
        time.sleep(900 / 1000.0)
        ev("document.getElementById('abPoseCapture').click(); true")
        toast_has("已生成缩略图", 60)
        assert ev("document.getElementById('abPlay').textContent === '播放'"), "截取后应保持暂停"
        print("PASS  capture generated pose thumbnail, toast:", ev("document.getElementById('viewToast').textContent"))

        # 播放中：播放按钮 / 进度条 / 音量控制条悬浮在底栏左上方，卡片缩略图占满底栏高度、名称叠在底部并截断。
        layout = ev("""(function(){
            function rect(e){ var r=e.getBoundingClientRect(); return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height}; }
            var bar=rect(document.getElementById('animBar'));
            var ctrl=document.getElementById('dockCtrl'); var cr=rect(ctrl);
            var c=document.querySelector('#abMotionStrip .dock-card[data-motion="%s"]');
            var th=rect(c.querySelector('.dock-thumb')); var nm=c.querySelector('.dock-name'); var nr=rect(nm);
            return {ctrlShown: ctrl.getClientRects().length > 0,
                    ctrlAbove: cr.b <= bar.t + 0.5 && cr.t < bar.t,
                    ctrlLeft: cr.l < bar.w / 2,
                    timeShown: document.getElementById('abTimeWrap').getClientRects().length > 0,
                    barH: bar.h, thumbH: th.h,
                    nameBottomDelta: Math.abs(nr.b - th.b),
                    nameInThumb: nr.l >= th.l - 1 && nr.r <= th.r + 1 && nr.t > th.t,
                    nameCs: getComputedStyle(nm).whiteSpace + '|' + getComputedStyle(nm).overflow + '|' +
                            getComputedStyle(nm).textOverflow,
                    truncated: nm.scrollWidth > nm.clientWidth};
        })()""" % picked)
        assert layout["ctrlShown"] and layout["ctrlAbove"] and layout["ctrlLeft"], layout
        assert layout["timeShown"], layout
        assert layout["thumbH"] >= layout["barH"] - 14, layout
        assert layout["nameInThumb"] and layout["nameBottomDelta"] <= 2, layout
        assert layout["nameCs"] == "nowrap|hidden|ellipsis" and layout["truncated"], layout
        print("PASS  control row floats above dock (left), card thumbs fill dock height, names overlay bottom and truncate")

        # 操作说明收进右下角帮助图标：默认不显示，鼠标悬停图标才弹出气泡。
        help = ev("""(function(){
            var tip=document.getElementById('helpTip');
            var btn=document.getElementById('helpBtn');
            var hint=document.getElementById('hint');
            var r=btn.getBoundingClientRect(), tr=tip.getBoundingClientRect(), bar=document.getElementById('animBar').getBoundingClientRect();
            return {iconW: Math.round(r.width), iconH: Math.round(r.height),
                    inCorner: tr.right > window.innerWidth - 40 && tr.bottom <= bar.top + 0.5 && tr.top > window.innerHeight * 0.5,
                    hintVis: getComputedStyle(hint).visibility, hintOpacity: getComputedStyle(hint).opacity,
                    cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2)};
        })()""")
        assert help["iconW"] >= 20 and help["iconH"] >= 20 and help["inCorner"], help
        assert help["hintVis"] == "hidden" and help["hintOpacity"] == "0", help
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": help["cx"], "y": help["cy"]})
        time.sleep(0.35)
        hover = ev("(function(){var h=document.getElementById('hint'); var cs=getComputedStyle(h); return {vis:cs.visibility, opacity:cs.opacity};})()")
        assert hover["vis"] == "visible" and float(hover["opacity"]) > 0.9, hover
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 10, "y": 10})
        time.sleep(0.35)
        assert ev("getComputedStyle(document.getElementById('hint')).visibility") == "hidden"
        print("PASS  operation hint lives in a corner help icon and only shows on hover")

        # 切换到 POSE 页签：POSE 区显示设为初始按钮，动作区的截取姿态按钮隐藏，控制条一并隐藏。
        ws.ev("document.getElementById('dockTabPose').click(); true")
        wait_for(lambda: ev("document.getElementById('dockPosePane').hidden === false && document.getElementById('dockMotionPane').hidden === true"), 5, "pose tab active")
        tab_info = ev("""(function(){
            function shown(id){ var e=document.getElementById(id); if(!e) return false; var cs=getComputedStyle(e); return cs.display!=='none' && cs.visibility!=='hidden' && e.getClientRects().length>0; }
            return { poseTab: document.getElementById('dockTabPose').classList.contains('active'),
                     motionTab: document.getElementById('dockTabMotion').classList.contains('active'),
                     captureShown: shown('abPoseCapture'), defaultShown: shown('abPoseDefault'),
                     ctrlShown: shown('dockCtrl'),
                     barH: Math.round(document.getElementById('animBar').getBoundingClientRect().height),
                     restCard: !!document.querySelector('#abPoseStrip .dock-card[data-pose="__rest__"]') };
        })()""")
        assert tab_info == {"poseTab": True, "motionTab": False, "captureShown": False, "defaultShown": True,
                            "ctrlShown": False, "barH": 92, "restCard": True}, tab_info
        print("PASS  dock tabs switch panes; capture sits in motion pane, initial-POSE button in POSE pane, control row hidden on POSE")

        # 切回动作页签，控制条恢复显示。
        ws.ev("document.getElementById('dockTabMotion').click(); true")
        wait_for(lambda: ev("document.getElementById('dockCtrl').getClientRects().length > 0"), 5, "control row back")
        assert ev("document.getElementById('dockPosePane').hidden === true")
        ws.ev("document.getElementById('dockTabPose').click(); true")
        wait_for(lambda: ev("document.getElementById('dockCtrl').getClientRects().length === 0"), 5, "control row hidden again")

        # 底栏横向滚动：窗口很窄时卡片条溢出，鼠标在底栏上滚动滚轮（上下滚）转成左右滑动。
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 180, "height": 800, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.35)
        over = ev("""(function(){
            var s=document.getElementById('abPoseStrip');
            var r=document.getElementById('animBar').getBoundingClientRect();
            return {overflow: s.scrollWidth > s.clientWidth + 1, scrollLeft: s.scrollLeft,
                    x: Math.round(r.left + 70), y: Math.round(r.top + r.height / 2)};
        })()""")
        assert over["overflow"] and over["scrollLeft"] == 0, over
        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": over["x"], "y": over["y"]})
        ws.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": over["x"], "y": over["y"], "deltaX": 0, "deltaY": 120})
        time.sleep(0.25)
        scrolled = ev("document.getElementById('abPoseStrip').scrollLeft")
        assert scrolled > 0, (scrolled, over)
        ws.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": over["x"], "y": over["y"], "deltaX": 0, "deltaY": -120})
        time.sleep(0.25)
        assert ev("document.getElementById('abPoseStrip').scrollLeft") == 0, "wheel up should scroll back"
        print("PASS  mouse wheel over dock scrolls the active card strip horizontally", scrolled)
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 1280, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.35)

        st, body = api(base, token, "/api/poses")
        assert st == 200 and len(body["poses"]) == 1, (st, body)
        pose = body["poses"][0]
        pose_id = pose["id"]
        assert pose.get("hasThumbnail") is True and pose.get("thumbVersion", 0) > 0, pose
        st, thumb = api(base, token, "/api/poses/%s/thumb" % pose_id)
        assert st == 200 and png_size(thumb) == (720, 900), (st, type(thumb), len(thumb))
        live_png = thumb
        if args.shot_dir:
            with open(os.path.join(args.shot_dir, "pose-capture-thumb.png"), "wb") as f:
                f.write(live_png)
        print("PASS  /api/poses lists hasThumbnail and serves 720x900 PNG", len(live_png), "bytes")

        # 底部 POSE 卡片显示缩略图与名称；点击套用后「设为初始」可用并标记初始卡片。
        wait_for(lambda: ev("(function(){var i=document.querySelector('#abPoseStrip .dock-card[data-pose=\"%s\"] .dock-thumb img'); return !!(i && i.complete && i.naturalWidth === 720);})()" % pose_id), 15, "pose dock card thumbnail")
        pose_card = ev("""(function(){
            var c=document.querySelector('#abPoseStrip .dock-card[data-pose="%s"]');
            return c ? { name: c.querySelector('.dock-name').textContent, hasInit: !!c.querySelector('.dock-init'), active: c.classList.contains('active') } : null;
        })()""" % pose_id)
        assert pose_card and pose["name"] in pose_card["name"] and not pose_card["hasInit"], pose_card
        print("PASS  POSE dock card shows captured thumbnail + name:", pose_card)

        ev("document.querySelector('#abPoseStrip .dock-card[data-pose=\"%s\"]').click(); true" % pose_id)
        toast_has("已套用 POSE", 30)
        wait_for(lambda: ev("document.getElementById('abPoseDefault').disabled === false && document.getElementById('abPoseDefault').textContent === '设为初始'"), 5, "initial button enabled")
        assert ev("document.querySelector('#abPoseStrip .dock-card[data-pose=\"%s\"]').classList.contains('active')" % pose_id)
        ev("document.getElementById('abPoseDefault').click(); true")
        toast_has("已设为当前模型加载初始姿态", 40)
        wait_for(lambda: ev("(function(){var c=document.querySelector('#abPoseStrip .dock-card[data-pose=\"%s\"]'); return !!(c && c.querySelector('.dock-init'));})()" % pose_id), 10, "initial badge on pose card")
        assert ev("document.getElementById('abPoseDefault').textContent") == "取消初始"
        print("PASS  applying a POSE card enables initial-POSE button and marks the initial badge")

        # 接口校验：非 PNG、错误尺寸、未知姿态。
        st, _ = api(base, token, "/api/poses/%s/thumbnail" % pose_id, "POST", b"not a png", "image/png")
        assert st == 400, st
        tiny = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
        st, _ = api(base, token, "/api/poses/%s/thumbnail" % pose_id, "POST", tiny, "image/png")
        assert st == 400, st
        st, _ = api(base, token, "/api/poses/20990101-000000-0000/thumbnail", "POST", live_png, "image/png")
        assert st == 404, st
        st, _ = api(base, token, "/api/poses/%s/thumbnail" % pose_id, "POST", b"", "image/png")
        assert st == 400, st
        print("PASS  pose thumbnail API validation")

        # 关系网模型卡片的只读嵌入：同样使用底部停靠栏，但隐藏截取姿态与设为初始两个编辑按钮。
        ws.call("Page.navigate", {"url": base + "/view/" + model_id + "?embed=1&t=" + token})
        wait_for(lambda: ev("document.body.classList.contains('embed') && window.__MB_VIEWER_READY === true && document.querySelectorAll('#abMotionStrip .dock-card').length > 0"), 240, "embed dock ready")
        embed = ev("""(function(){
            function shown(id){ var e=document.getElementById(id); if(!e) return false; var cs=getComputedStyle(e); return cs.display!=='none' && cs.visibility!=='hidden' && e.getClientRects().length>0; }
            var dock = document.getElementById('animBar');
            return { dockShown: shown('animBar'),
                     motionTabShown: shown('dockTabMotion'), poseTabShown: shown('dockTabPose'),
                     motionStripShown: shown('abMotionStrip'), posePaneHidden: document.getElementById('dockPosePane').hidden,
                     captureDisplay: getComputedStyle(document.getElementById('abPoseCapture')).display,
                     initialDisplay: getComputedStyle(document.getElementById('abPoseDefault')).display,
                     dockBottom: Math.round(dock.getBoundingClientRect().bottom), innerH: window.innerHeight };
        })()""")
        assert embed["dockShown"] and embed["motionTabShown"] and embed["poseTabShown"], embed
        assert embed["motionStripShown"] and embed["posePaneHidden"], embed
        assert embed["captureDisplay"] == "none" and embed["initialDisplay"] == "none", embed
        assert abs(embed["dockBottom"] - embed["innerH"]) <= 1, embed
        print("PASS  embed model card shows the bottom dock with motion cards but hides capture / initial-POSE buttons")

        # 无头模式：?thumb=1&pose=<id> 用指定 POSE 渲染 720×900 缩略图。
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 720, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        ws.call("Page.navigate", {"url": base + "/view/" + model_id + "?thumb=1&pose=" + pose_id + "&t=" + token})
        wait_for(lambda: ev("location.search.indexOf('thumb=1') >= 0 && window.__THUMB_READY === true"), 240, "headless pose thumb ready")
        headless_png = shot_file("pose-headless-thumb.png")
        assert png_size(headless_png) == (720, 900), png_size(headless_png)

        diff = ev("""(async function(){
            function load(b64){ return new Promise(function(resolve,reject){ var img=new Image(); img.onload=function(){ var c=document.createElement('canvas'); c.width=360; c.height=450; var x=c.getContext('2d'); x.drawImage(img,0,0,360,450); resolve(x.getImageData(0,0,360,450).data); }; img.onerror=reject; img.src='data:image/png;base64,'+b64; }); }
            var a=await load(%s);
            var b=await load(%s);
            var sum=0, mx=0, n=a.length/4;
            for(var i=0;i<a.length;i+=4){ var d=(Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]))/3; sum+=d; if(d>mx)mx=d; }
            return { mean: sum/n, max: mx };
        })()""" % (json.dumps(base64.b64encode(live_png).decode()),
                   json.dumps(base64.b64encode(headless_png).decode())))
        print("live vs headless pose thumbnail diff:", diff)
        assert diff["mean"] < 30, diff
        print("PASS  headless ?thumb=1&pose= renders the same pose composition")

        # POSE 页签卡片展示缩略图。
        ws.call("Emulation.setDeviceMetricsOverride", {"width": 1280, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        ws.call("Page.navigate", {"url": base + "/"})
        wait_for(lambda: ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length >= 4"), 30, "library tabs")
        ev("document.querySelector('#libTabs button[data-tab=\"poses\"]').click(); true")
        wait_for(lambda: ev("document.body.classList.contains('poses-mode') && document.querySelectorAll('#poseGrid .pose-card').length === 1"), 15, "pose tab card")
        wait_for(lambda: ev("(function(){var i=document.querySelector('#poseGrid .pose-card .pose-cover img'); return !!(i && i.complete && i.naturalWidth === 720);})()"), 15, "pose card image loaded")
        card = ev("""(function(){
            var c=document.querySelector('#poseGrid .pose-card');
            var cover=c.querySelector('.pose-cover');
            var img=cover.querySelector('img');
            return { hasThumb: cover.classList.contains('has-thumb'), src: img ? img.src : '',
                     w: img ? img.naturalWidth : 0, h: img ? img.naturalHeight : 0,
                     tag: !!cover.querySelector('.pose-tag'), icon: !!cover.querySelector('svg') };
        })()""")
        assert card["hasThumb"] and "/api/poses/%s/thumb?" % pose_id in card["src"] and card["w"] == 720 and card["h"] == 900, card
        assert card["tag"] and not card["icon"], card
        shot_file("pose-library.png")
        print("PASS  POSE library card shows the captured thumbnail")

        # 缩略图加载失败时回退到占位图标（不依赖文件，直接在页面里验证回退分支）。
        broken = ev("""(async function(){
            var img=document.querySelector('#poseGrid .pose-card .pose-cover img');
            img.src='/api/poses/%s/thumb?t=0&v=missing';
            await new Promise(function(r){ setTimeout(r, 800); });
            var cover=document.querySelector('#poseGrid .pose-card .pose-cover');
            await new Promise(function(r){ setTimeout(r, 300); });
            return { hasThumb: cover.classList.contains('has-thumb'), img: !!cover.querySelector('img'), icon: !!cover.querySelector('svg') };
        })()""" % "00000000-000000-0000")
        assert broken == {"hasThumb": False, "img": False, "icon": True}, broken
        print("PASS  broken thumbnail falls back to the pose placeholder icon")

        print("POSE THUMB SELFTEST PASS")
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
