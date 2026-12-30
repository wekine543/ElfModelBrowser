"""查看页镜头切换自测：全身/半身正面镜头、窗口自适应与嵌入卡片布局。"""
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9366


def make_box_glb(w, h, d, color=(0.36, 0.56, 0.92, 1.0)):
    """A tall rectangular prism with its bottom at y=0 (human-like bounds)."""
    x, y0, y1, z = w / 2.0, 0.0, h, d / 2.0
    verts = [
        (-x, y0, -z), (x, y0, -z), (x, y1, -z), (-x, y1, -z),
        (-x, y0, z), (x, y0, z), (x, y1, z), (-x, y1, z),
    ]
    idx = [
        4, 5, 6, 4, 6, 7, 1, 0, 3, 1, 3, 2, 5, 1, 2, 5, 2, 6,
        0, 4, 7, 0, 7, 3, 7, 6, 2, 7, 2, 3, 0, 1, 5, 0, 5, 4,
    ]
    positions = b"".join(struct.pack("<3f", *v) for v in verts)
    indices = b"".join(struct.pack("<H", i) for i in idx) + b"\x00\x00"
    bin_data = positions + indices
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"name": "TallBox", "primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
        "materials": [{"name": "BoxMat", "pbrMetallicRoughness": {
            "baseColorFactor": list(color), "metallicFactor": 0.1, "roughnessFactor": 0.45}}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(verts), "type": "VEC3",
             "min": [-x, y0, -z], "max": [x, y1, z]},
            {"bufferView": 1, "componentType": 5123, "count": len(idx), "type": "SCALAR"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(positions), "target": 34962},
            {"buffer": 0, "byteOffset": len(positions), "byteLength": len(idx) * 2, "target": 34963},
        ],
        "buffers": [{"byteLength": len(bin_data)}],
    }
    jb = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bb = bin_data + b"\x00" * ((4 - len(bin_data) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    out = struct.pack("<III", 0x46546C67, 2, total)
    out += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    out += struct.pack("<II", len(bb), 0x004E4942) + bb
    return out


def make_eye_box_glb(yaw_deg=25.0, color=(0.36, 0.56, 0.92, 1.0)):
    """Tall box plus a tiny skinned rig with a yawed head and two eye bones."""
    w, h, d = 1.0, 1.8, 0.4
    x, y0, y1, z = w / 2.0, 0.0, h, d / 2.0
    verts = [
        (-x, y0, -z), (x, y0, -z), (x, y1, -z), (-x, y1, -z),
        (-x, y0, z), (x, y0, z), (x, y1, z), (-x, y1, z),
    ]
    idx = [
        4, 5, 6, 4, 6, 7, 1, 0, 3, 1, 3, 2, 5, 1, 2, 5, 2, 6,
        0, 4, 7, 0, 7, 3, 7, 6, 2, 7, 2, 3, 0, 1, 5, 0, 5, 4,
    ]
    positions = b"".join(struct.pack("<3f", *v) for v in verts)
    indices = b"".join(struct.pack("<H", i) for i in idx) + b"\x00\x00"
    weights = b"".join(struct.pack("<4f", 1.0, 0.0, 0.0, 0.0) for _ in verts)
    joints = b"".join(struct.pack("<4H", 0, 0, 0, 0) for _ in verts)
    ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    ibm = b"".join(struct.pack("<16f", *ident) for _ in range(4))
    bin_parts = [positions, indices, weights, joints, ibm]
    offsets = []
    total = 0
    for part in bin_parts:
        offsets.append(total)
        total += len(part)
    bin_data = b"".join(bin_parts)
    ang = math.radians(yaw_deg) / 2.0
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0, "scenes": [{"nodes": [0, 1, 2]}],
        "nodes": [
            {"name": "EyeBoxMesh", "mesh": 0, "skin": 0},
            {"name": "hip", "translation": [0, 0, 0]},
            {"name": "head", "translation": [0, 1.55, 0], "rotation": [0, math.sin(ang), 0, math.cos(ang)], "children": [3, 4]},
            {"name": "lEye", "translation": [0.032, 0, 0.035]},
            {"name": "rEye", "translation": [-0.032, 0, 0.035]},
        ],
        "meshes": [{"name": "Box", "primitives": [{
            "attributes": {"POSITION": 0, "WEIGHTS_0": 2, "JOINTS_0": 3},
            "indices": 1, "material": 0}]}],
        "skins": [{"inverseBindMatrices": 4, "skeleton": 1, "joints": [1, 2, 3, 4]}],
        "materials": [{"name": "BoxMat", "pbrMetallicRoughness": {
            "baseColorFactor": list(color), "metallicFactor": 0.1, "roughnessFactor": 0.45}}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 8, "type": "VEC3", "min": [-x, y0, -z], "max": [x, y1, z]},
            {"bufferView": 1, "componentType": 5123, "count": len(idx), "type": "SCALAR"},
            {"bufferView": 2, "componentType": 5126, "count": 8, "type": "VEC4"},
            {"bufferView": 3, "componentType": 5123, "count": 8, "type": "VEC4"},
            {"bufferView": 4, "componentType": 5126, "count": 4, "type": "MAT4"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offsets[0], "byteLength": len(positions), "target": 34962},
            {"buffer": 0, "byteOffset": offsets[1], "byteLength": len(indices), "target": 34963},
            {"buffer": 0, "byteOffset": offsets[2], "byteLength": len(weights), "target": 34962},
            {"buffer": 0, "byteOffset": offsets[3], "byteLength": len(joints), "target": 34962},
            {"buffer": 0, "byteOffset": offsets[4], "byteLength": len(ibm)},
        ],
        "buffers": [{"byteLength": len(bin_data)}],
    }
    jb = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bb = bin_data + b"\x00" * ((4 - len(bin_data) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    out = struct.pack("<III", 0x46546C67, 2, total)
    out += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    out += struct.pack("<II", len(bb), 0x004E4942) + bb
    return out


def main():
    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_viewer_camera_")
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

        box_path = os.path.join(work, "Camera Box.glb")
        with open(box_path, "wb") as f:
            f.write(make_box_glb(1.5, 1.8, 0.4))
        http_json("/api/import/paths", "POST", {"paths": [box_path]})
        model = wait_for(
            lambda: next((m for m in http_json("/api/models")["items"] if m["name"] == "Camera Box"), None),
            30, "camera box imported")
        viewer_url = base + "/view/" + model["id"] + "?t=" + token

        prof = os.path.join(work, "chrome-prof")
        chrome = subprocess.Popen([
            CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
            "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
            "--force-device-scale-factor=1", "--no-first-run", "--no-default-browser-check",
            "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
            "--window-size=1280,800", viewer_url,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def page_ws():
            data = json.loads(OPENER.open("http://127.0.0.1:%d/json" % DEBUG_PORT, timeout=5).read())
            for t in data:
                if t.get("type") == "page":
                    return t["webSocketDebuggerUrl"]
            return None

        ws = WS(wait_for(page_ws, 30, "chrome page target"))
        ws.call("Page.enable")

        def set_viewport(w, h):
            ws.call("Emulation.setDeviceMetricsOverride", {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False})

        def camera():
            return ws.ev("window.__MB_CAMERA && window.__MB_CAMERA()")

        def wait_ready():
            wait_for(lambda: ws.ev("document.readyState === 'complete' && window.__MB_VIEWER_READY === true && !!window.__MB_CAMERA && !!window.__MB_CAMERA().bounds"), 60, "viewer ready")

        set_viewport(1280, 800)
        wait_ready()
        cam = camera()
        assert cam["preset"] == "full", cam
        assert abs(cam["bounds"]["size"][0] - 1.5) < 0.01 and abs(cam["bounds"]["size"][1] - 1.8) < 0.01, cam["bounds"]
        assert ws.ev("document.getElementById('camFull').classList.contains('active') && !document.getElementById('camHalf').classList.contains('active')"), "full button active on load"
        # 初始为正面：镜头与目标同 x/y，只沿 +Z 后退。
        assert abs(cam["position"][0] - cam["target"][0]) < 1e-4 and abs(cam["position"][1] - cam["target"][1]) < 1e-4, cam
        assert cam["position"][2] > cam["target"][2], cam

        def vertical_fraction(cam, top_y, bottom_y):
            dist = math.dist(cam["position"], cam["target"])
            visible_h = 2.0 * dist * math.tan(math.radians(cam["fov"]) / 2.0)
            return (top_y - bottom_y) / visible_h

        frac = vertical_fraction(cam, 1.8, 0.0)
        assert 0.85 <= frac <= 0.91, frac
        # 全身所有包围盒角点都在画面内。
        for y in (0.0, 1.8):
            for x in (-0.75, 0.75):
                dist = cam["position"][2] - cam["target"][2]
                tanv = math.tan(math.radians(cam["fov"]) / 2.0)
                assert abs((x - cam["target"][0]) / (dist * tanv * cam["aspect"])) <= 1.0
                assert abs((y - cam["target"][1]) / (dist * tanv)) <= 1.0
        print("PASS  full-body preset is front-facing and fits the whole model with a small margin")

        # 半身：对焦于顶部三分之一中心，头到上腹部占用大部分窗口高度。
        ws.ev("document.getElementById('camHalf').click(); true")
        wait_for(lambda: ws.ev("window.__MB_CAMERA().preset === 'half'"), 5, "half preset")
        cam = camera()
        assert abs(cam["target"][1] - (1.8 - 1.8 / 6.0)) < 1e-3, cam
        assert abs(cam["position"][0] - cam["target"][0]) < 1e-4 and abs(cam["position"][1] - cam["target"][1]) < 1e-4, cam
        frac = vertical_fraction(cam, 1.8, 1.8 - 1.8 / 3.0)
        assert 0.9 <= frac <= 0.97, frac
        assert ws.ev("document.getElementById('camHalf').classList.contains('active') && document.getElementById('camHalf').getAttribute('aria-pressed') === 'true'")
        assert "半身" in ws.ev("document.getElementById('viewToast').textContent")
        print("PASS  half-body preset frames head-to-upper-abdomen from the front")

        # 缩小到关系网卡片大小：半身镜头应自动重新适配。
        before = cam
        set_viewport(435, 600)
        wait_for(lambda: abs(camera()["position"][2] - camera()["target"][2] - (before["position"][2] - before["target"][2])) > 0.05, 5, "half body refit on resize")
        cam = camera()
        assert cam["preset"] == "half" and cam["viewport"] == [435, 600], cam
        assert abs(cam["aspect"] - 435.0 / 600.0) < 1e-3, cam
        frac = vertical_fraction(cam, 1.8, 1.8 - 1.8 / 3.0)
        assert 0.65 <= frac <= 0.98, frac
        print("PASS  half-body preset auto-refits when the window becomes a small model card")

        # 回全身并在窄窗口验证全身边界仍完整。
        ws.ev("document.getElementById('camFull').click(); true")
        wait_for(lambda: ws.ev("window.__MB_CAMERA().preset === 'full'"), 5, "full preset again")
        cam = camera()
        frac = vertical_fraction(cam, 1.8, 0.0)
        assert frac < 0.8, frac
        tanv = math.tan(math.radians(cam["fov"]) / 2.0)
        dist = cam["position"][2] - cam["target"][2]
        for x in (-0.75, 0.75):
            assert abs((x - cam["target"][0]) / (dist * tanv * cam["aspect"])) <= 1.0
        print("PASS  full-body preset stays fully inside a narrow card")

        # 嵌入卡片：按钮在卡片内可见且不超出窗口。
        embed_url = viewer_url + "&embed=1"
        ws.call("Page.navigate", {"url": embed_url})
        wait_for(lambda: ws.ev("document.body.classList.contains('embed')"), 5, "embed mode")
        wait_ready()
        rect = ws.ev("""(function(){var r=document.getElementById('cameraSwitch').getBoundingClientRect();
          return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight,
            vis:getComputedStyle(document.getElementById('cameraSwitch')).display!=='none' && r.width>0 && r.height>0};})()""")
        assert rect["vis"] and rect["l"] >= 0 and rect["t"] >= 0 and rect["r"] <= rect["w"] and rect["b"] <= rect["h"], rect
        assert ws.ev("window.__MB_CAMERA().preset") == "full"
        assert ws.ev("window.__errs === undefined || window.__errs.length === 0")
        print("PASS  embedded model card shows the camera switch inside its small window")

        # 带眼骨的偏转模型：镜头应转到脸部正前方，而不是世界 +Z。
        eye_path = os.path.join(work, "Eye Camera Box.glb")
        with open(eye_path, "wb") as f:
            f.write(make_eye_box_glb(25.0))
        http_json("/api/import/paths", "POST", {"paths": [eye_path]})
        eye_model = wait_for(
            lambda: next((m for m in http_json("/api/models")["items"] if m["name"] == "Eye Camera Box"), None),
            30, "eye box imported")
        set_viewport(1280, 800)
        ws.call("Page.navigate", {"url": base + "/view/" + eye_model["id"] + "?t=" + token})
        wait_for(lambda: ws.ev("!document.body.classList.contains('embed') && document.readyState === 'complete'"), 10, "eye box viewer")
        wait_ready()
        cam = camera()
        eyes = cam.get("eyes")
        assert eyes is not None, cam
        assert eyes["distanceDelta"] < 1e-4, eyes
        dx = cam["position"][0] - cam["target"][0]
        dz = cam["position"][2] - cam["target"][2]
        ln = math.hypot(dx, dz)
        yaw = math.radians(25.0)
        assert abs(dx / ln - math.sin(yaw)) < 0.01 and abs(dz / ln - math.cos(yaw)) < 0.01, (dx / ln, dz / ln)
        assert abs(eyes["ndcLeft"][0] + eyes["ndcRight"][0]) < 1e-4, eyes
        assert abs(cam["position"][1] - cam["target"][1]) < 1e-4, cam
        ws.ev("document.getElementById('camHalf').click(); true")
        wait_for(lambda: ws.ev("window.__MB_CAMERA().preset === 'half'"), 5, "eye box half")
        cam = camera()
        eyes = cam["eyes"]
        assert eyes["distanceDelta"] < 1e-4, eyes
        assert abs(eyes["ndcLeft"][0] + eyes["ndcRight"][0]) < 1e-4, eyes
        assert abs(cam["position"][1] - eyes["mid"][1]) < 1e-4, (cam["position"], eyes["mid"])
        print("PASS  eye-bone tracking turns the camera to a yawed face with equal eye distances and centered symmetry")

        # 后台无头缩略图 (?thumb=1, 720x900) 同样使用全身正面取景。
        set_viewport(720, 900)
        ws.call("Page.navigate", {"url": base + "/view/" + eye_model["id"] + "?t=" + token + "&thumb=1"})
        wait_for(lambda: ws.ev("window.__THUMB_READY === true && !!window.__MB_CAMERA && !!window.__MB_CAMERA().eyes"), 30, "headless thumbnail ready")
        cam = camera()
        eyes = cam["eyes"]
        assert eyes["distanceDelta"] < 1e-4, eyes
        dx = cam["position"][0] - cam["target"][0]
        dz = cam["position"][2] - cam["target"][2]
        ln = math.hypot(dx, dz)
        assert abs(dx / ln - math.sin(yaw)) < 0.01 and abs(dz / ln - math.cos(yaw)) < 0.01, (dx / ln, dz / ln)
        assert abs(eyes["ndcLeft"][0] + eyes["ndcRight"][0]) < 1e-4, eyes
        frac = vertical_fraction(cam, 1.8, 0.0)
        assert 0.9 <= frac <= 0.95, frac
        tanv = math.tan(math.radians(cam["fov"]) / 2.0)
        dist = math.dist(cam["position"], cam["target"])
        assert abs(cam["position"][1] - cam["target"][1]) < 1e-4, cam
        assert abs((-0.5 - cam["target"][0]) / (dist * tanv * cam["aspect"])) <= 1.0
        assert abs((0.5 - cam["target"][0]) / (dist * tanv * cam["aspect"])) <= 1.0
        assert "thumb" in ws.ev("document.body.className"), ws.ev("document.body.className")
        print("PASS  headless thumbnail (?thumb=1) uses full-body front framing centered on the eyes")
        print("VIEWER CAMERA SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
