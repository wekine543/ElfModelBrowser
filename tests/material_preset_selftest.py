"""Global material preset self-test (isolated data + headless Chrome).

Checks:
  * GET/PUT /api/material-presets validates payloads and stores presets in
    data/config/material-presets.json keyed by material id (GLB material name);
  * saving merges by material id: new ids are added, same ids overwrite, other
    existing preset ids are kept;
  * newly imported models automatically receive only the presets whose
    material id exists in that model; models without matching ids get no
    materials.json, and models already in the library stay untouched;
  * viewer「存为全局预设」button saves the current model's adjusted materials
    and reports added/overwritten counts in the toast.

Usage:
  python tests/material_preset_selftest.py [--exe PATH] [--keep]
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

DEBUG_PORT = 9381


def make_materials_glb(material_names, roughness=0.4):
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
    materials = []
    primitives = []
    for i, name in enumerate(material_names):
        materials.append({
            "name": name,
            "pbrMetallicRoughness": {
                "baseColorFactor": [0.8, 0.55, 0.45, 1.0],
                "metallicFactor": 0.0,
                "roughnessFactor": roughness,
            },
        })
        primitives.append({"attributes": {"POSITION": 0}, "indices": 1, "material": i})
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"name": "Cube", "primitives": primitives}],
        "materials": materials,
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", default=os.path.join(ROOT, "publish", "ModelBrowser.exe"))
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    exe = os.path.abspath(args.exe)
    assert os.path.isfile(exe), exe

    work = os.path.join(tempfile.gettempdir(), "mb_material_preset")
    if os.path.isdir(work):
        shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    data_dir = os.path.join(work, "data")
    fix = os.path.join(work, "fixtures")
    os.makedirs(fix)

    # Model already in the library before any preset exists: must stay untouched.
    old_bytes = make_materials_glb(["m00_Legs-1"], 0.4)
    old_id = "20261231-120000-dddd"
    old_dir = os.path.join(data_dir, "models", old_id)
    os.makedirs(old_dir)
    old_glb = os.path.join(old_dir, "model.glb")
    open(old_glb, "wb").write(old_bytes)
    json.dump({
        "version": 1, "id": old_id, "name": "OldModel", "sourceType": "glb",
        "sourceFile": "OldModel.glb", "importedAt": "2026-12-31T12:00:00+08:00",
        "glb": {"file": "model.glb", "bytes": len(old_bytes), "sha256": "",
                "vertices": 8, "triangles": 12, "meshes": 1, "materials": 1},
        "thumbnail": None,
    }, open(os.path.join(old_dir, "model.json"), "w", encoding="utf-8"))

    fixtures = {
        "ModelA": make_materials_glb(["m00_Legs-1", "m01_Face-1"], 0.37),
        "ModelB": make_materials_glb(["m00_Legs-1", "m02_Other"], 0.37),
        "ModelC": make_materials_glb(["m05_Unique"], 0.37),
        "ModelE": make_materials_glb(["m00_Legs-1", "m01_Face-1"], 0.39),
    }
    paths = {}
    for name, raw in fixtures.items():
        p = os.path.join(fix, name + ".glb")
        open(p, "wb").write(raw)
        paths[name] = p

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
                data = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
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

        def import_models(names):
            st, res = http_json("/api/import/paths", "POST", {"paths": [paths[n] for n in names]})
            assert st == 200 and len(res["jobs"]) == len(names), (st, res)
            wait_for(lambda: http_json("/api/import/jobs")[1].get("active") == 0, 180, "imports idle")
            st, res = http_json("/api/models")
            assert st == 200, (st, res)
            return {m["name"]: m["id"] for m in res["items"]}

        preset_path = os.path.join(data_dir, "config", "material-presets.json")

        st, res = http_json("/api/material-presets")
        assert st == 200 and res.get("overrides") == {} and not os.path.exists(preset_path), (st, res)
        st, res = http_json("/api/material-presets", "PUT", "{bad json")
        assert st == 400, (st, res)
        st, res = http_json("/api/material-presets", "PUT", {"version": 1, "overrides": {
            "m00_Legs-1": {"roughness": 2.0}}})
        assert st == 400, (st, res)
        st, res = http_json("/api/material-presets", "PUT", {"version": 1, "overrides": {}})
        assert st == 400, (st, res)
        print("PASS  GET/PUT /api/material-presets validates payloads")

        ids = import_models(["ModelA"])
        a_id = ids["ModelA"]
        ov_a = {
            "m00_Legs-1": {"roughness": 0.62, "reflect": 1.4},
            "m01_Face-1": {"opacity": 0.7},
        }
        st, res = http_json("/api/models/%s/materials" % a_id, "PUT", {"version": 1, "overrides": ov_a})
        assert st == 200 and res["overrides"] == ov_a, (st, res)

        st, res = http_json("/api/material-presets", "PUT", {"version": 1, "overrides": ov_a})
        assert st == 200 and res == {"saved": 2, "added": 2, "overwritten": 0, "total": 2}, (st, res)
        preset_file = json.load(open(preset_path, encoding="utf-8"))
        assert preset_file["overrides"] == ov_a, preset_file
        print("PASS  saving model materials creates global presets keyed by material id")

        ids = import_models(["ModelB", "ModelC"])
        b_id, c_id = ids["ModelB"], ids["ModelC"]

        b_cfg = json.load(open(os.path.join(data_dir, "models", b_id, "materials.json"), encoding="utf-8"))
        assert b_cfg["overrides"] == {"m00_Legs-1": {"roughness": 0.62, "reflect": 1.4}}, b_cfg
        print("PASS  newly imported model auto-applies only matching material-id presets")

        assert not os.path.exists(os.path.join(data_dir, "models", c_id, "materials.json")), "unmatched model"
        assert not os.path.exists(os.path.join(data_dir, "models", old_id, "materials.json")), "old model"
        assert open(old_glb, "rb").read() == old_bytes, "existing model GLB must stay untouched"
        for name in ("ModelA", "ModelB", "ModelC", "ModelE"):
            assert open(paths[name], "rb").read() == fixtures[name], "source GLB modified: " + name
        print("PASS  unmatched / already-existing models are untouched and sources stay intact")

        # Model B has the same material id and saves again: overwrite only that id.
        ov_b = {"m00_Legs-1": {"roughness": 0.81}}
        st, res = http_json("/api/models/%s/materials" % b_id, "PUT", {"version": 1, "overrides": ov_b})
        assert st == 200, (st, res)
        st, res = http_json("/api/material-presets", "PUT", {"version": 1, "overrides": ov_b})
        assert st == 200 and res == {"saved": 1, "added": 0, "overwritten": 1, "total": 2}, (st, res)
        preset_file = json.load(open(preset_path, encoding="utf-8"))
        assert preset_file["overrides"] == {
            "m00_Legs-1": {"roughness": 0.81},
            "m01_Face-1": {"opacity": 0.7},
        }, preset_file
        print("PASS  same material id overwrites its preset while other ids are kept")

        ids = import_models(["ModelE"])
        e_id = ids["ModelE"]
        e_cfg = json.load(open(os.path.join(data_dir, "models", e_id, "materials.json"), encoding="utf-8"))
        assert e_cfg["overrides"] == {
            "m00_Legs-1": {"roughness": 0.81},
            "m01_Face-1": {"opacity": 0.7},
        }, e_cfg
        print("PASS  later import receives the overwritten preset plus the untouched ones")

        # Viewer button: saving model A overwrites both ids with A's adjustments.
        viewer_url = base + "/view/" + a_id + "?t=" + token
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
        wait_for(lambda: ws.ev("document.readyState === 'complete' && window.__MB_VIEWER_READY === true && document.querySelectorAll('#mpList .mp-item').length >= 2 && !!document.getElementById('mpSavePreset')"), 60, "viewer ready")
        title = ws.ev("document.getElementById('mpSavePreset').title")
        assert "自动套用" in title and "覆盖" in title, title
        ws.ev("document.getElementById('mpSavePreset').click(); true")
        toast = wait_for(lambda: ws.ev("(function(){var el=document.getElementById('viewToast');return el.hidden?'':el.textContent;})()") or None, 10, "preset toast")
        assert toast == "已存为全局预设：2 项材质，覆盖 2 项，共 2 项", toast
        wait_for(lambda: json.load(open(preset_path, encoding="utf-8"))["overrides"].get("m00_Legs-1", {}).get("roughness") == 0.62, 10, "preset overwritten from viewer")
        preset_file = json.load(open(preset_path, encoding="utf-8"))
        assert preset_file["overrides"] == ov_a, preset_file
        print("PASS  viewer「存为全局预设」saves current model materials and reports overwrite count")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("MATERIAL PRESET SELFTEST PASS")


if __name__ == "__main__":
    main()
