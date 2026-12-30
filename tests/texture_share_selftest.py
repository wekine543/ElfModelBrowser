"""共享贴图库自测：外链 GLB、导入复用、查看页 LOD 高清升级、迁移、导出与清理。

用法：python tests/texture_share_selftest.py [--shot-dir docs] [--keep]
"""
import argparse
import base64
import hashlib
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
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9366


def png_bytes(w, h, rgba):
    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes(rgba) * w for _ in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def make_textured_glb(shared_png, unique_png):
    verts = [(-0.5, -0.5, 0.0), (0.5, -0.5, 0.0), (0.0, 0.5, 0.0)]
    uvs = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0)]
    pos = b"".join(struct.pack("<3f", *v) for v in verts)
    uv = b"".join(struct.pack("<2f", *v) for v in uvs)
    idx = struct.pack("<3H", 0, 1, 2)
    blobs = [pos, uv, idx, unique_png, shared_png]
    views = []
    bin_data = b""
    for i, blob in enumerate(blobs):
        while len(bin_data) % 4:
            bin_data += b"\x00"
        off = len(bin_data)
        bin_data += blob
        view = {"buffer": 0, "byteOffset": off, "byteLength": len(blob)}
        if i == 0 or i == 1:
            view["target"] = 34962
        elif i == 2:
            view["target"] = 34963
        views.append(view)
    while len(bin_data) % 4:
        bin_data += b"\x00"
    gltf = {
        "asset": {"version": "2.0", "generator": "ModelBrowser shared-texture selftest"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "TexturedTri"}],
        "meshes": [{"name": "Tri", "primitives": [{
            "attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": 2, "material": 0
        }]}],
        "materials": [{"name": "TriMat", "doubleSided": True, "pbrMetallicRoughness": {
            "baseColorTexture": {"index": 0}, "metallicFactor": 0.0, "roughnessFactor": 0.7
        }, "normalTexture": {"index": 1}}],
        "textures": [{"source": 0, "sampler": 0}, {"source": 1, "sampler": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}],
        "images": [
            {"bufferView": 3, "mimeType": "image/png", "name": "Unique"},
            {"bufferView": 4, "mimeType": "image/png", "name": "Body_Shared"},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [-0.5, -0.5, 0], "max": [0.5, 0.5, 0]},
            {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC2"},
            {"bufferView": 2, "componentType": 5123, "count": 3, "type": "SCALAR"},
        ],
        "bufferViews": views,
        "buffers": [{"byteLength": len(bin_data)}],
    }
    jb = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(bin_data)
    return (struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(jb), 0x4E4F534A) + jb +
            struct.pack("<II", len(bin_data), 0x004E4942) + bin_data)


def read_glb(path):
    with open(path, "rb") as f:
        magic, version, total = struct.unpack("<4sII", f.read(12))
        n, kind = struct.unpack("<II", f.read(8))
        gltf = json.loads(f.read(n))
        bin_len, bin_kind = struct.unpack("<II", f.read(8))
        bin_data = f.read(bin_len)
    return gltf, bin_data


def image_blobs(path):
    gltf, bin_data = read_glb(path)
    out = []
    for img in gltf.get("images", []):
        if "bufferView" in img:
            bv = gltf["bufferViews"][img["bufferView"]]
            out.append(bin_data[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]])
        else:
            out.append(None)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot-dir", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_texshare_")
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

        def http_bytes(path, token_ok=True):
            headers = {"X-MB-Token": token} if token_ok else {}
            req = urllib.request.Request(base + path, headers=headers)
            try:
                with OPENER.open(req, timeout=30) as r:
                    return r.status, r.read(), dict(r.headers)
            except urllib.error.HTTPError as e:
                return e.code, e.read(), dict(e.headers)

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
                with OPENER.open(req, timeout=60) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except Exception:
                    return e.code, {"raw": raw}

        def wait_idle():
            wait_for(lambda: http_json("/api/import/jobs")[1].get("active") == 0, 60, "import jobs idle")

        def wait_jobs_done():
            wait_for(lambda: http_json("/api/import/jobs")[1].get("active") == 0, 90, "imports + thumbnails idle")

        png_shared = png_bytes(24, 24, (80, 140, 220, 255))
        png_a = png_bytes(16, 16, (230, 70, 70, 255))
        png_b = png_bytes(16, 16, (70, 210, 120, 255))
        raw_a = make_textured_glb(png_shared, png_a)
        raw_b = make_textured_glb(png_shared, png_b)
        src_a = os.path.join(work, "Shared A.glb")
        src_b = os.path.join(work, "Shared B.glb")
        with open(src_a, "wb") as f:
            f.write(raw_a)
        with open(src_b, "wb") as f:
            f.write(raw_b)

        # 无令牌的共享贴图接口必须被拒绝；先触发表结构验证
        st, res = http_json("/api/textures/stats", token_ok=False)
        assert st == 401, (st, res)
        st, stats0 = http_json("/api/textures/stats")
        assert st == 200 and stats0["modelCount"] == 0 and stats0["storeFiles"] == 0, stats0
        print("PASS  texture stats endpoint starts empty and requires the session token")

        # ------------------------------------------------------ 导入与外置 --
        st, imp = http_json("/api/import/paths", "POST", {"paths": [src_a, src_b]})
        assert st == 200 and len(imp["jobs"]) == 2, (st, imp)
        wait_jobs_done()
        items = http_json("/api/models")[1]["items"]
        assert len(items) == 2, items
        by_name = {m["name"]: m for m in items}
        ma, mb = by_name["Shared A"], by_name["Shared B"]
        for m in (ma, mb):
            p = os.path.join(data_dir, "models", m["id"], "model.glb")
            gltf, _ = read_glb(p)
            assert gltf["images"] and all("uri" in im and "bufferView" not in im for im in gltf["images"]), gltf["images"]
            assert all(im["uri"].startswith("textures/") for im in gltf["images"])
            assert len(gltf["bufferViews"]) == 3 and len(gltf["accessors"]) == 3, gltf["bufferViews"]
        store_files = sorted(os.listdir(os.path.join(data_dir, "textures")))
        assert len(store_files) == 3, store_files
        assert all(re.match(r"^[0-9a-f]{64}\.png$", x) for x in store_files), store_files
        # 两个模型引用相同的 shared / 相同贴图哈希，但各自保留不同的唯一贴图
        ga, _ = read_glb(os.path.join(data_dir, "models", ma["id"], "model.glb"))
        gb, _ = read_glb(os.path.join(data_dir, "models", mb["id"], "model.glb"))
        assert ga["images"][1]["uri"] == gb["images"][1]["uri"], (ga["images"], gb["images"])
        assert ga["images"][0]["uri"] != gb["images"][0]["uri"]
        shared_name = ga["images"][1]["uri"].split("/", 1)[1]
        assert os.path.isfile(os.path.join(data_dir, "textures", shared_name))
        st, png, _ = http_bytes("/api/models/%s/file/textures/%s" % (ma["id"], shared_name))
        assert st == 200 and png == png_shared, (st, len(png))
        st, _, _ = http_bytes("/api/models/%s/file/textures/%s" % (ma["id"], shared_name), token_ok=False)
        assert st == 401, st
        st, stats = http_json("/api/textures/stats")
        assert stats["storeFiles"] == 3 and stats["embeddedImages"] == 0 and stats["externalImages"] == 4, stats
        assert stats["referencedStoreFiles"] == 3 and stats["unreferencedStoreFiles"] == 0, stats
        print("PASS  both textured GLBs import as external-image references; one shared PNG is stored once and served only with the token")

        # 独立 GLB 导出：重新内嵌外链贴图，字节和显示顺序保持一致
        st, out_raw, headers = http_bytes("/api/models/%s/export/standalone" % ma["id"])
        assert st == 200 and "attachment" in headers.get("Content-Disposition", ""), (st, headers)
        export_path = os.path.join(work, "standalone.glb")
        with open(export_path, "wb") as f:
            f.write(out_raw)
        gx, _ = read_glb(export_path)
        assert all("bufferView" in im and "uri" not in im for im in gx["images"]), gx["images"]
        blobs = image_blobs(export_path)
        assert blobs == [png_a, png_shared], [len(x) for x in blobs]
        print("PASS  standalone export embeds the shared textures again in the original image order")

        # 恢复一个内嵌 GLB，模拟旧模型需要迁移；随后由界面执行迁移
        a_glb = os.path.join(data_dir, "models", ma["id"], "model.glb")
        with open(a_glb, "wb") as f:
            f.write(raw_a)
        st, stats = http_json("/api/textures/stats")
        assert stats["embeddedImages"] == 2 and stats["potentialSavingsBytes"] >= len(png_shared), stats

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
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length === 4"), 20, "library ready")
        ws.ev("document.querySelector('#libTabs button[data-tab=\"models\"]').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('tabModelCount').textContent === '2' && !document.getElementById('storageBtn').hidden"), 20, "models tab with storage button")
        assert ws.ev("document.getElementById('storageBtn').offsetParent !== null"), "storage button visible on model tab"
        wait_for(lambda: ws.ev("document.querySelectorAll('.card').length === 2 && document.querySelectorAll('.card-actions button[data-act=\"exportGlb\"]').length === 2"), 10, "standalone export actions")
        ws.ev("document.getElementById('storageBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '共享贴图存储' && document.querySelectorAll('#texStats .tex-card').length === 5"), 20, "storage modal stats")
        info = ws.ev("({cards: Array.prototype.map.call(document.querySelectorAll('#texStats .tex-card'), function(c){return c.innerText;}), migrate: !!document.getElementById('texMigrate'), cleanup: !!document.getElementById('texCleanup')})")
        assert info["migrate"], info
        assert any("仍内嵌的贴图" in c and "2 张" in c for c in info["cards"]), info["cards"]
        print("PASS  storage modal shows model/shared/embedded/unreferenced/backup stats and offers migration")
        shot("texture-storage-before.png")
        ws.ev("document.getElementById('texMigrate').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('texProgress').hidden"), 5, "migration progress shown")
        wait_for(lambda: ws.ev("!document.getElementById('texResult').classList.contains('err') && !document.getElementById('texResult').hidden && document.getElementById('texResult').textContent.indexOf('已优化') >= 0"), 90, "migration finished in UI")
        # 界面中的迁移结果与磁盘状态、备份和 model.json 一致
        wait_for(lambda: http_json("/api/textures/status")[1].get("busy") is False, 30, "migration service idle")
        gaft, _ = read_glb(a_glb)
        assert all("uri" in im for im in gaft["images"]), gaft["images"]
        backup_a = None
        backups_root = os.path.join(data_dir, "backups")
        for r, _, fs in os.walk(backups_root):
            for fn in fs:
                p = os.path.join(r, fn)
                if os.path.basename(r) == ma["id"] and fn == "model.glb":
                    backup_a = p
        assert backup_a and open(backup_a, "rb").read() == raw_a, backup_a
        rec = json.load(open(os.path.join(data_dir, "models", ma["id"], "model.json"), encoding="utf-8"))
        assert rec["glb"]["bytes"] == os.path.getsize(a_glb)
        assert rec["glb"]["sha256"] == hashlib.sha256(open(a_glb, "rb").read()).hexdigest()
        backups = http_json("/api/textures/stats")[1]
        assert backups["embeddedImages"] == 0 and backups["backupFiles"] >= 1 and backups["backupBytes"] == len(raw_a), backups
        print("PASS  UI migration externalizes the legacy GLB, writes a backup, refreshes the record and reports zero embedded images")

        # 删除迁移备份（走界面确认流程）
        wait_for(lambda: ws.ev("!!document.getElementById('texDeleteBackups')"), 10, "delete backup action")
        ws.ev("document.getElementById('texDeleteBackups').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '删除迁移备份'"), 5, "backup confirmation")
        ws.ev("document.getElementById('texBackupConfirm').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '共享贴图存储' && document.querySelectorAll('#texStats .tex-card').length === 5"), 20, "storage modal reopened after backup delete")
        assert not os.path.exists(backups_root), os.listdir(backups_root) if os.path.isdir(backups_root) else None
        assert http_json("/api/textures/stats")[1]["backupFiles"] == 0
        print("PASS  backup deletion confirmation removes data/backups and refreshes statistics")

        # 关闭存储弹窗
        ws.ev("document.querySelector('#modalFoot button').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 5, "storage modal closed")

        # ----------------------------------------------- 查看页：外链 + LOD --
        # 把 B 的外链 GLB 作为 A 的 LOD，两个 GLB 的图片顺序对齐、贴图字节不同，
        # 验证查看页会从共享库拉取完整贴图并完成渐进式替换。
        lod_target = os.path.join(data_dir, "models", ma["id"], "model_lod.glb")
        shutil.copyfile(os.path.join(data_dir, "models", mb["id"], "model.glb"), lod_target)
        viewer_url = base + "/view/" + ma["id"] + "?t=" + token
        ws.call("Page.navigate", {"url": viewer_url})
        wait_for(lambda: ws.ev("document.readyState === 'complete' && window.__MB_VIEWER_READY === true"), 60, "external-texture viewer ready")
        wait_for(lambda: ws.ev("!!window.__MB_TEX_UPGRADE && window.__MB_TEX_UPGRADE.stage === 'done' && window.__MB_TEX_UPGRADE.total >= 2 && window.__MB_TEX_UPGRADE.done === window.__MB_TEX_UPGRADE.total"), 45, "external LOD texture upgrade done")
        up = ws.ev("({stage: window.__MB_TEX_UPGRADE.stage, done: window.__MB_TEX_UPGRADE.done, total: window.__MB_TEX_UPGRADE.total, tex: window.__MB_TEX_UPGRADE.previewTextures})")
        assert up["done"] == up["total"] == 2 and up["tex"] >= 2, up
        resources = ws.ev("performance.getEntriesByType('resource').map(function(r){return r.name;})")
        assert any("/file/textures/" in r for r in resources), resources
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  viewer loads external textures and completes full-resolution LOD upgrade (%d/%d images)" % (up["done"], up["total"]))
        shot("texture-viewer-lod.png")

        # 删除 LOD 与 B，制造一张未引用贴图；回到模型页测试清理
        os.remove(lod_target)
        st, dele = http_json("/api/models/" + mb["id"], "DELETE")
        assert st == 200 and dele.get("ok"), (st, dele)
        ws.call("Page.navigate", {"url": base + "/"})
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length === 4"), 20, "library reloaded")
        ws.ev("document.querySelector('#libTabs button[data-tab=\"models\"]').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('tabModelCount').textContent === '1'"), 15, "one model remains")
        ws.ev("document.getElementById('storageBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '共享贴图存储' && !!document.getElementById('texCleanup')"), 20, "cleanup action visible")
        st, stats = http_json("/api/textures/stats")
        assert stats["unreferencedStoreFiles"] == 1 and stats["referencedStoreFiles"] == 2, stats
        ws.ev("document.getElementById('texCleanup').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '清理未引用贴图'"), 5, "cleanup confirmation")
        ws.ev("document.getElementById('texCleanupConfirm').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '共享贴图存储' && document.querySelectorAll('#texStats .tex-card').length === 5 && !document.getElementById('texCleanup')"), 20, "storage modal reopened after cleanup")
        st, stats = http_json("/api/textures/stats")
        assert stats["storeFiles"] == 2 and stats["unreferencedStoreFiles"] == 0 and stats["referencedStoreFiles"] == 2, stats
        assert len(os.listdir(os.path.join(data_dir, "textures"))) == 2
        print("PASS  UI cleanup moves only the unreferenced texture to the recycle bin and keeps both referenced textures")
        shot("texture-storage-after.png")

    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("TEXTURE SHARE SELFTEST PASS")


if __name__ == "__main__":
    main()
