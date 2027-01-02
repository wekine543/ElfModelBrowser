"""Skin material default roughness self-test (isolated data + headless Chrome).

Checks:
  * a newly imported GLB whose material is in the 皮肤 group gets
    extras.mbDefaults.roughness = 0.50, while its GLB roughnessFactor and the
    original source file stay untouched;
  * non-skin materials do not get that default;
  * models already in the library are not modified by the import of new ones;
  * the viewer shows 0.5 for the skin material without an "adjusted" marker,
    saving a slider change writes only the user's roughness override, and
    「恢复默认」 returns to 0.5.

Usage:
  python tests/skin_roughness_selftest.py [--exe PATH] [--keep]
"""
import argparse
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from m2_ui_selftest import CHROME, OPENER, ROOT, WS, wait_for

DEBUG_PORT = 9351


def make_material_glb(material_name, roughness=0.37, extras=None):
    h = 0.5
    verts = [
        (-h, -h, -h), (h, -h, -h), (h, h, -h), (-h, h, -h),
        (-h, -h, h), (h, -h, h), (h, h, h), (-h, h, h),
    ]
    idx = [
        4, 5, 6, 4, 6, 7, 1, 0, 3, 1, 3, 2, 5, 1, 2, 5, 2, 6,
        0, 4, 7, 0, 7, 3, 7, 6, 2, 7, 2, 3, 0, 1, 5, 0, 5, 4,
    ]
    positions = b"".join(struct.pack("<3f", *v) for v in verts)
    indices = b"".join(struct.pack("<H", i) for i in idx) + b"\x00\x00"
    bin_data = positions + indices
    material = {
        "name": material_name,
        "pbrMetallicRoughness": {
            "baseColorFactor": [0.8, 0.55, 0.45, 1.0],
            "metallicFactor": 0.0,
            "roughnessFactor": roughness,
        },
    }
    if extras:
        material["extras"] = extras
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"name": "Cube", "primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
        "materials": [material],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(verts), "type": "VEC3",
             "min": [-h, -h, -h], "max": [h, h, h]},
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


def read_glb_json(path):
    data = open(path, "rb").read()
    assert data[:4] == b"glTF" and len(data) >= 20, path
    off = 12
    while off + 8 <= len(data):
        length, kind = struct.unpack_from("<II", data, off)
        if kind == 0x4E4F534A:
            return json.loads(data[off + 8:off + 8 + length].decode("utf-8"))
        off += 8 + length
    raise AssertionError("GLB JSON chunk missing: " + path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=os.path.join(ROOT, "publish", "ModelBrowser.exe"))
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    exe = os.path.abspath(args.exe)
    assert os.path.isfile(exe), exe

    work = os.path.join(tempfile.gettempdir(), "mb_skin_roughness")
    if os.path.isdir(work):
        shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    data_dir = os.path.join(work, "data")
    fix = os.path.join(work, "fixtures")
    os.makedirs(fix)
    old_skin_bytes = make_material_glb("Face-1", 0.37)
    old_id = "20261231-120000-abcd"
    old_dir = os.path.join(data_dir, "models", old_id)
    os.makedirs(old_dir)
    old_glb = os.path.join(old_dir, "model.glb")
    open(old_glb, "wb").write(old_skin_bytes)
    json.dump({
        "version": 1, "id": old_id, "name": "OldSkin", "sourceType": "glb",
        "sourceFile": "OldSkin.glb", "importedAt": "2026-12-31T12:00:00+08:00",
        "glb": {"file": "model.glb", "bytes": len(old_skin_bytes), "sha256": "",
                "vertices": 8, "triangles": 12, "meshes": 1, "materials": 1},
        "thumbnail": None,
    }, open(os.path.join(old_dir, "model.json"), "w", encoding="utf-8"))

    skin_bytes = make_material_glb("Face-1", 0.37)
    other_bytes = make_material_glb("CubeMat", 0.33)
    skin_src = os.path.join(fix, "NewSkin.glb")
    other_src = os.path.join(fix, "Other.glb")
    open(skin_src, "wb").write(skin_bytes)
    open(other_src, "wb").write(other_bytes)

    log = os.path.join(data_dir, "logs", "shell.log")
    env = os.environ.copy()
    env["MODELBROWSER_SETTINGS"] = os.path.join(work, "settings.json")
    app = subprocess.Popen([exe, "--data=" + data_dir], cwd=os.path.dirname(exe), env=env)
    chrome = None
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
            try:
                with OPENER.open(req, timeout=60) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except Exception:
                    return e.code, {"raw": raw}

        st, res = http_json("/api/import/paths", "POST", {"paths": [skin_src, other_src]})
        assert st == 200 and len(res["jobs"]) == 2, (st, res)
        wait_for(lambda: http_json("/api/import/jobs")[1].get("active") == 0, 120, "imports idle")
        st, res = http_json("/api/models")
        assert st == 200, (st, res)
        by_name = {m["name"]: m for m in res["items"]}
        assert {"OldSkin", "NewSkin", "Other"} <= set(by_name), list(by_name)
        skin_id = by_name["NewSkin"]["id"]
        other_id = by_name["Other"]["id"]

        # Newly imported skin model: baseline written, glTF factor and source untouched.
        skin_glb = os.path.join(data_dir, "models", skin_id, "model.glb")
        gltf = read_glb_json(skin_glb)
        mat = gltf["materials"][0]
        assert mat.get("extras", {}).get("mbDefaults") == {"roughness": 0.5}, mat
        assert mat["pbrMetallicRoughness"]["roughnessFactor"] == 0.37, mat
        assert open(skin_src, "rb").read() == skin_bytes, "source GLB must not be modified"
        rec = json.load(open(os.path.join(data_dir, "models", skin_id, "model.json"), encoding="utf-8"))
        import hashlib
        assert rec["glb"]["sha256"] == hashlib.sha256(open(skin_glb, "rb").read()).hexdigest()
        print("PASS  new skin material gets mbDefaults.roughness=0.50; GLB factor and source unchanged")

        other_glb = os.path.join(data_dir, "models", other_id, "model.glb")
        other_mat = read_glb_json(other_glb)["materials"][0]
        assert "mbDefaults" not in (other_mat.get("extras") or {}), other_mat
        assert open(other_glb, "rb").read() == other_bytes, "non-skin GLB should stay identical"
        print("PASS  non-skin materials receive no skin default and stay byte-identical")

        assert open(old_glb, "rb").read() == old_skin_bytes, "existing model must not be modified"
        old_mat = read_glb_json(old_glb)["materials"][0]
        assert "mbDefaults" not in (old_mat.get("extras") or {}), old_mat
        print("PASS  already-imported models keep their old default")

        # Viewer: 0.50 as untouched default, override saves, reset returns to 0.50.
        viewer_url = base + "/view/" + skin_id + "?t=" + token
        prof = os.path.join(work, "chrome-prof")
        chrome = subprocess.Popen([
            CHROME, "--headless=new", "--no-proxy-server", "--disable-extensions", "--hide-scrollbars",
            "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
            "--force-device-scale-factor=1", "--no-first-run", "--no-default-browser-check",
            "--remote-debugging-port=%d" % DEBUG_PORT, "--user-data-dir=" + prof,
            "--window-size=1280,900", viewer_url,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def page_ws():
            data = json.loads(OPENER.open("http://127.0.0.1:%d/json" % DEBUG_PORT, timeout=5).read())
            for t in data:
                if t.get("type") == "page":
                    return t["webSocketDebuggerUrl"]
            return None

        ws = WS(wait_for(page_ws, 30, "chrome page target"))
        ws.call("Page.enable")
        wait_for(lambda: ws.ev("document.readyState === 'complete' && window.__MB_VIEWER_READY === true && document.querySelectorAll('#mpList .mp-item').length >= 1"), 60, "viewer ready")

        expr = """(function () {
          var items = Array.prototype.slice.call(document.querySelectorAll('#mpList .mp-item'));
          var it = items.filter(function (x) {
            return x.querySelector('.mp-name').textContent === 'Face-1';
          })[0];
          if (!it) return null;
          it.querySelector('.mp-adjust').click();
          var rows = Array.prototype.slice.call(it.querySelectorAll('.mp-ed-row'));
          var r = rows.filter(function (x) {
            return x.querySelector('span').textContent === '粗糙度';
          })[0];
          return {
            value: r.querySelector('input').value,
            shown: r.querySelector('b').textContent,
            modified: !it.querySelector('.mp-mod').hidden
          };
        })()"""
        state = wait_for(lambda: ws.ev(expr), 10, "skin material editor")
        assert state == {"value": "0.5", "shown": "0.50", "modified": False}, state
        print("PASS  viewer shows skin roughness 0.50 as the untouched default")

        set_expr = """(function () {
          var it = Array.prototype.slice.call(document.querySelectorAll('#mpList .mp-item')).filter(function (x) {
            return x.querySelector('.mp-name').textContent === 'Face-1';
          })[0];
          var rows = Array.prototype.slice.call(it.querySelectorAll('.mp-ed-row'));
          var r = rows.filter(function (x) { return x.querySelector('span').textContent === '粗糙度'; })[0];
          var input = r.querySelector('input');
          input.value = '0.8';
          input.dispatchEvent(new Event('input', {bubbles: true}));
          return true;
        })()"""
        ws.ev(set_expr)
        materials_path = os.path.join(data_dir, "models", skin_id, "materials.json")

        def saved_override():
            if not os.path.isfile(materials_path):
                return None
            cfg = json.load(open(materials_path, encoding="utf-8"))
            return cfg if cfg.get("overrides", {}).get("Face-1", {}).get("roughness") == 0.8 else None

        cfg = wait_for(saved_override, 10, "roughness override saved")
        assert cfg["overrides"] == {"Face-1": {"roughness": 0.8}}, cfg
        print("PASS  slider change saves only the user's roughness override")

        ws.ev("""(function () {
          var it = Array.prototype.slice.call(document.querySelectorAll('#mpList .mp-item')).filter(function (x) {
            return x.querySelector('.mp-name').textContent === 'Face-1';
          })[0];
          it.querySelector('.mp-ed-foot button').click();
          return true;
        })()""")
        wait_for(lambda: not os.path.isfile(materials_path), 10, "override cleared")
        state = ws.ev(expr)
        assert state == {"value": "0.5", "shown": "0.50", "modified": False}, state
        print("PASS  reset returns the skin material to default roughness 0.50")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("SKIN ROUGHNESS SELFTEST PASS")


if __name__ == "__main__":
    main()
