"""人物卡中文名同步自测：导入同步关系网名称，并兼容已经不同步的旧数据。

用法：python tests/cards_name_sync_selftest.py
"""
import csv
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from m2_ui_selftest import OPENER, wait_for  # noqa: E402


def main():
    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_card_names_")
    data_dir = os.path.join(work, "data")
    characters_dir = os.path.join(data_dir, "characters")
    os.makedirs(characters_dir, exist_ok=True)
    # 模拟旧版导入留下的不一致状态：关系网已保存「宋伊」，人物卡姓名栏仍是「松伊」。
    with open(os.path.join(characters_dir, "custom.json"), "w", encoding="utf-8") as f:
        json.dump({
            "version": 1, "factions": [], "squads": [], "characters": [], "avatars": {},
            "cnNames": {"ARC-31-157": "宋伊"},
        }, f, ensure_ascii=False)
    env = os.environ.copy()
    env["MODELBROWSER_SETTINGS"] = os.path.join(work, "settings.json")
    app = subprocess.Popen([exe, "--data=" + data_dir], cwd=pub, env=env)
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
            try:
                with OPENER.open(req, timeout=30) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except Exception:
                    return e.code, {"raw": raw}

        def card_by_id(card_id):
            st, data = http_json("/api/cards")
            assert st == 200, (st, data)
            return next(c for c in data["cards"] if c["id"] == card_id)

        def header(card, label):
            return next(f["value"] for f in card["header"] if f["label"] == label)

        def graph_char(card_id):
            st, data = http_json("/api/graph")
            assert st == 200, (st, data)
            return next(c for c in data["characters"] if c["id"] == card_id)

        # 1) 旧数据：卡面「松伊」、关系网「宋伊」，再次改名为「宋伊」应更新卡面而不是报没有变化。
        card = card_by_id("ARC-31-157")
        assert header(card, "姓名/称号") == "songi（松伊 / “晨露青梅”）", header(card, "姓名/称号")
        assert graph_char("ARC-31-157")["cnName"] == "宋伊"
        st, pv = http_json("/api/characters/ARC-31-157/rename", "POST", {"cnName": "宋伊", "preview": True})
        assert st == 200 and pv["unchanged"] is False and pv["oldName"] == "松伊", (st, pv)
        st, res = http_json("/api/characters/ARC-31-157/rename", "POST", {
            "cnName": "宋伊", "replaceKeys": [m["key"] for m in pv["matches"]],
        })
        assert st == 200 and res["unchanged"] is False and res["headerUpdated"] is True, (st, res)
        assert header(card_by_id("ARC-31-157"), "姓名/称号") == "songi（宋伊 / “晨露青梅”）"
        assert graph_char("ARC-31-157")["cnName"] == "宋伊"
        st, same = http_json("/api/characters/ARC-31-157/rename", "POST", {"cnName": "宋伊", "preview": True})
        assert st == 200 and same["unchanged"] is True, (st, same)
        print("PASS  divergent card/graph names can be renamed to the stored name; true no-op still reports unchanged")

        # 2) Markdown 导入修改中文名，应立即同步关系网与 custom.json。
        st, exported = http_json("/api/cards/export?format=md")
        assert st == 200, (st, exported)
        old_header = "hani（哈妮 / “暗网监听器”）"
        new_header = "hani（哈妮雅 / “暗网监听器”）"
        assert old_header in exported["content"]
        md = exported["content"].replace(old_header, new_header)
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": md})
        assert st == 200 and res["namesUpdated"] == 1 and not res["warnings"], (st, res)
        assert graph_char("ARC-10-050")["cnName"] == "哈妮雅"
        assert header(card_by_id("ARC-10-050"), "姓名/称号") == new_header
        with open(os.path.join(characters_dir, "custom.json"), encoding="utf-8") as f:
            assert json.load(f)["cnNames"].get("ARC-10-050") == "哈妮雅"
        print("PASS  markdown card import syncs the Chinese name to the graph and persists custom.json")

        # 3) CSV 导入同样同步中文名。
        st, exported = http_json("/api/cards/export?format=csv")
        assert st == 200, (st, exported)
        rows = list(csv.reader(io.StringIO(exported["content"])))
        head = rows[0]
        id_col = head.index("角色编号")
        name_col = head.index("姓名/称号")
        target = next(r for r in rows[1:] if len(r) > id_col and r[id_col] == "ARC-31-183")
        before_name = graph_char("ARC-31-183")["cnName"]
        target[name_col] = "%s（%s / “旧档案”）" % (target[name_col].split("（")[0], before_name + "测")
        out = io.StringIO()
        csv.writer(out, lineterminator="\r\n").writerows(rows)
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": out.getvalue()})
        assert st == 200 and res["namesUpdated"] == 1 and not res["warnings"], (st, res)
        assert graph_char("ARC-31-183")["cnName"] == before_name + "测"
        with open(os.path.join(characters_dir, "custom.json"), encoding="utf-8") as f:
            assert json.load(f)["cnNames"].get("ARC-31-183") == before_name + "测"
        print("PASS  CSV card import also syncs the Chinese name")
        print("CARD NAME SYNC SELFTEST PASS")
    finally:
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
