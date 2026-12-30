using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ModelBrowser.Services;

public sealed class CardField
{
    public string Label { get; set; } = "";
    public string Value { get; set; } = "";
}

public sealed class CardSection
{
    public string Title { get; set; } = "";
    public List<CardField> Items { get; set; } = new();
}

public sealed class CharacterCard
{
    public int Order { get; set; }
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public List<CardField> Header { get; set; } = new();
    public List<CardSection> Sections { get; set; } = new();
}

public sealed class CharacterCardDataset
{
    public int Version { get; set; } = 1;
    public DateTimeOffset UpdatedAt { get; set; }
    public List<CharacterCard> Cards { get; set; } = new();
}

public sealed class CardRelationEdit
{
    public string CharacterId { get; set; } = "";
    public string CardName { get; set; } = "";
    public string Text { get; set; } = "";
}

public sealed class CardCnNameChange
{
    public string CharacterId { get; set; } = "";
    public string CnName { get; set; } = "";
}

public sealed class CardNameMatch
{
    public string Key { get; set; } = "";
    public string CardId { get; set; } = "";
    public string CardName { get; set; } = "";
    public string Label { get; set; } = "";
    public int Count { get; set; }
    public string Value { get; set; } = "";
}

public sealed class CardRenameOutcome
{
    public bool Ok { get; set; } = true;
    public string? Error { get; set; }
    public bool HeaderUpdated { get; set; }
    public int ReplacedFields { get; set; }
    public int ReplacedOccurrences { get; set; }
    public int CardsChanged { get; set; }
}

public sealed class CardRarityOutcome
{
    public bool Ok { get; set; } = true;
    public bool NotFound { get; set; }
    public string? Error { get; set; }
    public string CharacterId { get; set; } = "";
    public string PreviousRarity { get; set; } = "R";
    public string Rarity { get; set; } = "R";
    public bool Unchanged { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
}

public sealed class CardImportResult
{
    public int Updated { get; set; }
    public List<string> Errors { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
    public List<CardRelationEdit> RelationEdits { get; set; } = new();
    public List<CardCnNameChange> NameChanges { get; set; } = new();
    public List<NewCharacterInfo> NewCharacters { get; set; } = new();
}

/// <summary>
/// 人物卡数据：种子来自发布目录 web\graph\cards.json，导入后的修改保存在
/// data\characters\cards.json。按角色编号与人物关系网一一对应。
/// </summary>
public sealed class CharacterCardStore
{
    private readonly object _gate = new();
    private readonly string _seedPath;
    private readonly string _persistPath;
    private readonly Action<string>? _log;
    private List<CharacterCard> _cards = new();
    private Dictionary<string, CharacterCard> _byId = new(StringComparer.Ordinal);
    private DateTimeOffset _updatedAt = DateTimeOffset.MinValue;

    public CharacterCardStore(string seedPath, string dataRoot, Action<string>? log = null)
    {
        _log = log;
        _seedPath = Path.GetFullPath(seedPath);
        _persistPath = Path.Combine(Path.GetFullPath(dataRoot), "characters", "cards.json");
        Load();
    }

    public DateTimeOffset UpdatedAt
    {
        get { lock (_gate) return _updatedAt; }
    }

    private void Load()
    {
        var path = File.Exists(_persistPath) ? _persistPath : _seedPath;
        if (!File.Exists(path))
        {
            _log?.Invoke("character cards missing: " + path);
            return;
        }
        try
        {
            var doc = JsonSerializer.Deserialize<CharacterCardDataset>(
                File.ReadAllText(path, Encoding.UTF8), AtomicFile.JsonRead);
            if (doc?.Cards == null) return;
            var cards = new List<CharacterCard>();
            foreach (var raw in doc.Cards)
            {
                if (raw == null) continue;
                raw.Id = ResolveId(raw);
                if (string.IsNullOrEmpty(raw.Id)) continue;
                raw.Header ??= new();
                raw.Sections ??= new();
                foreach (var sec in raw.Sections) sec.Items ??= new();
                NormalizeTeam(raw);
                cards.Add(raw);
            }
            lock (_gate)
            {
                _cards = cards.OrderBy(c => c.Order).ToList();
                _byId = _cards.GroupBy(c => c.Id).ToDictionary(g => g.Key, g => g.Last(), StringComparer.Ordinal);
                _cards = _byId.Values.OrderBy(c => c.Order).ToList();
                _updatedAt = doc.UpdatedAt;
            }
            _log?.Invoke("character cards loaded: " + _cards.Count + " from " + path);
        }
        catch (Exception ex)
        {
            _log?.Invoke("character cards load failed: " + ex.Message);
        }
    }

    private static readonly Regex TeamCountRe = new(@"\s*[（(]\s*\d+\s*人\s*[）)]\s*$", RegexOptions.Compiled);

    /// <summary>所属小队只保留队伍名，去掉「（5人）」这类人数尾巴。</summary>
    private static void NormalizeTeam(CharacterCard card)
    {
        foreach (var f in card.Header)
            if (f.Label == "所属小队") f.Value = TeamCountRe.Replace(f.Value, "").Trim();
    }

    private static string ResolveId(CharacterCard card)
    {
        if (!string.IsNullOrWhiteSpace(card.Id)) return card.Id.Trim();
        var f = card.Header.FirstOrDefault(x => x.Label == "角色编号");
        return (f?.Value ?? "").Trim();
    }

    private static CharacterCard Clone(CharacterCard c)
    {
        return new CharacterCard
        {
            Order = c.Order,
            Id = c.Id,
            Name = c.Name,
            Header = c.Header.Select(f => new CardField { Label = f.Label, Value = f.Value }).ToList(),
            Sections = c.Sections.Select(s => new CardSection
            {
                Title = s.Title,
                Items = s.Items.Select(i => new CardField { Label = i.Label, Value = i.Value }).ToList(),
            }).ToList(),
        };
    }

    public List<CharacterCard> GetCards()
    {
        lock (_gate) return _cards.Select(Clone).ToList();
    }

    public CharacterCard? GetCard(string id)
    {
        lock (_gate) return _byId.TryGetValue(id, out var c) ? Clone(c) : null;
    }

    /// <summary>返回人物卡「姓名/称号」中显示的中文名；没有该姓名栏时返回 null。</summary>
    public string? GetDisplayedCnName(string characterId)
    {
        lock (_gate)
        {
            if (!_byId.TryGetValue(characterId, out var card)) return null;
            return CardCnName(card);
        }
    }

    // ------------------------------------------------------------ rarity ---

    /// <summary>人物卡编辑只允许 SSR、SR、R 三档。</summary>
    public static bool TryNormalizeRarity(string? raw, out string rarity)
    {
        var value = (raw ?? "").Trim().ToUpperInvariant();
        if (value == "SSR" || value == "SR" || value == "R")
        {
            rarity = value;
            return true;
        }
        rarity = "";
        return false;
    }

    /// <summary>
    /// 旧人物卡中存在「UR / SSR（最高规格）」等历史写法；关系网与编辑框只使用
    /// SSR / SR / R 三档，旧写法按其中包含的最高允许档位显示（UR/SSR → SSR）。
    /// 用户真正保存时再规范化字段。
    /// </summary>
    public static string EffectiveRarity(string? raw)
    {
        if (TryNormalizeRarity(raw, out var rarity)) return rarity;
        var value = (raw ?? "").Trim().ToUpperInvariant();
        if (value.Length == 0) return "R";
        if (value.Contains("SSR", StringComparison.Ordinal)) return "SSR";
        if (value.Contains("SR", StringComparison.Ordinal)) return "SR";
        return "R";
    }

    public CardRarityOutcome SetRarity(string characterId, string? rawRarity)
    {
        var outcome = new CardRarityOutcome { CharacterId = characterId };
        if (!TryNormalizeRarity(rawRarity, out var rarity))
        {
            outcome.Ok = false;
            outcome.Error = "稀有度只能是 SSR、SR 或 R";
            return outcome;
        }
        lock (_gate)
        {
            var idx = _cards.FindIndex(c => c.Id == characterId);
            if (idx < 0)
            {
                outcome.Ok = false;
                outcome.NotFound = true;
                outcome.Error = "人物卡不存在";
                return outcome;
            }
            var cards = _cards.Select(Clone).ToList();
            var target = cards[idx];
            var field = target.Header.FirstOrDefault(f => f.Label == "稀有度");
            outcome.PreviousRarity = EffectiveRarity(field?.Value);
            outcome.Rarity = rarity;
            outcome.UpdatedAt = _updatedAt;
            if (field != null && field.Value == rarity)
            {
                outcome.Unchanged = true;
                return outcome;
            }
            if (field == null)
                target.Header.Add(new CardField { Label = "稀有度", Value = rarity });
            else
                field.Value = rarity;

            var updatedAt = DateTimeOffset.Now;
            var payload = new CharacterCardDataset
            {
                Version = 1,
                UpdatedAt = updatedAt,
                Cards = cards.Select(Clone).ToList(),
            };
            try
            {
                AtomicFile.WriteJson(_persistPath, payload);
            }
            catch (Exception ex)
            {
                _log?.Invoke("character card rarity save failed: " + ex.Message);
                outcome.Ok = false;
                outcome.Error = "保存人物卡失败：" + ex.Message;
                return outcome;
            }
            _cards = cards.OrderBy(c => c.Order).ToList();
            _byId = _cards.GroupBy(c => c.Id).ToDictionary(g => g.Key, g => g.Last(), StringComparer.Ordinal);
            _updatedAt = updatedAt;
            outcome.UpdatedAt = updatedAt;
            _log?.Invoke("character card rarity changed: " + characterId + " " +
                         outcome.PreviousRarity + " -> " + rarity);
            return outcome;
        }
    }

    // ------------------------------------------------------------- rename --

    private static int CountOccurrences(string? text, string needle)
    {
        if (string.IsNullOrEmpty(text) || needle.Length == 0) return 0;
        var count = 0;
        var idx = 0;
        while ((idx = text.IndexOf(needle, idx, StringComparison.Ordinal)) >= 0)
        {
            count++;
            idx += needle.Length;
        }
        return count;
    }

    private static string HeaderKey(string cardId, int index) => cardId + "|h|" + index;
    private static string ItemKey(string cardId, int sectionIndex, int itemIndex) => cardId + "|i|" + sectionIndex + "|" + itemIndex;

    /// <summary>列出所有人物卡中提到旧中文名的字段（不含角色姓名栏），供改名时由用户勾选是否替换。</summary>
    public List<CardNameMatch> FindNameMatches(string? oldName)
    {
        var matches = new List<CardNameMatch>();
        oldName = oldName ?? "";
        if (oldName.Length == 0) return matches;
        lock (_gate)
        {
            foreach (var c in _cards)
            {
                for (var i = 0; i < c.Header.Count; i++)
                {
                    var f = c.Header[i];
                    if (f.Label == "角色编号" || f.Label == "姓名/称号") continue;
                    var count = CountOccurrences(f.Value, oldName);
                    if (count == 0) continue;
                    matches.Add(new CardNameMatch
                    {
                        Key = HeaderKey(c.Id, i), CardId = c.Id, CardName = c.Name,
                        Label = f.Label, Count = count, Value = f.Value ?? "",
                    });
                }
                for (var si = 0; si < c.Sections.Count; si++)
                {
                    var items = c.Sections[si].Items;
                    for (var ii = 0; ii < items.Count; ii++)
                    {
                        var it = items[ii];
                        var count = CountOccurrences(it.Value, oldName);
                        if (count == 0) continue;
                        matches.Add(new CardNameMatch
                        {
                            Key = ItemKey(c.Id, si, ii), CardId = c.Id, CardName = c.Name,
                            Label = it.Label, Count = count, Value = it.Value ?? "",
                        });
                    }
                }
            }
        }
        return matches;
    }

    /// <summary>姓名栏里的中文名部分替换为新名，保留英文名与称号。</summary>
    private static string ReplaceHeaderCn(string? value, string oldCn, string newCn)
    {
        var raw = value ?? "";
        var m = Regex.Match(raw, @"^(\s*[^（(]+?)\s*[（(](.+)[）)]\s*$");
        if (m.Success)
        {
            var en = m.Groups[1].Value.Trim();
            var inside = m.Groups[2].Value;
            var slash = inside.IndexOf('/');
            var title = slash >= 0 ? inside[(slash + 1)..].Trim() : "";
            return en + "（" + newCn + (title.Length > 0 ? " / " + title : "") + "）";
        }
        var trimmed = raw.Trim();
        if (trimmed.Length == 0 || trimmed == oldCn || trimmed == newCn) return newCn;
        return raw.Replace(oldCn, newCn, StringComparison.Ordinal);
    }

    /// <summary>
    /// 修改人物卡的姓名栏，并按 replaceKeys 指定的字段把旧中文名替换为新名。
    /// 未出现在 replaceKeys 里的字段保持原样（用户判定为误判的段落）。
    /// </summary>
    public CardRenameOutcome RenameCharacterCn(string characterId, string oldCn, string newCn, IReadOnlyCollection<string>? replaceKeys)
    {
        var outcome = new CardRenameOutcome();
        if (string.IsNullOrEmpty(oldCn) || oldCn == newCn) return outcome;
        lock (_gate)
        {
            var cards = _cards.Select(Clone).ToList();
            var keys = new HashSet<string>(replaceKeys ?? Array.Empty<string>(), StringComparer.Ordinal);
            var changedIds = new HashSet<string>(StringComparer.Ordinal);

            var target = cards.FirstOrDefault(c => c.Id == characterId);
            if (target != null)
            {
                var hf = target.Header.FirstOrDefault(f => f.Label == "姓名/称号");
                if (hf != null)
                {
                    var next = ReplaceHeaderCn(hf.Value, oldCn, newCn);
                    if (next != hf.Value)
                    {
                        hf.Value = next;
                        outcome.HeaderUpdated = true;
                        changedIds.Add(target.Id);
                    }
                }
            }

            if (keys.Count > 0)
            {
                foreach (var c in cards)
                {
                    for (var i = 0; i < c.Header.Count; i++)
                    {
                        var f = c.Header[i];
                        if (f.Label == "角色编号" || f.Label == "姓名/称号") continue;
                        if (!keys.Contains(HeaderKey(c.Id, i))) continue;
                        var count = CountOccurrences(f.Value, oldCn);
                        if (count == 0) continue;
                        f.Value = (f.Value ?? "").Replace(oldCn, newCn, StringComparison.Ordinal);
                        outcome.ReplacedFields++;
                        outcome.ReplacedOccurrences += count;
                        changedIds.Add(c.Id);
                    }
                    for (var si = 0; si < c.Sections.Count; si++)
                    {
                        var items = c.Sections[si].Items;
                        for (var ii = 0; ii < items.Count; ii++)
                        {
                            if (!keys.Contains(ItemKey(c.Id, si, ii))) continue;
                            var it = items[ii];
                            var count = CountOccurrences(it.Value, oldCn);
                            if (count == 0) continue;
                            it.Value = (it.Value ?? "").Replace(oldCn, newCn, StringComparison.Ordinal);
                            outcome.ReplacedFields++;
                            outcome.ReplacedOccurrences += count;
                            changedIds.Add(c.Id);
                        }
                    }
                }
            }

            if (changedIds.Count == 0) return outcome;

            var updatedAt = DateTimeOffset.Now;
            var payload = new CharacterCardDataset
            {
                Version = 1,
                UpdatedAt = updatedAt,
                Cards = cards.Select(Clone).ToList(),
            };
            try
            {
                AtomicFile.WriteJson(_persistPath, payload);
            }
            catch (Exception ex)
            {
                _log?.Invoke("character cards rename save failed: " + ex.Message);
                return new CardRenameOutcome { Ok = false, Error = "保存人物卡失败：" + ex.Message };
            }
            _cards = cards.OrderBy(c => c.Order).ToList();
            _byId = _cards.GroupBy(c => c.Id).ToDictionary(g => g.Key, g => g.Last(), StringComparer.Ordinal);
            _updatedAt = updatedAt;
            outcome.CardsChanged = changedIds.Count;
            _log?.Invoke("character card renamed: " + characterId + " " + oldCn + " -> " + newCn +
                         " header=" + outcome.HeaderUpdated + " fields=" + outcome.ReplacedFields +
                         " occurrences=" + outcome.ReplacedOccurrences);
            return outcome;
        }
    }

    // ------------------------------------------------------------- export --

    public string ExportMarkdown()
    {
        var cards = GetCards();
        var sb = new StringBuilder();
        foreach (var c in cards)
        {
            sb.Append("### ").Append(c.Order.ToString("000")).Append(". ").Append(c.Name).Append('\n');
            sb.Append('\n');
            foreach (var f in c.Header)
                sb.Append("> **【").Append(f.Label).Append("】**：").Append(f.Value).Append('\n');
            foreach (var s in c.Sections)
            {
                sb.Append('\n').Append("#### —— ").Append(s.Title).Append(" ——\n");
                foreach (var it in s.Items)
                    sb.Append("* **").Append(it.Label).Append("**：").Append(it.Value).Append('\n');
            }
            sb.Append('\n');
            sb.Append("------------------").Append(c.Name).Append("------------------\n\n");
        }
        return sb.ToString();
    }

    private static List<string> CsvColumns(IReadOnlyList<CharacterCard> cards)
    {
        var cols = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        void Add(string s)
        {
            if (!string.IsNullOrWhiteSpace(s) && seen.Add(s)) cols.Add(s);
        }
        Add("序号");
        Add("角色编号");
        Add("名字");
        foreach (var c in cards)
            foreach (var f in c.Header)
                if (f.Label != "角色编号") Add(f.Label);
        foreach (var c in cards)
            foreach (var s in c.Sections)
                foreach (var it in s.Items) Add(it.Label);
        return cols;
    }

    private static string CsvValue(CharacterCard c, string col)
    {
        if (col == "序号") return c.Order.ToString();
        if (col == "角色编号") return c.Id;
        if (col == "名字") return c.Name;
        var hf = c.Header.FirstOrDefault(f => f.Label == col);
        if (hf != null) return hf.Value;
        foreach (var s in c.Sections)
        {
            var it = s.Items.FirstOrDefault(x => x.Label == col);
            if (it != null) return it.Value;
        }
        return "";
    }

    private static string CsvCell(string? v) => "\"" + (v ?? "").Replace("\"", "\"\"") + "\"";

    public string ExportCsv()
    {
        var cards = GetCards();
        var cols = CsvColumns(cards);
        var sb = new StringBuilder();
        sb.Append('\uFEFF');
        sb.Append(string.Join(",", cols.Select(CsvCell))).Append("\r\n");
        foreach (var c in cards)
            sb.Append(string.Join(",", cols.Select(col => CsvCell(CsvValue(c, col))))).Append("\r\n");
        return sb.ToString();
    }

    public static List<List<string>> ParseCsv(string text)
    {
        var rows = new List<List<string>>();
        var row = new List<string>();
        var sb = new StringBuilder();
        var q = false;
        if (text.Length > 0 && text[0] == '\uFEFF') text = text[1..];
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (q)
            {
                if (ch == '"')
                {
                    if (i + 1 < text.Length && text[i + 1] == '"') { sb.Append('"'); i++; }
                    else q = false;
                }
                else sb.Append(ch);
            }
            else if (ch == '"') q = true;
            else if (ch == ',')
            {
                row.Add(sb.ToString());
                sb.Clear();
            }
            else if (ch == '\r' || ch == '\n')
            {
                if (ch == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
                row.Add(sb.ToString());
                sb.Clear();
                rows.Add(row);
                row = new List<string>();
            }
            else sb.Append(ch);
        }
        if (sb.Length > 0 || row.Count > 0)
        {
            row.Add(sb.ToString());
            rows.Add(row);
        }
        return rows;
    }

    // ------------------------------------------------------------- import --

    private static readonly Regex CardStartRe = new(@"^###\s+(\d+)\.\s+(.+?)\s*$", RegexOptions.Compiled);
    private static readonly Regex SectionRe = new(@"^####\s*[—\-]+\s*(.+?)\s*[—\-]+\s*$", RegexOptions.Compiled);
    private static readonly Regex HeaderRe = new(@"^>\s*\*\*【(.+?)】\*\*\s*[：:]\s*(.*)$", RegexOptions.Compiled);
    private static readonly Regex ItemRe = new(@"^[*-]\s*\*\*(.+?)\*\*\s*[：:]\s*(.*)$", RegexOptions.Compiled);

    private sealed class ParsedCard
    {
        public int Order;
        public string Name = "";
        public string Id = "";
        public List<CardField> Header = new();
        public List<CardSection> Sections = new();
    }

    private static List<ParsedCard> ParseMarkdown(string content)
    {
        var lines = content.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        var cards = new List<ParsedCard>();
        ParsedCard? cur = null;
        CardSection? section = null;
        foreach (var rawLine in lines)
        {
            var line = rawLine.Trim();
            var cm = CardStartRe.Match(line);
            if (cm.Success)
            {
                cur = new ParsedCard { Order = int.TryParse(cm.Groups[1].Value, out var n) ? n : 0, Name = cm.Groups[2].Value.Trim() };
                section = null;
                cards.Add(cur);
                continue;
            }
            if (cur == null || line.Length == 0) continue;
            if (line.StartsWith("----", StringComparison.Ordinal)) continue;
            var sm = SectionRe.Match(line);
            if (sm.Success)
            {
                section = new CardSection { Title = sm.Groups[1].Value.Trim() };
                cur.Sections.Add(section);
                continue;
            }
            var hm = HeaderRe.Match(line);
            if (hm.Success)
            {
                cur.Header.Add(new CardField { Label = hm.Groups[1].Value.Trim(), Value = hm.Groups[2].Value.Trim() });
                continue;
            }
            var im = ItemRe.Match(line);
            if (im.Success && section != null)
            {
                section.Items.Add(new CardField { Label = im.Groups[1].Value.Trim(), Value = im.Groups[2].Value.Trim() });
            }
        }
        foreach (var c in cards)
        {
            var idf = c.Header.FirstOrDefault(x => x.Label == "角色编号");
            c.Id = (idf?.Value ?? "").Trim();
        }
        return cards;
    }

    public CardImportResult ImportMarkdown(string content)
    {
        var parsed = ParseMarkdown(content);
        var result = new CardImportResult();
        var changed = new HashSet<string>(StringComparer.Ordinal);
        lock (_gate)
        {
            foreach (var pc in parsed)
            {
                if (string.IsNullOrEmpty(pc.Id))
                {
                    result.Errors.Add("人物卡「" + (pc.Name.Length > 0 ? pc.Name : "未命名") + "」缺少【角色编号】");
                    continue;
                }
                var isNew = !_byId.TryGetValue(pc.Id, out var existing);
                CharacterCard next;
                if (isNew)
                {
                    next = new CharacterCard
                    {
                        Id = pc.Id,
                        Order = pc.Order > 0 ? pc.Order : NextOrder(),
                        Name = pc.Name,
                        Header = pc.Header,
                        Sections = pc.Sections,
                    };
                }
                else
                {
                    next = new CharacterCard
                    {
                        Id = pc.Id,
                        Order = pc.Order > 0 ? pc.Order : existing!.Order,
                        Name = pc.Name.Length > 0 ? pc.Name : existing.Name,
                        Header = pc.Header,
                        Sections = pc.Sections,
                    };
                }
                var idField = next.Header.FirstOrDefault(x => x.Label == "角色编号");
                if (idField == null) next.Header.Insert(0, new CardField { Label = "角色编号", Value = pc.Id });
                else idField.Value = pc.Id;
                NormalizeTeam(next);
                if (isNew)
                {
                    if (!TryNewCharacterInfo(next, out var info, out var err))
                    {
                        result.Errors.Add("新人物卡 " + pc.Id + "：" + err);
                        continue;
                    }
                    next.Name = info.Name;
                    result.NewCharacters.Add(info);
                }
                ReplaceLocked(next);
                changed.Add(pc.Id);
                var cnName = CardCnName(next);
                if (cnName != null)
                    result.NameChanges.Add(new CardCnNameChange { CharacterId = pc.Id, CnName = cnName });
                var relEdit = FindRelationEdit(next);
                if (relEdit != null) result.RelationEdits.Add(relEdit);
            }
            if (changed.Count > 0) SaveLocked();
        }
        result.Updated = changed.Count;
        return result;
    }

    public CardImportResult ImportCsv(string content)
    {
        var rows = ParseCsv(content);
        if (rows.Count == 0) throw new ArgumentException("CSV 内容为空");
        var header = rows[0].Select(h => h.Trim()).ToList();
        var idCol = header.FindIndex(h => h == "角色编号");
        if (idCol < 0) throw new ArgumentException("CSV 缺少「角色编号」列");
        var result = new CardImportResult();
        var changed = new HashSet<string>(StringComparer.Ordinal);
        var relCol = header.FindIndex(h => h == "关系网");
        lock (_gate)
        {
            for (var r = 1; r < rows.Count; r++)
            {
                var row = rows[r];
                if (row.All(string.IsNullOrWhiteSpace)) continue;
                string Cell(int idx) => idx >= 0 && idx < row.Count ? row[idx] : "";
                var id = Cell(idCol).Trim();
                if (id.Length == 0)
                {
                    result.Errors.Add("第 " + (r + 1) + " 行：角色编号为空");
                    continue;
                }
                var isNew = !_byId.TryGetValue(id, out var existing);
                CharacterCard next;
                if (isNew)
                {
                    if (!header.Contains("姓名/称号") || !header.Contains("阵营") || !header.Contains("所属小队"))
                    {
                        result.Errors.Add("第 " + (r + 1) + " 行：未找到角色编号 " + id + "，且缺少新建人物所需列（姓名/称号、阵营、所属小队）");
                        continue;
                    }
                    next = CreateBlankFromTemplate(id);
                    next.Order = NextOrder();
                }
                else next = Clone(existing!);
                for (var c = 0; c < header.Count && c < row.Count; c++)
                {
                    var col = header[c];
                    if (col.Length == 0 || col == "角色编号") continue;
                    var val = row[c].Trim();
                    if (col == "序号")
                    {
                        if (int.TryParse(val, out var n) && n > 0) next.Order = n;
                        continue;
                    }
                    if (col == "名字")
                    {
                        if (val.Length > 0) next.Name = val;
                        continue;
                    }
                    var hf = next.Header.FirstOrDefault(x => x.Label == col);
                    if (hf != null)
                    {
                        hf.Value = val;
                        continue;
                    }
                    foreach (var sec in next.Sections)
                    {
                        var it = sec.Items.FirstOrDefault(x => x.Label == col);
                        if (it == null) continue;
                        it.Value = val;
                        break;
                    }
                }
                next.Id = id;
                var idField = next.Header.FirstOrDefault(x => x.Label == "角色编号");
                if (idField == null) next.Header.Insert(0, new CardField { Label = "角色编号", Value = id });
                else idField.Value = id;
                NormalizeTeam(next);
                if (isNew)
                {
                    if (!TryNewCharacterInfo(next, out var info, out var err))
                    {
                        result.Errors.Add("第 " + (r + 1) + " 行：" + err);
                        continue;
                    }
                    next.Name = info.Name;
                    result.NewCharacters.Add(info);
                }
                ReplaceLocked(next);
                changed.Add(id);
                var cnName = CardCnName(next);
                if (cnName != null)
                    result.NameChanges.Add(new CardCnNameChange { CharacterId = id, CnName = cnName });
                if (relCol >= 0)
                {
                    var relEdit = FindRelationEdit(next);
                    if (relEdit != null) result.RelationEdits.Add(relEdit);
                }
            }
            if (changed.Count > 0) SaveLocked();
        }
        result.Updated = changed.Count;
        return result;
    }

    private int NextOrder()
    {
        var max = 0;
        foreach (var c in _cards) max = Math.Max(max, c.Order);
        return max + 1;
    }

    private static (string en, string cn, string title) ParseNameTitle(string? raw, string fallback)
    {
        raw = (raw ?? "").Trim();
        if (raw.Length == 0) return (fallback, fallback, "");
        // 英文名可能自带半角括号（如 luna (2)），只用最后一组不嵌套的括号拆中文名/称号。
        var m = Regex.Match(raw, @"^(.+?)\s*[（(]([^（(）)]+)[）)]\s*$");
        if (!m.Success) return (raw, raw, "");
        var en = m.Groups[1].Value.Trim();
        var inside = m.Groups[2].Value.Trim();
        var slash = inside.IndexOf('/');
        var cn = slash >= 0 ? inside[..slash].Trim() : inside;
        var title = slash >= 0 ? inside[(slash + 1)..].Trim() : "";
        title = title.Trim('“', '”', '"', '\'', '「', '」', '『', '』', ' ');
        if (cn.Length == 0) cn = en;
        return (en, cn, title);
    }

    private static string? CardCnName(CharacterCard card)
    {
        var nameTitle = HeaderValue(card, "姓名/称号");
        if (nameTitle.Length == 0) return null;
        var parsed = ParseNameTitle(nameTitle, card.Name);
        var cn = parsed.cn.Trim();
        return cn.Length > 0 ? cn : null;
    }

    private static string HeaderValue(CharacterCard card, string label)
    {
        var f = card.Header.FirstOrDefault(x => x.Label == label);
        return (f?.Value ?? "").Trim();
    }

    private static bool TryNewCharacterInfo(CharacterCard card, out NewCharacterInfo info, out string error)
    {
        info = new NewCharacterInfo();
        error = "";
        var nameTitle = HeaderValue(card, "姓名/称号");
        var parsed = ParseNameTitle(nameTitle, card.Name);
        var name = parsed.en.Length > 0 ? parsed.en : card.Name.Trim();
        if (name.Length == 0) { error = "缺少【姓名/称号】"; return false; }
        var faction = HeaderValue(card, "阵营");
        var squad = HeaderValue(card, "所属小队");
        if (faction.Length == 0) { error = "缺少【阵营】"; return false; }
        if (squad.Length == 0) { error = "缺少【所属小队】"; return false; }
        info = new NewCharacterInfo
        {
            Id = card.Id,
            Name = name,
            CnName = parsed.cn.Length > 0 ? parsed.cn : name,
            Title = parsed.title,
            FactionName = faction,
            SquadName = squad,
        };
        return true;
    }

    private CharacterCard CreateBlankFromTemplate(string id)
    {
        var headerLabels = new List<string> { "角色编号" };
        var sectionOrder = new List<string>();
        var itemMap = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var c in _cards)
        {
            foreach (var f in c.Header)
            {
                if (f.Label.Length > 0 && !headerLabels.Contains(f.Label)) headerLabels.Add(f.Label);
            }
            foreach (var sec in c.Sections)
            {
                if (!itemMap.TryGetValue(sec.Title, out var labels))
                {
                    sectionOrder.Add(sec.Title);
                    labels = new List<string>();
                    itemMap[sec.Title] = labels;
                }
                foreach (var it in sec.Items)
                    if (it.Label.Length > 0 && !labels.Contains(it.Label)) labels.Add(it.Label);
            }
        }
        if (!headerLabels.Contains("姓名/称号")) headerLabels.Add("姓名/称号");
        if (!headerLabels.Contains("阵营")) headerLabels.Add("阵营");
        if (!headerLabels.Contains("所属小队")) headerLabels.Add("所属小队");
        if (sectionOrder.Count == 0)
            sectionOrder.AddRange(new[] { "公开档案", "机密附录", "排压与契约调律" });
        var card = new CharacterCard { Id = id, Order = 0, Name = "" };
        foreach (var label in headerLabels) card.Header.Add(new CardField { Label = label, Value = "" });
        foreach (var title in sectionOrder)
        {
            var sec = new CardSection { Title = title };
            if (itemMap.TryGetValue(title, out var labels))
            {
                foreach (var label in labels) sec.Items.Add(new CardField { Label = label, Value = "" });
            }
            card.Sections.Add(sec);
        }
        return card;
    }

    /// <summary>新建人物节点失败时回滚刚写入的人物卡。</summary>
    public void RemoveCard(string id)
    {
        lock (_gate)
        {
            if (!_byId.Remove(id)) return;
            _cards.RemoveAll(c => c.Id == id);
            SaveLocked();
        }
    }

    private static CardRelationEdit? FindRelationEdit(CharacterCard card)
    {
        var item = card.Sections.SelectMany(s => s.Items).FirstOrDefault(i => i.Label == "关系网");
        if (item == null) return null;
        return new CardRelationEdit { CharacterId = card.Id, CardName = card.Name, Text = item.Value ?? "" };
    }

    private void ReplaceLocked(CharacterCard card)
    {
        _byId[card.Id] = card;
        var idx = _cards.FindIndex(c => c.Id == card.Id);
        if (idx >= 0) _cards[idx] = card;
        else _cards.Add(card);
        _cards = _cards.OrderBy(c => c.Order).ToList();
    }

    private void SaveLocked()
    {
        _updatedAt = DateTimeOffset.Now;
        var payload = new CharacterCardDataset
        {
            Version = 1,
            UpdatedAt = _updatedAt,
            Cards = _cards.Select(Clone).ToList(),
        };
        AtomicFile.WriteJson(_persistPath, payload);
        _log?.Invoke("character cards saved: " + _cards.Count + " -> " + _persistPath);
    }
}
