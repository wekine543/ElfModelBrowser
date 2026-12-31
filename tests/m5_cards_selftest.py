"""M5 人物卡自测：人物卡数据、详情查看、游戏风卡片浮层、导出 / 导入（Markdown 与 CSV）。

用法：python tests/m5_cards_selftest.py [--shot-dir docs] [--keep]
"""
import argparse
import base64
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
from m2_ui_selftest import WS, wait_for, CHROME, OPENER  # noqa: E402

DEBUG_PORT = 9361


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot-dir", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    exe = os.path.join(ROOT, "publish", "ModelBrowser.exe")
    pub = os.path.dirname(exe)
    work = tempfile.mkdtemp(prefix="mb_m5_cards_")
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
                with OPENER.open(req, timeout=20) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except Exception:
                    return e.code, {"raw": raw}

        # -------------------------------------------------- 后端 / 数据 --
        st, _ = http_json("/api/cards", token_ok=False)
        assert st == 401, "cards API must require token"
        st, data = http_json("/api/cards")
        assert st == 200 and data["count"] == 191 and len(data["cards"]) == 191, (st, data.get("count"))
        cards = {c["id"]: c for c in data["cards"]}
        assert cards["ARC-10-001"]["name"] == "aaelia"
        hdr = {f["label"]: f["value"] for f in cards["ARC-10-001"]["header"]}
        assert hdr["所属小队"] == "星火茶室·下城区情报互助组", hdr["所属小队"]
        assert hdr["稀有度"] == "R" and hdr["公开职司"] == "星火茶室女侍应"
        assert len(cards["ARC-10-001"]["sections"]) == 3
        assert cards["ARC-10-001"]["sections"][0]["title"] == "公开档案"
        assert any(it["label"] == "履历" and "重工业区" in it["value"] for it in cards["ARC-10-001"]["sections"][0]["items"])
        # 任何人物卡的所属小队都不再带人数
        for c in cards.values():
            team = next(f["value"] for f in c["header"] if f["label"] == "所属小队")
            assert not re.search(r"[（(]\s*\d+\s*人\s*[）)]\s*$", team), (c["id"], team)
        print("PASS  cards dataset: 191 cards, 3 sections, squad names without headcount")

        # 稀有度编辑 API：只允许 SSR / SR / R，大小写不敏感，写入人物卡并持久化
        st, _ = http_json("/api/characters/ARC-10-001/rarity", "POST", {"rarity": "SSR"}, token_ok=False)
        assert st == 401, "rarity API must require token"
        for bad in ["UR", "SSR+", "", None, 3]:
            st, res = http_json("/api/characters/ARC-10-001/rarity", "POST", {"rarity": bad})
            assert st == 400 and "SSR" in res.get("error", ""), (bad, st, res)
        st, res = http_json("/api/characters/NOBODY/rarity", "POST", {"rarity": "SSR"})
        assert st == 404, (st, res)
        st, res = http_json("/api/characters/ARC-10-001/rarity", "POST", {"rarity": "sr"})
        assert st == 200 and res["rarity"] == "SR" and res["previousRarity"] == "R" and not res["unchanged"], (st, res)
        card_a = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-001")
        assert next(f["value"] for f in card_a["header"] if f["label"] == "稀有度") == "SR", card_a["header"]
        st, res = http_json("/api/characters/ARC-10-001/rarity", "POST", {"rarity": "SR"})
        assert st == 200 and res["unchanged"] and res["rarity"] == "SR", (st, res)
        with open(os.path.join(data_dir, "characters", "cards.json"), encoding="utf-8") as f:
            saved_rarity = json.load(f)
        assert next(f["value"] for f in next(c for c in saved_rarity["cards"] if c["id"] == "ARC-10-001")["header"] if f["label"] == "稀有度") == "SR"
        # 旧人物卡「UR / SSR（最高规格）」按 SSR 显示，保存时规范化为 SSR
        st, res = http_json("/api/characters/ARC-01-030/rarity", "POST", {"rarity": "SSR"})
        assert st == 200 and res["previousRarity"] == "SSR" and res["rarity"] == "SSR" and not res["unchanged"], (st, res)
        saved_legacy = http_json("/api/cards")[1]["cards"]
        legacy = next(c for c in saved_legacy if c["id"] == "ARC-01-030")
        assert next(f["value"] for f in legacy["header"] if f["label"] == "稀有度") == "SSR", legacy["header"]
        st, res = http_json("/api/characters/ARC-10-001/rarity", "POST", {"rarity": "R"})
        assert st == 200 and res["rarity"] == "R" and not res["unchanged"], (st, res)
        print("PASS  rarity API accepts only SSR/SR/R, normalizes legacy UR/SSR, rejects invalid input and persists to cards.json")

        # Markdown 导出并原样回导
        st, md = http_json("/api/cards/export?format=md")
        assert st == 200 and md["count"] == 191 and md["filename"].endswith(".md"), (st, md.get("filename"))
        md_text = md["content"]
        assert md_text.startswith("### 001. aaelia\n")
        assert "> **【所属小队】**：星火茶室·下城区情报互助组\n" in md_text
        assert "（6人）" not in md_text and "（5人）" not in md_text
        assert "#### —— 公开档案 ——" in md_text and "#### —— 排压与契约调律 ——" in md_text
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": md_text})
        assert st == 200 and res["updated"] == 191 and res["errors"] == [] and res.get("warnings") == [], (st, res)
        assert res.get("relationsUpdated") == 191, res
        st, g_after = http_json("/api/graph")
        assert st == 200 and len(g_after["edges"]) == 386, len(g_after["edges"])
        aaelia0 = next(c for c in g_after["characters"] if c["id"] == "ARC-10-001")
        assert [r["target"] for r in aaelia0["relations"]] == ["anaya", "bibi", "Chichi", "Fei", "hani"], aaelia0["relations"]
        # 附件下载端点（界面导出按钮使用）
        with OPENER.open(base + "/api/cards/export/raw?format=md&t=" + token, timeout=15) as raw:
            raw_md = raw.read().decode("utf-8")
            disp = raw.headers.get("Content-Disposition", "")
            assert raw.status == 200 and "attachment" in disp and ".md" in disp, disp
            assert raw_md.startswith("### 001. aaelia") and "【所属小队】**：星火茶室·下城区情报互助组" in raw_md
        print("PASS  Markdown export matches template; round-trip import updates 191 cards and relations without warnings")

        # 关系网导入：整组覆盖 + 无效人名/格式跳过并提示 + 持久化
        rel_csv = "角色编号,关系网\r\nARC-10-001,\"nako（好友）、bibi（情报线人）、不存在的人（朋友）、坏格式条目、aaelia（自己）、nako（重复）\"\r\n"
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": rel_csv})
        assert st == 200 and res["updated"] == 1 and res["errors"] == [], (st, res)
        assert res.get("relationsUpdated") == 1, res
        warns = res.get("warnings") or []
        assert len(warns) == 4, warns
        joined = "\n".join(warns)
        assert "不存在的人" in joined and "坏格式条目" in joined and "aaelia" in joined and "nako" in joined, warns
        st, g = http_json("/api/graph")
        ga = next(c for c in g["characters"] if c["id"] == "ARC-10-001")
        assert [(r["target"], r["label"]) for r in ga["relations"]] == [("nako", "好友"), ("bibi", "情报线人")], ga["relations"]
        nako_id = next(c["id"] for c in g["characters"] if c["name"] == "nako")
        bibi_id = next(c["id"] for c in g["characters"] if c["name"] == "bibi")
        assert ga["relations"][0]["targetId"] == nako_id and ga["relations"][1]["targetId"] == bibi_id
        # 旧关系（连到 anaya 等）不再带 aaelia 这一侧的关系名
        for e in g["edges"]:
            if e["source"] == "ARC-10-001" or e["target"] == "ARC-10-001":
                pair = {e["source"], e["target"]}
                if "ARC-10-007" not in pair and not (pair & {nako_id, bibi_id}):
                    assert "ARC-10-001" not in e["labels"], e
        edge_bibi = next(e for e in g["edges"] if {e["source"], e["target"]} == {"ARC-10-001", bibi_id})
        assert edge_bibi["labels"].get("ARC-10-001") == "情报线人", edge_bibi
        rel_file = os.path.join(data_dir, "characters", "relations.json")
        assert os.path.isfile(rel_file), rel_file
        rel_saved = json.load(open(rel_file, encoding="utf-8"))
        assert [x["targetId"] for x in rel_saved["relations"]["ARC-10-001"]] == [nako_id, bibi_id], rel_saved
        print("PASS  relation import replaces whole group, skips unknown/malformed entries with warnings, persists overrides")

        # 修改单张 Markdown（同时测试所属小队人数会被去掉）
        one = md_text.split("------------------aaelia------------------")[0] + "------------------aaelia------------------\n"
        one2 = one.replace("> **【公开职司】**：星火茶室女侍应", "> **【公开职司】**：测试职司·MD") \
                  .replace("> **【所属小队】**：星火茶室·下城区情报互助组", "> **【所属小队】**：星火茶室·下城区情报互助组（6人）")
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": one2})
        assert st == 200 and res["updated"] == 1 and res["errors"] == [] and res.get("warnings") == [], (st, res)
        assert res.get("relationsUpdated") == 1, res
        ga2 = next(c for c in http_json("/api/graph")[1]["characters"] if c["id"] == "ARC-10-001")
        assert [(r["target"], r["label"]) for r in ga2["relations"]] == [
            ("anaya", "店长"), ("bibi", "情报线人"), ("Chichi", "同僚"), ("Fei", "茶室保镖"), ("hani", "技术员")], ga2["relations"]
        got = http_json("/api/cards")[1]
        a = {c["id"]: c for c in got["cards"]}["ARC-10-001"]
        ahdr = {f["label"]: f["value"] for f in a["header"]}
        assert ahdr["公开职司"] == "测试职司·MD", ahdr
        assert ahdr["所属小队"] == "星火茶室·下城区情报互助组", ahdr["所属小队"]
        assert len(got["cards"]) == 191
        # 还原 aaelia
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": one})
        assert st == 200 and res["updated"] == 1
        assert {f["label"]: f["value"] for f in {c["id"]: c for c in http_json("/api/cards")[1]["cards"]}["ARC-10-001"]["header"]}["公开职司"] == "星火茶室女侍应"
        # 错误输入：未知角色 / 缺编号
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": "### 999. ghost\n\n> **【角色编号】**：NOPE-01\n> **【姓名/称号】**：ghost\n"})
        assert st == 400 and "NOPE-01" in res.get("error", ""), (st, res)
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": "### 999. ghost\n\n> **【姓名/称号】**：ghost\n"})
        assert st == 400, (st, res)
        print("PASS  Markdown partial import updates one card, strips headcount, rejects unknown/missing ids")

        # CSV 导出 / 修改导入
        st, ce = http_json("/api/cards/export?format=csv")
        assert st == 200 and ce["filename"].endswith(".csv"), st
        csv_text = ce["content"]
        rows = list(csv.reader(io.StringIO(csv_text.lstrip("\ufeff"))))
        assert len(rows) == 192, len(rows)
        head = rows[0]
        for col in ["序号", "角色编号", "名字", "姓名/称号", "所属小队", "公开职司", "机密身份", "稀有度", "履历", "关系网", "特殊契约条款"]:
            assert col in head, col
        idx = {name: i for i, name in enumerate(head)}
        abbi = next(r for r in rows[1:] if r[idx["角色编号"]] == "ARC-08-002")
        assert abbi[idx["所属小队"]] == "铁轨与锅炉·女工重装抢修队", abbi[idx["所属小队"]]
        abbi2 = list(abbi)
        abbi2[idx["公开职司"]] = "测试职司·CSV"
        abbi2[idx["履历"]] = "测试履历，用于验证批量修改。"
        buf = io.StringIO()
        w = csv.writer(buf, quoting=csv.QUOTE_ALL, lineterminator="\r\n")
        w.writerow(head)
        w.writerow(abbi2)
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": "\ufeff" + buf.getvalue()})
        assert st == 200 and res["updated"] == 1 and res["errors"] == [], (st, res)
        got = http_json("/api/cards")[1]
        c2 = {c["id"]: c for c in got["cards"]}["ARC-08-002"]
        assert {f["label"]: f["value"] for f in c2["header"]}["公开职司"] == "测试职司·CSV"
        bio = next(it["value"] for s in c2["sections"] for it in s["items"] if it["label"] == "履历")
        assert bio == "测试履历，用于验证批量修改。", bio
        assert {f["label"]: f["value"] for f in c2["header"]}["所属小队"] == "铁轨与锅炉·女工重装抢修队"
        # 只修改一列时其他列保持原值
        buf2 = io.StringIO()
        w2 = csv.writer(buf2, quoting=csv.QUOTE_ALL, lineterminator="\r\n")
        w2.writerow(["角色编号", "公开性格"])
        w2.writerow(["ARC-08-002", "测试性格"])
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": buf2.getvalue()})
        assert st == 200 and res["updated"] == 1, (st, res)
        c2b = {c["id"]: c for c in http_json("/api/cards")[1]["cards"]}["ARC-08-002"]
        assert next(it["value"] for s in c2b["sections"] for it in s["items"] if it["label"] == "公开性格") == "测试性格"
        assert {f["label"]: f["value"] for f in c2b["header"]}["公开职司"] == "测试职司·CSV", "unlisted columns keep old value"
        # CSV 错误行：未知编号 → 400；含有效行 + 错误行 → 200 + errors
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": "角色编号,公开职司\nNOPE-99,x\n"})
        assert st == 400 and "NOPE-99" in res.get("error", ""), (st, res)
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": "角色编号,公开职司\nARC-08-002,测试职司·CSV2\nNOPE-99,x\n"})
        assert st == 200 and res["updated"] == 1 and len(res["errors"]) == 1 and "NOPE-99" in res["errors"][0], (st, res)
        persist = os.path.join(data_dir, "characters", "cards.json")
        assert os.path.isfile(persist), persist
        assert "测试职司·CSV2" in open(persist, encoding="utf-8").read()
        print("PASS  CSV export has all columns; full/partial imports work; errors reported; persisted to data/characters/cards.json")

        # ------------------------------------------------------------ UI --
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
        wait_for(lambda: ws.ev("document.readyState === 'complete' && document.querySelectorAll('#libTabs button').length >= 3"), 20, "library tabs")
        wait_for(lambda: ws.ev("document.getElementById('tabCharCount').textContent === '191'"), 15, "graph loaded")
        ws.ev("document.querySelector('#libTabs button[data-tab=\"characters\"]').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphView').hidden && document.querySelectorAll('.g-node').length === 191"), 15, "graph visible")
        assert ws.ev("document.getElementById('cardsExportBtn').offsetParent !== null"), "export button visible in characters mode"
        assert ws.ev("document.getElementById('cardsImportBtn').offsetParent !== null"), "import button visible in characters mode"

        # 选中 aaelia 并在详情中看到人物卡摘要
        ws.ev("window.MBGraph.selectById('ARC-10-001'); true")
        wait_for(lambda: ws.ev("!document.getElementById('graphDetail').hidden && !!document.querySelector('#graphDetail .gd-hero')"), 10, "card shown in sidebar")
        dtxt = ws.ev("document.getElementById('graphDetail').innerText")
        assert "人物档案" in dtxt and "阿埃莉亚" in dtxt and "星火茶室女侍应" in dtxt and "公开职司" in dtxt and "机密身份" in dtxt, dtxt[:400]
        info = ws.ev("""({
          cn: document.querySelector('#graphDetail .gd-cn').textContent,
          en: document.querySelector('#graphDetail .gd-en').textContent,
          title: document.querySelector('#graphDetail .gd-title') ? document.querySelector('#graphDetail .gd-title').textContent : '',
          rar: document.querySelector('#graphDetail .gd-rar-pill').textContent,
          rarClass: document.getElementById('graphDetail').className,
          tabs: Array.prototype.map.call(document.querySelectorAll('#graphDetail .gd-tab'), function(b){return b.textContent;}),
          stats: Array.prototype.map.call(document.querySelectorAll('#graphDetail .gd-stat'), function(x){return x.innerText.replace(/\\n/g, ':');}),
          chips: Array.prototype.map.call(document.querySelectorAll('#graphDetail .gd-chip'), function(x){return x.innerText;}),
          pane: document.getElementById('gdPane').innerText,
          imgOk: !!document.querySelector('#graphDetail .gd-avatar img') && document.querySelector('#graphDetail .gd-avatar img').naturalWidth > 0,
          avatarBox: (function(){var r=document.querySelector('#graphDetail .gd-avatar').getBoundingClientRect(); return [r.width, r.height];})(),
          overlayGone: document.getElementById('charCardOverlay') === null
        })""")
        assert info["cn"] == "阿埃莉亚" and info["en"] == "aaelia" and "白茶花" in info["title"], info
        assert info["rar"] == "R" and "rar-r" in info["rarClass"], info
        assert info["tabs"] == ["公开档案", "机密附录", "排压与契约调律"], info["tabs"]
        assert any("公开职司:星火茶室女侍应" == s for s in info["stats"]), info["stats"]
        assert any("机密身份:地下稀男庇护所联络员 / 轻度低语缓冲体" == s for s in info["stats"]), info["stats"]
        assert not any("人）" in s for s in info["stats"]), info["stats"]
        assert any("星火茶室·下城区情报互助组" in c for c in info["chips"]), info["chips"]
        assert not any("人）" in c for c in info["chips"]), info["chips"]
        assert "重工业区边缘" in info["pane"] and "履历" in info["pane"], info["pane"][:200]
        assert info["imgOk"], "portrait avatar loaded"
        assert abs(info["avatarBox"][0] - info["avatarBox"][1]) < 0.6 and info["avatarBox"][0] >= 96, info["avatarBox"]
        assert info["overlayGone"], "no secondary card window"
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        shot("m5-detail-card.png")

        # 关系网人物框按稀有度着色：SSR 金 / SR 紫 / R 蓝；人物卡内可编辑
        rar_node = ws.ev("""({
          rar: document.querySelector('.g-node[data-id="ARC-10-001"]').getAttribute('data-rarity'),
          cls: document.querySelector('.g-node[data-id="ARC-10-001"]').className,
          border: getComputedStyle(document.querySelector('.g-node[data-id="ARC-10-001"] .g-node-card')).borderTopColor,
          width: getComputedStyle(document.querySelector('.g-node[data-id="ARC-10-001"] .g-node-card')).borderTopWidth,
          edit: !!document.getElementById('gdRarityOpen'),
          hint: document.querySelector('#graphDetail .gd-rar-text') ? document.querySelector('#graphDetail .gd-rar-text').textContent : ''
        })""")
        assert rar_node["rar"] == "R" and "rar-r" in rar_node["cls"], rar_node
        assert rar_node["border"] == "rgb(106, 167, 255)" and rar_node["width"] == "3px", rar_node
        assert rar_node["edit"] and rar_node["hint"] == "修改稀有度", rar_node
        palette = ws.ev("""(function(){
          var map = {};
          Array.prototype.forEach.call(document.querySelectorAll('.g-node'), function(n){
            var r = n.getAttribute('data-rarity');
            var col = getComputedStyle(n.querySelector('.g-node-card')).borderTopColor;
            if (!map[r]) map[r] = { color: col, count: 0 };
            map[r].count++;
          });
          return map;
        })()""")
        assert set(palette.keys()) == {"SSR", "SR", "R"}, palette
        assert palette["SSR"]["color"] == "rgb(255, 179, 71)" and palette["SSR"]["count"] == 86, palette
        assert palette["SR"]["color"] == "rgb(181, 140, 255)" and palette["SR"]["count"] == 83, palette
        assert palette["R"]["color"] == "rgb(106, 167, 255)" and palette["R"]["count"] == 22, palette

        ws.ev("document.getElementById('gdRarityOpen').click(); true")
        wait_for(lambda: ws.ev("!!document.getElementById('gdRaritySelect')"), 5, "rarity selector shown")
        opts = ws.ev("Array.prototype.map.call(document.getElementById('gdRaritySelect').options, function(o){return o.value;})")
        assert opts == ["SSR", "SR", "R"], opts
        assert ws.ev("document.getElementById('gdRaritySelect').value") == "R"
        ws.ev("""(function(){
          var s = document.getElementById('gdRaritySelect');
          s.value = 'SSR';
          s.dispatchEvent(new Event('change', {bubbles: true}));
          return true;
        })()""")
        shot("m5-rarity-edit.png")
        ws.ev("document.getElementById('gdRaritySave').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('gdRaritySelect') && document.querySelector('#gdRarityOpen span').textContent === 'SSR'"), 10, "rarity saved as SSR")
        wait_for(lambda: "已将「阿埃莉亚」的稀有度设为 SSR" in ws.ev("document.getElementById('toast').textContent"), 5, "rarity toast")
        # 边框颜色有 0.15s 过渡，等它变成 SSR 金色后再读取。
        wait_for(lambda: ws.ev("getComputedStyle(document.querySelector('.g-node[data-id=\"ARC-10-001\"] .g-node-card')).borderTopColor") == "rgb(255, 179, 71)", 3, "SSR gold border")
        rar_ssr = ws.ev("""({
          rar: document.querySelector('.g-node[data-id="ARC-10-001"]').getAttribute('data-rarity'),
          cls: document.querySelector('.g-node[data-id="ARC-10-001"]').className,
          border: getComputedStyle(document.querySelector('.g-node[data-id="ARC-10-001"] .g-node-card')).borderTopColor,
          panelCls: document.getElementById('graphDetail').className,
          pill: document.querySelector('#gdRarityOpen span').textContent
        })""")
        assert rar_ssr["rar"] == "SSR" and "rar-ssr" in rar_ssr["cls"] and "rar-r" not in rar_ssr["cls"].split(), rar_ssr
        assert rar_ssr["border"] == "rgb(255, 179, 71)" and "rar-ssr" in rar_ssr["panelCls"] and rar_ssr["pill"] == "SSR", rar_ssr
        card_a = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-001")
        assert next(f["value"] for f in card_a["header"] if f["label"] == "稀有度") == "SSR", card_a["header"]
        with open(os.path.join(data_dir, "characters", "cards.json"), encoding="utf-8") as f:
            saved_rarity = json.load(f)
        assert next(f["value"] for f in next(c for c in saved_rarity["cards"] if c["id"] == "ARC-10-001")["header"] if f["label"] == "稀有度") == "SSR"

        # 取消编辑不会保存，也不会改变人物框颜色；再次编辑为 R 后恢复蓝色边框
        ws.ev("document.getElementById('gdRarityOpen').click(); true")
        wait_for(lambda: ws.ev("!!document.getElementById('gdRaritySelect')"), 5, "rarity selector reopened")
        ws.ev("""(function(){
          var s = document.getElementById('gdRaritySelect');
          s.value = 'SR';
          s.dispatchEvent(new Event('change', {bubbles: true}));
          document.getElementById('gdRarityCancel').click();
          return true;
        })()""")
        wait_for(lambda: ws.ev("!document.getElementById('gdRaritySelect')"), 5, "rarity edit cancelled")
        assert ws.ev("document.querySelector('#gdRarityOpen span').textContent") == "SSR"
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').getAttribute('data-rarity')") == "SSR"
        cancelled_card = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-001")
        assert next(f["value"] for f in cancelled_card["header"] if f["label"] == "稀有度") == "SSR"
        ws.ev("document.getElementById('gdRarityOpen').click(); true")
        wait_for(lambda: ws.ev("!!document.getElementById('gdRaritySelect')"), 5, "rarity selector reopened for R")
        ws.ev("""(function(){
          var s = document.getElementById('gdRaritySelect');
          s.value = 'R';
          s.dispatchEvent(new Event('change', {bubbles: true}));
          document.getElementById('gdRaritySave').click();
          return true;
        })()""")
        wait_for(lambda: ws.ev("!document.getElementById('gdRaritySelect') && document.querySelector('#gdRarityOpen span').textContent === 'R'"), 10, "rarity restored to R")
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').getAttribute('data-rarity')") == "R"
        assert ws.ev("document.querySelector('.g-node[data-id=\"ARC-10-001\"]').className.indexOf('rar-r') >= 0")
        wait_for(lambda: ws.ev("getComputedStyle(document.querySelector('.g-node[data-id=\"ARC-10-001\"] .g-node-card')).borderTopColor") == "rgb(106, 167, 255)", 3, "R blue border restored")
        assert next(f["value"] for f in next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-001")["header"] if f["label"] == "稀有度") == "R"
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  graph borders are SSR gold / SR purple / R blue; sidebar rarity editor offers SSR/SR/R, saves, cancels and syncs node + card")

        # 侧边栏上滚滚轮只滚动面板内容，不缩放关系图
        time.sleep(0.6)  # 等选中人物的聚焦动画结束
        scale_before = ws.ev("document.getElementById('gzScale').textContent")
        prevented = ws.ev("""(function(){
          var el = document.getElementById('graphDetail');
          var r = el.getBoundingClientRect();
          var ev = new WheelEvent('wheel', {deltaY: 240, clientX: r.left + 60, clientY: r.top + 120, bubbles: true, cancelable: true});
          el.dispatchEvent(ev);
          return ev.defaultPrevented;
        })()""")
        assert prevented is False
        time.sleep(0.3)
        scale_after_sidebar = ws.ev("document.getElementById('gzScale').textContent")
        assert scale_after_sidebar == scale_before, (scale_before, scale_after_sidebar)
        # 画布上滚轮仍缩放关系图
        ws.ev("""(function(){
          var vp = document.getElementById('graphViewport');
          vp.dispatchEvent(new WheelEvent('wheel', {deltaY: -120, clientX: 320, clientY: 320, bubbles: true, cancelable: true}));
          return true;
        })()""")
        time.sleep(0.3)
        scale_after_canvas = ws.ev("document.getElementById('gzScale').textContent")
        assert scale_after_canvas != scale_before, (scale_before, scale_after_canvas)
        print("PASS  wheel over sidebar scrolls panel without zooming (" + scale_before + "); wheel over canvas zooms (" + scale_after_canvas + ")")
        ws.ev("window.MBGraph.selectById('ARC-10-001'); true")

        # 切换页签：人物卡在侧边栏内，人际关系合并进「机密附录」页签的关系网
        ws.ev("document.querySelectorAll('#graphDetail .gd-tab')[1].click(); true")
        wait_for(lambda: "灵印类型/适配率" in ws.ev("document.getElementById('gdPane').innerText"), 5, "secret tab")
        rel_block = ws.ev("document.querySelector('#graphDetail .gd-row-rel') ? document.querySelector('#graphDetail .gd-row-rel').innerText : ''")
        assert "关系网" in rel_block and "5 条" in rel_block and "店长" in rel_block and "阿娜雅" in rel_block, rel_block
        assert ws.ev("document.querySelectorAll('#graphDetail .gd-row-rel .gd-rel-item').length") == 5
        assert ws.ev("document.querySelectorAll('#graphDetail .gd-row-rel .gd-rel-item .gd-rel-label').length") == 5
        shot("m5-card-contract.png")
        ws.ev("document.querySelectorAll('#graphDetail .gd-tab')[2].click(); true")
        wait_for(lambda: "特殊契约条款" in ws.ev("document.getElementById('gdPane').innerText"), 5, "contract tab")
        assert ws.ev("document.querySelector('.g-node.sel').getAttribute('data-id')") == "ARC-10-001"
        print("PASS  sidebar shows full game-style card with 3 tabs, square avatar, stats and relations merged into 关系网")

        # 导出 / 导入弹窗
        ws.ev("document.getElementById('cardsExportBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '导出人物卡'"), 5, "export modal")
        assert ws.ev("!!document.getElementById('cardsExportMd') && !!document.getElementById('cardsExportCsv')")
        ws.ev("document.querySelector('#modalFoot button').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 5, "export modal closed")

        ws.ev("document.getElementById('cardsImportBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '导入人物卡'"), 5, "import modal")
        # 通过文件输入导入一个仅含该角色修改的 CSV
        csv_mod = "角色编号,公开职司,所属小队\r\nARC-08-002,界面导入职司,铁轨与锅炉·女工重装抢修队（5人）\r\n"
        ws.ev("""
(function(){
  var dt = new DataTransfer();
  dt.items.add(new File([%s], 'cards_mod.csv', {type: 'text/csv'}));
  var input = document.getElementById('cardsImportFile');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
})()
""" % json.dumps(csv_mod))
        wait_for(lambda: ws.ev("document.getElementById('cardsImportFileName').textContent.indexOf('cards_mod.csv') === 0"), 5, "file chosen")
        ws.ev("document.getElementById('cardsImportGo').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 10, "import modal closed")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden ? false : true"), 2, "no error modal")
        # 详情切到 abbi，确认导入生效
        ws.ev("window.MBGraph.selectById('ARC-08-002'); true")
        wait_for(lambda: ws.ev("document.querySelector('#graphDetail .gd-hero') && document.getElementById('graphDetail').innerText.indexOf('界面导入职司') >= 0"), 10, "imported card shown in sidebar")
        abbi_stats = ws.ev("Array.prototype.map.call(document.querySelectorAll('#graphDetail .gd-stat'), function(x){return x.innerText.replace(/\\n/g, ':');})")
        assert any(s == "公开职司:界面导入职司" for s in abbi_stats), abbi_stats
        abbi_chips = ws.ev("Array.prototype.map.call(document.querySelectorAll('#graphDetail .gd-chip'), function(x){return x.innerText;})")
        assert any(s == "铁轨与锅炉·女工重装抢修队" for s in abbi_chips), abbi_chips
        assert not any("人）" in s for s in abbi_chips), abbi_chips
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  import modal uploads modified CSV, updates card, strips headcount, refreshes sidebar card")

        # 界面导入关系网：无效项弹窗提示，关系图连线/详情同步刷新
        ws.ev("document.getElementById('cardsImportBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '导入人物卡'"), 5, "import modal again")
        rel_ui_csv = "角色编号,关系网\r\nARC-08-002,\"nako（挚友）、shirou（同学）、不存在的人（路人）、格式错误条目\"\r\n"
        ws.ev("""
(function(){
  var dt = new DataTransfer();
  dt.items.add(new File([%s], 'rel_mod.csv', {type: 'text/csv'}));
  var input = document.getElementById('cardsImportFile');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
})()
""" % json.dumps(rel_ui_csv))
        wait_for(lambda: ws.ev("document.getElementById('cardsImportFileName').textContent.indexOf('rel_mod.csv') === 0"), 5, "rel file chosen")
        ws.ev("document.getElementById('cardsImportGo').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '导入结果'"), 10, "relation result modal")
        res_txt = ws.ev("document.getElementById('modalBody').innerText")
        assert "有 2 条提示，部分内容未生效" in res_txt and "不存在的人" in res_txt and "格式错误条目" in res_txt, res_txt
        assert "更新" in res_txt and "位人物的关系网" in res_txt, res_txt
        ws.ev("document.querySelector('#modalFoot button').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 5, "result modal closed")
        ws.ev("window.MBGraph.selectById('ARC-08-002'); true")
        ws.ev("Array.prototype.forEach.call(document.querySelectorAll('#graphDetail .gd-tab'), function(b){ if (b.textContent === '机密附录') b.click(); }); true")
        wait_for(lambda: ws.ev("!!document.querySelector('#graphDetail .gd-rel-item[data-target=\"ARC-29-109\"]')"), 10, "graph relation refreshed")
        rel_label = ws.ev("document.querySelector('#graphDetail .gd-rel-item[data-target=\"ARC-29-109\"] .gd-rel-label').innerText")
        assert "挚友" in rel_label, rel_label
        rel_label2 = ws.ev("document.querySelector('#graphDetail .gd-rel-item[data-target=\"ARC-33-152\"] .gd-rel-label').innerText")
        assert "同学" in rel_label2, rel_label2
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  UI relation import shows skipped-entry warnings and refreshes graph/detail relations")

        # 界面导入新人物卡：自动新建节点、头像区域留空、拖入图片上传并绑定头像
        new_md = """### 192. novacharlie

> **【角色编号】**：ARC-99-101
> **【姓名/称号】**：novacharlie（新星查理 / “测试新人”）
> **【性别/年龄】**：女 / 20岁
> **【阵营】**：城市底层 / 地下互助网络
> **【所属小队】**：星火茶室·下城区情报互助组
> **【公开职司】**：测试职司
> **【机密身份】**：测试机密
> **【稀有度】**：R

#### —— 公开档案 ——
* **履历**：这是一个新导入的人物。
* **关系网**：nako（搭档）

#### —— 机密附录 ——
* **关系网**：nako（搭档）
"""
        ws.ev("document.getElementById('cardsImportBtn').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '导入人物卡'"), 5, "new char import modal")
        ws.ev("""
(function(){
  var dt = new DataTransfer();
  dt.items.add(new File([%s], 'new_char.md', {type: 'text/markdown'}));
  var input = document.getElementById('cardsImportFile');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
})()
""" % json.dumps(new_md))
        wait_for(lambda: ws.ev("document.getElementById('cardsImportFileName').textContent.indexOf('new_char.md') === 0"), 5, "new char file chosen")
        ws.ev("document.getElementById('cardsImportGo').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 10, "new char import done")
        wait_for(lambda: ws.ev("document.getElementById('tabCharCount').textContent === '192'"), 10, "new char count updated")
        wait_for(lambda: ws.ev("!!document.querySelector('.g-node[data-id=\"ARC-99-101\"]')"), 10, "new char node created")
        blank = ws.ev("(function(){var n=document.querySelector('.g-node[data-id=\"ARC-99-101\"] .g-node-photo'); return {noimg:n.classList.contains('noimg'), img:!!n.querySelector('img'), ini:!!n.querySelector('.g-node-initial'), text:n.innerText.trim()};})()")
        assert blank == {"noimg": True, "img": False, "ini": False, "text": ""}, blank
        st, g_ui = http_json("/api/graph")
        assert st == 200 and len(g_ui["characters"]) == 192, len(g_ui["characters"])
        nc = next(c for c in g_ui["characters"] if c["id"] == "ARC-99-101")
        assert nc["name"] == "novacharlie" and nc["cnName"] == "新星查理" and nc["avatar"] is None, nc
        assert nc["factionId"] == "F01" and nc["squadId"] == "S01", nc
        assert [(r["target"], r["label"]) for r in nc["relations"]] == [("nako", "搭档")], nc["relations"]
        # 选中新节点，等视图把它移入可视区域后模拟把 PNG 拖到节点上
        ws.ev("window.MBGraph.selectById('ARC-99-101'); true")
        def node_hittable():
            return ws.ev('''
(function(){
  var el=document.querySelector('.g-node[data-id="ARC-99-101"]');
  if(!el) return false;
  var r=el.getBoundingClientRect(); var x=r.left+r.width/2, y=r.top+r.height/2;
  if(x<8||y<8||x>window.innerWidth-8||y>window.innerHeight-8) return false;
  var hit=document.elementFromPoint(x,y);
  var node=hit && hit.closest ? hit.closest('.g-node') : null;
  return !!(node && node.getAttribute('data-id')==='ARC-99-101');
})()
''')
        wait_for(node_hittable, 8, "new node visible for drop")
        png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        ws.ev('''
(function(){
  var el=document.querySelector('.g-node[data-id="ARC-99-101"]');
  var r=el.getBoundingClientRect(); var x=r.left+r.width/2, y=r.top+r.height/2;
  var bin=atob('%s'); var arr=new Uint8Array(bin.length);
  for(var i=0;i<bin.length;i++) arr[i]=bin.charCodeAt(i);
  var dt=new DataTransfer();
  dt.items.add(new File([arr], 'nova.png', {type:'image/png'}));
  window.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, clientX:x, clientY:y, dataTransfer:dt}));
  return true;
})()
''' % png_b64)
        wait_for(lambda: ws.ev("(function(){var im=document.querySelector('.g-node[data-id=\"ARC-99-101\"] .g-node-photo img'); return !!(im && im.getAttribute('src').indexOf('/api/characters/ARC-99-101/avatar') >= 0);})()"), 12, "dropped image becomes node avatar")
        wait_for(lambda: ws.ev("document.querySelector('.g-node[data-id=\"ARC-99-101\"] .g-node-photo.noimg') === null"), 5, "noimg class cleared")
        st, g_ui = http_json("/api/graph")
        nc = next(c for c in g_ui["characters"] if c["id"] == "ARC-99-101")
        assert nc["avatar"] and nc["avatar"].startswith("api/characters/ARC-99-101/avatar"), nc["avatar"]
        assert os.path.isfile(os.path.join(data_dir, "characters", "avatars", "ARC-99-101.png"))
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  UI new character import creates blank node; dragging an image uploads and binds avatar")

        # 后端：新势力 / 新小队自动创建，CSV 新建人物，重名新建失败回滚
        new_md2 = '''### 193. novadelta

> **【角色编号】**：ARC-99-102
> **【姓名/称号】**：novadelta（新势力角色 / “测试阵营”）
> **【阵营】**：新势力 / 界面测试
> **【所属小队】**：测试小屋·新小队
> **【稀有度】**：SR

#### —— 公开档案 ——
* **关系网**：novacharlie（同伴）

#### —— 机密附录 ——
* **关系网**：novacharlie（同伴）
'''
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": new_md2})
        assert st == 200 and res["updated"] == 1 and res["charactersAdded"] == 1, (st, res)
        st, g = http_json("/api/graph")
        c2 = next(c for c in g["characters"] if c["id"] == "ARC-99-102")
        fac2 = next(f for f in g["factions"] if f["id"] == c2["factionId"])
        sq2 = next(sq for sq in g["squads"] if sq["id"] == c2["squadId"])
        assert fac2["name"] == "新势力 / 界面测试" and fac2["characterCount"] == 1, fac2
        assert sq2["name"] == "测试小屋·新小队" and sq2["shortName"] == "新小队", sq2
        cells = {(c["q"], c["r"]) for c in g["characters"]}
        assert len(cells) == len(g["characters"]), "new character hex cell overlaps"
        assert g["layout"]["width"] > 5228, g["layout"]["width"]

        csv_new = "角色编号,姓名/称号,阵营,所属小队,关系网\r\nARC-99-103,\"novasigma（新CSV人 / “CSV称号”）\",\"城市底层 / 地下互助网络\",\"星火茶室·下城区情报互助组\",\"nako（同学）\"\r\n"
        st, res = http_json("/api/cards/import", "POST", {"format": "csv", "content": csv_new})
        assert st == 200 and res["updated"] == 1 and res["charactersAdded"] == 1, (st, res)
        st, g = http_json("/api/graph")
        c3 = next(c for c in g["characters"] if c["id"] == "ARC-99-103")
        assert c3["name"] == "novasigma" and c3["cnName"] == "新CSV人" and c3["title"] == "CSV称号", c3
        assert [(r["target"], r["label"]) for r in c3["relations"]] == [("nako", "同学")], c3["relations"]
        assert len(g["characters"]) == 194, len(g["characters"])

        # 重名新建：卡与图都不落盘
        before_cards = http_json("/api/cards")[1]["count"]
        dup_md = '''### 196. dup

> **【角色编号】**：ARC-99-104
> **【姓名/称号】**：nako（重复名 / “重复”）
> **【阵营】**：城市底层 / 地下互助网络
> **【所属小队】**：星火茶室·下城区情报互助组

#### —— 公开档案 ——
* **关系网**：nako（好友）
'''
        st, res = http_json("/api/cards/import", "POST", {"format": "md", "content": dup_md})
        assert st == 400 and res.get("error") and "nako" in res["error"], (st, res)
        assert http_json("/api/cards")[1]["count"] == before_cards
        assert len(http_json("/api/graph")[1]["characters"]) == 194
        print("PASS  new faction/squad auto-created, CSV creates new character, duplicate-name rollback works")

        # 修改中文名：预览旧名提及 → 按选中段落替换；重复/空名报错；仅改姓名不改正文
        st, pv = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮雅", "preview": True})
        assert st == 200 and pv["oldName"] == "哈妮" and pv["newName"] == "哈妮雅", (st, pv)
        hani_matches = pv["matches"]
        assert len(hani_matches) == 1 and hani_matches[0]["cardId"] == "ARC-10-050" and hani_matches[0]["count"] == 1, hani_matches
        assert "帮哈妮重新连接" in hani_matches[0]["value"], hani_matches[0]
        hani_key = hani_matches[0]["key"]
        st, err = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "阿埃莉亚", "preview": True})
        assert st == 400 and "已被" in err["error"], (st, err)
        st, err = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "   "})
        assert st == 400 and "不能为空" in err["error"], (st, err)

        # 仅改姓名：姓名栏更新，正文提到旧名的段落保持原样
        st, r1 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮雅", "replaceKeys": []})
        assert st == 200 and r1["headerUpdated"] is True and r1["replacedOccurrences"] == 0, (st, r1)
        g = http_json("/api/graph")[1]
        assert next(c for c in g["characters"] if c["id"] == "ARC-10-050")["cnName"] == "哈妮雅"
        card_hani = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-050")
        assert card_hani["header"][1]["value"] == "hani（哈妮雅 / “暗网监听器”）", card_hani["header"][1]
        assert any("帮哈妮重新连接" in it["value"] for sec in card_hani["sections"] for it in sec["items"]), "正文旧名不应被替换"

        # 恢复旧名，再按选中段落替换并恢复，确认选择性替换与整组持久化
        st, r2 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮", "replaceKeys": []})
        assert st == 200 and r2["headerUpdated"] is True, (st, r2)
        st, pv2 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮雅", "preview": True})
        st, r3 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮雅", "replaceKeys": [pv2["matches"][0]["key"]]})
        assert st == 200 and r3["replacedOccurrences"] == 1 and r3["replacedFields"] == 1, (st, r3)
        card_hani = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-050")
        assert any("帮哈妮雅重新连接" in it["value"] for sec in card_hani["sections"] for it in sec["items"])
        st, pv3 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮", "preview": True})
        assert len(pv3["matches"]) == 1 and "帮哈妮雅重新连接" in pv3["matches"][0]["value"], pv3
        st, r4 = http_json("/api/characters/ARC-10-050/rename", "POST", {"cnName": "哈妮", "replaceKeys": [pv3["matches"][0]["key"]]})
        assert st == 200 and r4["replacedOccurrences"] == 1, (st, r4)
        card_hani = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-10-050")
        assert card_hani["header"][1]["value"] == "hani（哈妮 / “暗网监听器”）" and any("帮哈妮重新连接" in it["value"] for sec in card_hani["sections"] for it in sec["items"]), card_hani["header"][1]
        print("PASS  rename API previews mentions, rejects duplicate/empty names, replaces selected paragraphs only, and restores cleanly")

        # UI：侧边栏铅笔改名 → 勾选要替换的段落（取消误判段落）→ 保存并刷新节点/卡片
        ws.ev("window.MBGraph.selectById('ARC-02-024'); true")
        wait_for(lambda: ws.ev("!!document.querySelector('#graphDetail .gd-cn') && document.querySelector('#graphDetail .gd-cn').textContent === '可可'"), 10, "cocoa detail shown")
        ws.ev("document.getElementById('gdRenameOpen').click(); true")
        wait_for(lambda: ws.ev("!!document.getElementById('gdRenameInput')"), 5, "rename input shown")
        ws.ev("(function(){var i=document.getElementById('gdRenameInput'); i.value='可可儿'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()")
        ws.ev("document.getElementById('gdRenameSave').click(); true")
        wait_for(lambda: ws.ev("!document.getElementById('modalMask').hidden && document.getElementById('modalTitle').textContent === '确认替换文本中的旧名'"), 10, "rename match modal")
        rinfo = ws.ev("""({
          items: document.querySelectorAll('#renameList .rename-item').length,
          marks: document.querySelectorAll('#renameList .gd-match-mark').length,
          texts: Array.prototype.map.call(document.querySelectorAll('#renameList .rename-item-text'), function(e){return e.innerText;}),
          apply: document.getElementById('renameApply').textContent,
          only: !!document.getElementById('renameOnly')
        })""")
        assert rinfo["items"] == 2 and rinfo["marks"] == 3 and rinfo["only"], rinfo
        assert any("可可豆印" in t and "热可可" in t for t in rinfo["texts"]), rinfo["texts"]
        assert any("请帮帮可可" in t for t in rinfo["texts"]), rinfo["texts"]
        # 取消勾选第一段（可可豆印 / 热可可属于误判，保留原文），只替换对白段落
        ws.ev("""(function(){
          var items = document.querySelectorAll('#renameList .rename-item');
          for (var i = 0; i < items.length; i++) {
            if (items[i].innerText.indexOf('帮帮可可') < 0) {
              var ck = items[i].querySelector('.rename-check');
              ck.checked = false;
              ck.dispatchEvent(new Event('change', {bubbles:true}));
            }
          }
          return true;
        })()""")
        wait_for(lambda: ws.ev("document.getElementById('renameApply').textContent.indexOf('（1）') >= 0"), 5, "selected count updated")
        shot("m6-rename-matches.png")
        ws.ev("document.getElementById('renameApply').click(); true")
        wait_for(lambda: ws.ev("document.getElementById('modalMask').hidden"), 10, "rename modal closed")
        wait_for(lambda: ws.ev("!!document.querySelector('.g-node[data-id=\"ARC-02-024\"] .g-node-name') && document.querySelector('.g-node[data-id=\"ARC-02-024\"] .g-node-name').textContent === '可可儿'"), 10, "node label renamed")
        wait_for(lambda: ws.ev("!!document.querySelector('#graphDetail .gd-cn') && document.querySelector('#graphDetail .gd-cn').textContent === '可可儿'"), 10, "sidebar name renamed")
        assert ws.ev("document.querySelector('#graphDetail .gd-title').textContent") == '“甜晶助教”'
        g = http_json("/api/graph")[1]
        assert next(c for c in g["characters"] if c["id"] == "ARC-02-024")["cnName"] == "可可儿"
        card_cocoa = next(c for c in http_json("/api/cards")[1]["cards"] if c["id"] == "ARC-02-024")
        assert card_cocoa["header"][1]["value"] == "cocoa（可可儿 / “甜晶助教”）", card_cocoa["header"][1]
        vals = {it["label"]: it["value"] for sec in card_cocoa["sections"] for it in sec["items"]}
        assert "可可豆印" in vals["灵印位置与敏感度"] and "热可可与香草" in vals["灵印位置与敏感度"], "取消勾选的段落应保留原文"
        assert vals["失谐躁动表现（战损/堕落状态）"].find("请帮帮可可儿") >= 0, vals["失谐躁动表现（战损/堕落状态）"]
        toast_txt = ws.ev("document.getElementById('toast').textContent")
        assert "已将中文名改为「可可儿」" in toast_txt and "替换 1 处" in toast_txt, toast_txt
        with open(os.path.join(data_dir, "characters", "custom.json"), encoding="utf-8") as f:
            custom_doc = json.load(f)
        assert custom_doc["cnNames"].get("ARC-02-024") == "可可儿", custom_doc.get("cnNames")
        with open(os.path.join(data_dir, "characters", "cards.json"), encoding="utf-8") as f:
            persisted = json.load(f)
        pc = next(c for c in persisted["cards"] if c["id"] == "ARC-02-024")
        assert pc["header"][1]["value"] == "cocoa（可可儿 / “甜晶助教”）"
        assert any("请帮帮可可儿" in it["value"] for sec in pc["sections"] for it in sec["items"])
        assert any("可可豆印" in it["value"] and "热可可与香草" in it["value"] for sec in pc["sections"] for it in sec["items"])
        assert ws.ev("window.__errs.length") == 0, ws.ev("window.__errs")
        print("PASS  sidebar rename edit lists matched paragraphs, lets user uncheck misjudged ones, updates node/sidebar/card and persists")

    finally:
        if chrome is not None:
            subprocess.run(["taskkill", "/PID", str(chrome.pid), "/T", "/F"], capture_output=True)
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)
        time.sleep(0.4)
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print("kept workdir:", work)
    print("M5 CARDS SELFTEST PASS")


if __name__ == "__main__":
    main()
