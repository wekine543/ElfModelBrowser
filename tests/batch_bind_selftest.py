"""批量绑定模型自测：按模型名包含角色英文名匹配候选、展示头像与缩略图、确认后批量绑定。

用法：MB_BATCH_SHOT=shot.png python tests/batch_bind_selftest.py
"""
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

DEBUG_PORT = 9365


def main():
    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_batch_bind_")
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

        graph = http_json("/api/graph")
        char_by_name = {c["name"]: c for c in graph["characters"]}
        younghwa = char_by_name["younghwa"]
        sarah = char_by_name["sarah"]
        riri = char_by_name["riri"]
        an = char_by_name["an"]

        def import_cube(filename, color):
            path = os.path.join(work, filename)
            with open(path, "wb") as f:
                f.write(make_cube_glb(size=0.5, color=color))
            http_json("/api/import/paths", "POST", {"paths": [path]})
            name = os.path.splitext(filename)[0]
            return wait_for(
                lambda: next((m for m in http_json("/api/models")["items"]
                              if m["name"] == name and m.get("hasThumbnail")), None),
                60, "model %s imported with thumbnail" % name)

        # D 先导入并绑定到 younghwa，用来同时验证「当前绑定会被更换」与「模型已绑定给其他角色」。
        model_d = import_cube("gajijaji riri elf.glb", (0.92, 0.52, 0.28, 1.0))
        model_a = import_cube("younghwa test cube.glb", (0.36, 0.56, 0.92, 1.0))
        model_b = import_cube("sarah test cube.glb", (0.46, 0.82, 0.42, 1.0))
        model_c = import_cube("riri alt cube.glb", (0.82, 0.42, 0.78, 1.0))
        model_e = import_cube("dancing cube.glb", (0.82, 0.82, 0.36, 1.0))
        http_json("/api/characters/%s/bind" % younghwa["id"], "POST", {"modelId": model_d["id"]})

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
        wait_for(lambda: ws.ev("document.querySelector('.g-node[data-id=%s]').classList.contains('has-model')" % json.dumps(younghwa["id"])), 10, "pre-bound node")
        assert ws.ev("!!document.getElementById('batchBindBtn') && document.getElementById('batchBindBtn').offsetParent !== null"), "batch bind button must be visible in characters mode"
        assert ws.ev("document.getElementById('batchBindBtn').textContent") == "批量绑定模型"

        ws.ev("window.MBGraph.selectById(%s); true" % json.dumps(sarah["id"]))
        wait_for(lambda: ws.ev("!document.getElementById('graphDetail').hidden"), 10, "sarah detail shown")
        ws.ev("document.getElementById('batchBindBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '批量绑定模型'"), 10, "batch bind modal")
        wait_for(lambda: ws.ev("document.querySelectorAll('#batchBindBoard .bb-item').length === 4"), 10, "four candidate rows")
        wait_for(lambda: ws.ev("""(function(){
          var imgs = document.querySelectorAll('#batchBindBoard .bb-item img');
          if (!imgs.length) return false;
          for (var i = 0; i < imgs.length; i++) { if (!imgs[i].complete || !imgs[i].naturalWidth) return false; }
          return true;
        })()"""), 20, "batch bind images loaded")

        info = ws.ev("""(function(){
          var rows = [];
          document.querySelectorAll('#batchBindBoard .bb-item').forEach(function(item){
            var opts = [];
            item.querySelectorAll('.bb-opt').forEach(function(btn){
              var img = btn.querySelector('.bb-mthumb img');
              opts.push({
                sel: btn.classList.contains('sel'),
                name: btn.querySelector('.bb-mname').textContent,
                mark: btn.querySelector('.bb-hl') ? btn.querySelector('.bb-hl').textContent : '',
                tags: Array.prototype.map.call(btn.querySelectorAll('.bb-tag'), function(t){ return t.textContent; }),
                thumb: img ? img.getAttribute('src') : '',
                thumbLoaded: !!(img && img.complete && img.naturalWidth > 0),
                thumbH: img ? img.getBoundingClientRect().height : 0
              });
            });
            var av = item.querySelector('.bb-av img');
            rows.push({
              cid: item.getAttribute('data-cid'),
              on: item.classList.contains('on'),
              checked: item.querySelector('.bb-check').checked,
              cn: item.querySelector('.bb-cn').textContent,
              en: item.querySelector('.bb-en').textContent,
              cur: item.querySelector('.bb-cur') ? item.querySelector('.bb-cur').textContent : '',
              avatar: av ? av.getAttribute('src') : '',
              avatarLoaded: !!(av && av.complete && av.naturalWidth > 0),
              avatarW: av ? av.getBoundingClientRect().width : 0,
              opts: opts
            });
          });
          var rowsByCid = {};
          rows.forEach(function(r){ rowsByCid[r.cid] = r; });
          return {
            rowsByCid: rowsByCid,
            summary: document.querySelector('.bb-summary').innerText,
            pickCount: document.getElementById('bbPickCount').textContent,
            confirmText: document.getElementById('bbConfirm').textContent,
            confirmDisabled: document.getElementById('bbConfirm').disabled,
            modalWidth: document.querySelector('.modal.bb-modal').getBoundingClientRect().width,
            bodyScrollable: document.querySelector('.bb-modal .modal-body').scrollHeight >= document.querySelector('.bb-modal .modal-body').clientHeight
          };
        })()""")
        by_cid = info["rowsByCid"]
        assert len(by_cid) == 4, list(by_cid)
        # younghwa：已有绑定（D），候选 A 默认不勾选，并提示当前绑定与整词匹配高亮。
        y = by_cid[younghwa["id"]]
        assert y["on"] is False and y["checked"] is False and "gajijaji riri elf" in y["cur"], y
        assert y["avatar"].startswith("/graph/avatars/") and y["avatarLoaded"] and y["avatarW"] > 30, y
        assert len(y["opts"]) == 1 and y["opts"][0]["name"] == "younghwa test cube", y
        assert y["opts"][0]["mark"] == "younghwa" and "整词匹配" in y["opts"][0]["tags"], y["opts"]
        assert "/api/models/%s/thumb?" % model_a["id"] in y["opts"][0]["thumb"] and y["opts"][0]["thumbLoaded"] and y["opts"][0]["thumbH"] > 30, y["opts"]
        # sarah：未绑定，默认勾选。
        s = by_cid[sarah["id"]]
        assert s["on"] is True and s["checked"] is True and s["cur"] == "", s
        assert s["avatarLoaded"] and s["opts"][0]["name"] == "sarah test cube" and s["opts"][0]["mark"] == "sarah", s
        assert s["opts"][0]["thumbLoaded"] and "/api/models/%s/thumb?" % model_b["id"] in s["opts"][0]["thumb"], s["opts"]
        # riri：两个候选（C 未被占用排前并默认选中；D 已绑定给英华，标注冲突）。
        r = by_cid[riri["id"]]
        assert r["on"] is True and r["checked"] is True, r
        assert [o["name"] for o in r["opts"]] == ["riri alt cube", "gajijaji riri elf"], r["opts"]
        assert r["opts"][0]["sel"] is True and r["opts"][1]["sel"] is False, r["opts"]
        assert r["opts"][0]["mark"] == "riri" and "整词匹配" in r["opts"][0]["tags"], r["opts"][0]
        assert "已绑定给 英华" in r["opts"][1]["tags"], r["opts"][1]
        assert r["opts"][0]["thumbLoaded"] and r["opts"][1]["thumbLoaded"], r["opts"]
        # an：仅部分包含（dancing 里出现 an），默认不勾选并标注弱匹配。
        a = by_cid[an["id"]]
        assert a["on"] is False and a["checked"] is False, a
        assert "部分包含" in a["opts"][0]["tags"] and a["opts"][0]["mark"] == "an", a["opts"]
        assert a["avatarLoaded"] and a["opts"][0]["thumbLoaded"], a
        assert info["pickCount"] == "2" and info["confirmText"] == "确认绑定（2 位）" and info["confirmDisabled"] is False, info
        assert "找到 4 位人物" in info["summary"] and "模型名包含角色英文名" in info["summary"], info["summary"]
        assert info["modalWidth"] <= 800, info
        print("PASS  batch-bind modal lists 4 matched characters with avatars, model thumbnails, highlighted names and default checks")

        shot_path = os.environ.get("MB_BATCH_SHOT")
        if shot_path:
            time.sleep(0.4)
            data = ws.call("Page.captureScreenshot", {"format": "png"})
            with open(shot_path, "wb") as f:
                f.write(base64.b64decode(data["data"]))
            print("shot", shot_path)

        # 交互：切换 riri 的模型到第二项（D），勾选 younghwa（更换当前绑定），计数与按钮同步。
        pick = ws.ev("""(function(){
          var ririCid = %s, younghwaCid = %s;
          var ririRow = document.querySelector('.bb-item[data-cid="' + ririCid + '"]');
          ririRow.querySelectorAll('.bb-opt')[1].click();
          var switched = {
            selIdx: Array.prototype.findIndex.call(ririRow.querySelectorAll('.bb-opt'), function(b){ return b.classList.contains('sel'); }),
            stillChecked: ririRow.querySelector('.bb-check').checked,
            stillOn: ririRow.classList.contains('on')
          };
          var yRow = document.querySelector('.bb-item[data-cid="' + younghwaCid + '"]');
          yRow.querySelector('.bb-check').click();
          return {
            switched: switched,
            yChecked: yRow.querySelector('.bb-check').checked,
            yOn: yRow.classList.contains('on'),
            pickCount: document.getElementById('bbPickCount').textContent,
            confirmText: document.getElementById('bbConfirm').textContent,
            confirmDisabled: document.getElementById('bbConfirm').disabled,
            allChecked: document.getElementById('bbCheckAll').checked,
            allIndeterminate: document.getElementById('bbCheckAll').indeterminate
          };
        })()""" % (json.dumps(riri["id"]), json.dumps(younghwa["id"])))
        assert pick["switched"] == {"selIdx": 1, "stillChecked": True, "stillOn": True}, pick
        assert pick["yChecked"] is True and pick["yOn"] is True and pick["pickCount"] == "3", pick
        assert pick["confirmText"] == "确认绑定（3 位）" and pick["confirmDisabled"] is False, pick
        assert pick["allChecked"] is False and pick["allIndeterminate"] is True, pick
        print("PASS  switching a character's model and checking a row updates the selection count and button")

        # 全选 / 取消全选。
        all_state = ws.ev("""(function(){
          var all = document.getElementById('bbCheckAll');
          all.click();
          var on = { count: document.getElementById('bbPickCount').textContent,
                     text: document.getElementById('bbConfirm').textContent,
                     checked: document.querySelectorAll('#batchBindBoard .bb-check:checked').length };
          all.click();
          var off = { count: document.getElementById('bbPickCount').textContent,
                      disabled: document.getElementById('bbConfirm').disabled,
                      checked: document.querySelectorAll('#batchBindBoard .bb-check:checked').length };
          return { on: on, off: off };
        })()""")
        assert all_state["on"] == {"count": "4", "text": "确认绑定（4 位）", "checked": 4}, all_state
        assert all_state["off"] == {"count": "0", "disabled": True, "checked": 0}, all_state
        print("PASS  select-all toggles every row and disables confirm when nothing is selected")

        # 重新勾选 3 位并确认绑定。
        ws.ev("""(function(){
          document.querySelector('.bb-item[data-cid="%s"] .bb-check').click();
          document.querySelector('.bb-item[data-cid="%s"] .bb-check').click();
          document.querySelector('.bb-item[data-cid="%s"] .bb-check').click();
          return true;
        })()""" % (younghwa["id"], sarah["id"], riri["id"]))
        assert ws.ev("document.getElementById('bbConfirm').textContent") == "确认绑定（3 位）"
        ws.ev("document.getElementById('bbConfirm').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 20, "batch bind finished")
        bindings = http_json("/api/graph")["bindings"]
        assert bindings[younghwa["id"]]["modelId"] == model_a["id"], bindings.get(younghwa["id"])
        assert bindings[sarah["id"]]["modelId"] == model_b["id"], bindings.get(sarah["id"])
        assert bindings[riri["id"]]["modelId"] == model_d["id"], bindings.get(riri["id"])
        assert an["id"] not in bindings, bindings
        assert ws.ev("document.getElementById('toast').textContent") == "已为 3 位人物绑定模型"
        for cid in (younghwa["id"], sarah["id"], riri["id"]):
            assert ws.ev("document.querySelector('.g-node[data-id=%s]').classList.contains('has-model')" % json.dumps(cid)), cid
        assert not ws.ev("document.querySelector('.g-node[data-id=%s]').classList.contains('has-model')" % json.dumps(an["id"]))
        wait_for(lambda: ws.ev("document.getElementById('graphDetail').innerText.indexOf('sarah test cube') >= 0"), 10, "sidebar reflects new binding")
        detail = ws.ev("document.getElementById('graphDetail').innerText")
        assert "已绑定" in detail and "尚未绑定模型" not in detail, detail
        assert "已绑定模型 3" in ws.ev("document.getElementById('graphHud').innerText"), ws.ev("document.getElementById('graphHud').innerText")
        with open(os.path.join(data_dir, "characters", "bindings.json"), encoding="utf-8") as f:
            saved = json.load(f)["bindings"]
        assert saved[sarah["id"]]["modelId"] == model_b["id"] and saved[riri["id"]]["modelId"] == model_d["id"], saved
        print("PASS  confirming binds the chosen models, updates nodes/sidebar/HUD, and persists bindings.json")

        # 再次打开：已绑定的组合不再出现；仅剩 riri 未选候选（已绑定其他模型）、an 弱匹配，均未勾选。
        ws.ev("document.getElementById('batchBindBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.querySelectorAll('#batchBindBoard .bb-item').length === 2"), 10, "reopened modal rows")
        info2 = ws.ev("""(function(){
          var out = {};
          document.querySelectorAll('#batchBindBoard .bb-item').forEach(function(item){
            out[item.getAttribute('data-cid')] = {
              on: item.classList.contains('on'),
              cur: item.querySelector('.bb-cur') ? item.querySelector('.bb-cur').textContent : '',
              opt: item.querySelector('.bb-mname').textContent
            };
          });
          return { rows: out, pickCount: document.getElementById('bbPickCount').textContent,
                   confirmDisabled: document.getElementById('bbConfirm').disabled };
        })()""")
        assert list(info2["rows"].keys()) and set(info2["rows"].keys()) == {riri["id"], an["id"]}, info2
        assert info2["rows"][riri["id"]]["on"] is False and "gajijaji riri elf" in info2["rows"][riri["id"]]["cur"], info2
        assert info2["rows"][an["id"]]["on"] is False and info2["rows"][an["id"]]["opt"] == "dancing cube", info2
        assert info2["pickCount"] == "0" and info2["confirmDisabled"] is True, info2
        print("PASS  reopening excludes already-bound pairs and leaves only unchecked remaining candidates")

        ws.ev("document.querySelector('#modalFoot button').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 5, "closed modal")
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("BATCH BIND SELFTEST PASS")
    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
