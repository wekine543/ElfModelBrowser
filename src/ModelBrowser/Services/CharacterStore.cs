using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ModelBrowser.Services;

public sealed class CharacterRelation
{
    public string? TargetId { get; set; }
    public string Target { get; set; } = "";
    public string Label { get; set; } = "";
}

public sealed class GraphCharacter
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string CnName { get; set; } = "";
    public string Title { get; set; } = "";
    public string FactionId { get; set; } = "";
    public string SquadId { get; set; } = "";
    public string? Avatar { get; set; }
    public double X { get; set; }
    public double Y { get; set; }
    public int Q { get; set; }
    public int R { get; set; }
    public List<CharacterRelation> Relations { get; set; } = new();
}

public sealed class GraphFaction
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Color { get; set; } = "";
    public double Cx { get; set; }
    public double Cy { get; set; }
    public double W { get; set; }
    public double H { get; set; }
    public double[][] Hull { get; set; } = Array.Empty<double[]>();
    public int CharacterCount { get; set; }
    public int SquadCount { get; set; }
}

public sealed class GraphSquad
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string ShortName { get; set; } = "";
    public string FactionId { get; set; } = "";
    public double Cx { get; set; }
    public double Cy { get; set; }
    public double W { get; set; }
    public double H { get; set; }
    public int CharacterCount { get; set; }
}

public sealed class GraphEdge
{
    public string Source { get; set; } = "";
    public string Target { get; set; } = "";
    public Dictionary<string, string> Labels { get; set; } = new();
}

public sealed class GraphLayout
{
    public double Width { get; set; }
    public double Height { get; set; }
    public double NodeW { get; set; } = 104;
    public double NodeH { get; set; } = 132;
    public double HexR { get; set; } = 92;
    public double HexH { get; set; } = 159.35;
}

public sealed class CharacterDataset
{
    public int Version { get; set; } = 1;
    public GraphLayout Layout { get; set; } = new();
    public List<GraphFaction> Factions { get; set; } = new();
    public List<GraphSquad> Squads { get; set; } = new();
    public List<GraphCharacter> Characters { get; set; } = new();
    public List<GraphEdge> Edges { get; set; } = new();
}

public sealed class CharacterBinding
{
    public string ModelId { get; set; } = "";
    public DateTimeOffset BoundAt { get; set; }
}

public sealed class NewCharacterInfo
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string CnName { get; set; } = "";
    public string Title { get; set; } = "";
    public string FactionName { get; set; } = "";
    public string SquadName { get; set; } = "";
}

public sealed class CharacterAddOutcome
{
    public bool Created { get; set; }
    public string? Error { get; set; }
}

public sealed class CharacterRenameOutcome
{
    public bool Ok { get; set; }
    public bool Unchanged { get; set; }
    public string OldName { get; set; } = "";
    public string NewName { get; set; } = "";
    public string? Error { get; set; }
}

/// <summary>
/// 人物图鉴的数据集（随 web\graph\characters.json 发布）以及人物与模型库的绑定关系
/// （持久化在 data\characters\bindings.json）。绑定只记录模型 id，模型是否存在由调用方核对。
/// </summary>
public sealed class CharacterStore
{
    private readonly object _gate = new();
    private readonly string _bindingsPath;
    private readonly string _relationsPath;
    private readonly string _customPath;
    private readonly string _avatarDir;
    private readonly Action<string>? _log;
    private readonly Dictionary<string, CharacterBinding> _bindings = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<RelationOverrideEntry>> _relationOverrides = new(StringComparer.Ordinal);
    private readonly Dictionary<string, GraphCharacter> _byId = new(StringComparer.Ordinal);
    private readonly CharacterDataset _dataset = new();
    private readonly List<GraphFaction> _customFactions = new();
    private readonly List<GraphSquad> _customSquads = new();
    private readonly List<GraphCharacter> _customCharacters = new();
    private readonly Dictionary<string, string> _avatarFiles = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _cnNameOverrides = new(StringComparer.Ordinal);

    public CharacterDataset Dataset => _dataset;

    public CharacterStore(string datasetPath, string dataRoot, Action<string>? log = null)
    {
        _log = log;
        var charsRoot = Path.Combine(Path.GetFullPath(dataRoot), "characters");
        _bindingsPath = Path.Combine(charsRoot, "bindings.json");
        _relationsPath = Path.Combine(charsRoot, "relations.json");
        _customPath = Path.Combine(charsRoot, "custom.json");
        _avatarDir = Path.Combine(charsRoot, "avatars");
        LoadDataset(datasetPath);
        LoadCustomData();
        LoadBindings();
        LoadRelationOverrides();
    }

    private sealed class CustomDataFile
    {
        public int Version { get; set; } = 1;
        public List<GraphFaction> Factions { get; set; } = new();
        public List<GraphSquad> Squads { get; set; } = new();
        public List<GraphCharacter> Characters { get; set; } = new();
        public Dictionary<string, string> Avatars { get; set; } = new();
        public Dictionary<string, string> CnNames { get; set; } = new();
    }

    private static readonly string[] FactionColors =
    {
        "#3ec6c0", "#ff9257", "#4a9eff", "#6f7dff", "#a98cff", "#f5b942", "#ffc861",
        "#e8875d", "#c58cff", "#e08cff", "#5fd68f", "#f08fa8", "#d9b36c", "#d97b7b",
        "#66c2a5", "#fc8d62", "#8da0cb", "#e78ac3", "#a6d854", "#ffd92f",
    };

    private void LoadCustomData()
    {
        if (!File.Exists(_customPath)) return;
        try
        {
            var doc = JsonSerializer.Deserialize<CustomDataFile>(
                File.ReadAllText(_customPath, Encoding.UTF8), AtomicFile.JsonRead);
            if (doc == null) return;
            var factionIds = new HashSet<string>(_dataset.Factions.Select(x => x.Id), StringComparer.Ordinal);
            foreach (var f in doc.Factions ?? new())
            {
                if (f == null || string.IsNullOrEmpty(f.Id) || !factionIds.Add(f.Id)) continue;
                f.CharacterCount = 0;
                f.SquadCount = 0;
                _dataset.Factions.Add(f);
                _customFactions.Add(f);
            }
            var squadIds = new HashSet<string>(_dataset.Squads.Select(x => x.Id), StringComparer.Ordinal);
            foreach (var sq in doc.Squads ?? new())
            {
                if (sq == null || string.IsNullOrEmpty(sq.Id) || !squadIds.Add(sq.Id)) continue;
                sq.CharacterCount = 0;
                _dataset.Squads.Add(sq);
                _customSquads.Add(sq);
            }
            foreach (var kv in doc.Avatars ?? new())
            {
                if (string.IsNullOrWhiteSpace(kv.Key) || string.IsNullOrWhiteSpace(kv.Value)) continue;
                var file = Path.GetFileName(kv.Value);
                if (file.Length == 0 || !File.Exists(Path.Combine(_avatarDir, file))) continue;
                _avatarFiles[kv.Key] = file;
            }
            var charIds = new HashSet<string>(_dataset.Characters.Select(x => x.Id), StringComparer.Ordinal);
            foreach (var c in doc.Characters ?? new())
            {
                if (c == null || string.IsNullOrEmpty(c.Id) || !charIds.Add(c.Id)) continue;
                c.Relations = new();
                c.Avatar = _avatarFiles.TryGetValue(c.Id, out var af) ? BuildAvatarMarker(c.Id, af) : null;
                _dataset.Characters.Add(c);
                _byId[c.Id] = c;
                _customCharacters.Add(c);
            }
            foreach (var kv in _avatarFiles)
            {
                if (_byId.TryGetValue(kv.Key, out var c)) c.Avatar = BuildAvatarMarker(kv.Key, kv.Value);
            }
            foreach (var kv in doc.CnNames ?? new())
            {
                if (string.IsNullOrWhiteSpace(kv.Key) || string.IsNullOrWhiteSpace(kv.Value)) continue;
                if (!_byId.TryGetValue(kv.Key, out var c)) continue;
                c.CnName = kv.Value.Trim();
                _cnNameOverrides[kv.Key] = c.CnName;
            }
            RebuildEdgesLocked();
            UpdateWorldBoundsLocked();
            _log?.Invoke("custom characters loaded: " + _customCharacters.Count + " characters, " +
                         _customFactions.Count + " factions, " + _customSquads.Count + " squads, " +
                         _avatarFiles.Count + " avatars");
        }
        catch (Exception ex)
        {
            _log?.Invoke("custom characters load failed: " + ex.Message);
        }
    }

    private string BuildAvatarMarker(string characterId, string fileName)
    {
        var path = Path.Combine(_avatarDir, fileName);
        var version = File.Exists(path) ? File.GetLastWriteTimeUtc(path).Ticks : 0;
        return "api/characters/" + Uri.EscapeDataString(characterId) + "/avatar?v=" + version;
    }

    private static GraphCharacter CloneCharacterForStore(GraphCharacter c) => new()
    {
        Id = c.Id,
        Name = c.Name,
        CnName = c.CnName,
        Title = c.Title,
        FactionId = c.FactionId,
        SquadId = c.SquadId,
        Avatar = c.Avatar,
        X = c.X,
        Y = c.Y,
        Q = c.Q,
        R = c.R,
        Relations = new(),
    };

    private void SaveCustomLocked()
    {
        var payload = new CustomDataFile
        {
            Version = 1,
            Factions = _customFactions,
            Squads = _customSquads,
            Characters = _customCharacters.Select(CloneCharacterForStore).ToList(),
            Avatars = _avatarFiles,
            CnNames = _cnNameOverrides,
        };
        AtomicFile.WriteJson(_customPath, payload);
    }

    /// <summary>校验中文名是否可用：非空、不过长、不与其他人物的中文名重复。</summary>
    public string? ValidateCnNameRename(string characterId, string? rawNewName)
    {
        var newName = NormalizeCnName(rawNewName);
        if (newName.Length == 0) return "中文名不能为空";
        if (newName.Length > 24) return "中文名不能超过 24 个字";
        lock (_gate)
        {
            if (!_byId.ContainsKey(characterId)) return "人物不存在";
            foreach (var c in _dataset.Characters)
            {
                if (c.Id != characterId && string.Equals(c.CnName, newName, StringComparison.Ordinal))
                    return "中文名「" + newName + "」已被「" + c.Name + "」使用";
            }
        }
        return null;
    }

    public static string NormalizeCnName(string? raw)
    {
        var s = (raw ?? "").Trim();
        var sb = new StringBuilder(s.Length);
        foreach (var ch in s)
        {
            if (ch == '\r' || ch == '\n' || ch == '\t') sb.Append(' ');
            else sb.Append(ch);
        }
        return Regex.Replace(sb.ToString(), @"\s+", " ").Trim();
    }

    /// <summary>修改人物中文名并持久化；旧名由返回值带出，供人物卡正文替换使用。</summary>
    public CharacterRenameOutcome RenameCharacterCn(string characterId, string? rawNewName)
    {
        var newName = NormalizeCnName(rawNewName);
        var error = ValidateCnNameRename(characterId, newName);
        if (error != null) return new CharacterRenameOutcome { Error = error };
        lock (_gate)
        {
            var c = _byId[characterId];
            var oldName = c.CnName;
            if (oldName == newName) return new CharacterRenameOutcome { Ok = true, OldName = oldName, NewName = newName, Unchanged = true };
            var hadOverride = _cnNameOverrides.TryGetValue(characterId, out var prevOverride);
            c.CnName = newName;
            _cnNameOverrides[characterId] = newName;
            try
            {
                SaveCustomLocked();
            }
            catch (Exception ex)
            {
                c.CnName = oldName;
                if (hadOverride) _cnNameOverrides[characterId] = prevOverride!;
                else _cnNameOverrides.Remove(characterId);
                _log?.Invoke("character rename save failed " + characterId + ": " + ex.Message);
                return new CharacterRenameOutcome { Error = "保存中文名失败：" + ex.Message };
            }
            _log?.Invoke("character renamed: " + characterId + " " + oldName + " -> " + newName);
            return new CharacterRenameOutcome { Ok = true, OldName = oldName, NewName = newName };
        }
    }

    /// <summary>人物卡改名失败时回滚中文名（不做重名校验，避免与已有同名角色冲突）。</summary>
    public void RestoreCnName(string characterId, string oldName)
    {
        lock (_gate)
        {
            if (!_byId.TryGetValue(characterId, out var c)) return;
            c.CnName = oldName;
            _cnNameOverrides[characterId] = oldName;
            try { SaveCustomLocked(); }
            catch (Exception ex) { _log?.Invoke("character rename rollback failed " + characterId + ": " + ex.Message); }
        }
    }

    /// <summary>
    /// 人物卡导入后把卡面中文名同步到关系网。校验规则与手动改名一致；
    /// 返回 null 表示成功（changed 表示是否真的写入了新名字）。
    /// </summary>
    public string? SyncCnNameFromCardImport(string characterId, string? rawNewName, out bool changed)
    {
        changed = false;
        var newName = NormalizeCnName(rawNewName);
        lock (_gate)
        {
            if (!_byId.TryGetValue(characterId, out var c)) return "人物不存在";
            var oldName = c.CnName;
            // 先在锁内确认是否需要改动：种子数据本来就有同名人物（如两位「艾拉」），
            // 原样导入时不应因为历史重名而反复报“未同步”。
            if (oldName == newName) return null;
            var error = ValidateCnNameRename(characterId, newName);
            if (error != null) return error;
            var hadOverride = _cnNameOverrides.TryGetValue(characterId, out var prevOverride);
            c.CnName = newName;
            _cnNameOverrides[characterId] = newName;
            try
            {
                SaveCustomLocked();
            }
            catch (Exception ex)
            {
                c.CnName = oldName;
                if (hadOverride) _cnNameOverrides[characterId] = prevOverride!;
                else _cnNameOverrides.Remove(characterId);
                _log?.Invoke("character rename by card import failed " + characterId + ": " + ex.Message);
                return "保存中文名失败：" + ex.Message;
            }
            changed = true;
            _log?.Invoke("character renamed by card import: " + characterId + " " + oldName + " -> " + newName);
            return null;
        }
    }

    private static (int q, int r) IntoAxial(double x, double y, double hexR, double hexH, double shiftX, double shiftY)
    {
        var q = (x - shiftX) / (1.5 * hexR);
        var r = (y - shiftY) / hexH - q / 2;
        var qi = (int)Math.Round(q);
        var ri = (int)Math.Round(r);
        return (qi, ri);
    }

    private static int HexDistance(int q1, int r1, int q2, int r2)
    {
        var dq = q1 - q2;
        var dr = r1 - r2;
        return (Math.Abs(dq) + Math.Abs(dr) + Math.Abs(dq + dr)) / 2;
    }

    private static readonly (int dq, int dr)[] HexNeighbors =
    {
        (1, 0), (0, 1), (-1, 1), (-1, 0), (0, -1), (1, -1),
    };

    private void UpdateWorldBoundsLocked()
    {
        if (_dataset.Characters.Count == 0) return;
        var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
        var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
        var maxX = 0.0;
        var maxY = 0.0;
        foreach (var c in _dataset.Characters)
        {
            maxX = Math.Max(maxX, c.X + R + 170);
            maxY = Math.Max(maxY, c.Y + H / 2 + 170);
        }
        _dataset.Layout.Width = Math.Max(_dataset.Layout.Width, Math.Round(maxX));
        _dataset.Layout.Height = Math.Max(_dataset.Layout.Height, Math.Round(maxY));
    }

    private void RecalcFactionLocked(GraphFaction f)
    {
        var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
        var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
        var members = _dataset.Characters.Where(c => c.FactionId == f.Id).ToList();
        f.CharacterCount = members.Count;
        f.SquadCount = _dataset.Squads.Count(s => s.FactionId == f.Id);
        if (members.Count == 0) return;
        var minX = members.Min(c => c.X - R);
        var maxX = members.Max(c => c.X + R);
        var minY = members.Min(c => c.Y - H / 2);
        var maxY = members.Max(c => c.Y + H / 2);
        f.W = Math.Round(maxX - minX, 1);
        f.H = Math.Round(maxY - minY, 1);
        f.Cx = Math.Round((minX + maxX) / 2, 1);
        f.Cy = Math.Round((minY + maxY) / 2, 1);
    }

    private void RecalcSquadLocked(GraphSquad sq)
    {
        var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
        var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
        var members = _dataset.Characters.Where(c => c.SquadId == sq.Id).ToList();
        sq.CharacterCount = members.Count;
        if (members.Count == 0) return;
        var minX = members.Min(c => c.X - R);
        var maxX = members.Max(c => c.X + R);
        var minY = members.Min(c => c.Y - H / 2);
        var maxY = members.Max(c => c.Y + H / 2);
        sq.W = Math.Round(maxX - minX, 1);
        sq.H = Math.Round(maxY - minY, 1);
        sq.Cx = Math.Round((minX + maxX) / 2, 1);
        sq.Cy = Math.Round((minY + maxY) / 2, 1);
    }

    private GraphFaction EnsureFactionLocked(string rawName)
    {
        var name = string.IsNullOrWhiteSpace(rawName) ? "未分类" : rawName.Trim();
        var existing = _dataset.Factions.FirstOrDefault(f => string.Equals(f.Name, name, StringComparison.Ordinal));
        if (existing != null) return existing;
        var id = NextId("F", _dataset.Factions.Select(f => f.Id));
        var f = new GraphFaction
        {
            Id = id,
            Name = name,
            Color = FactionColors[(_dataset.Factions.Count) % FactionColors.Length],
        };
        _dataset.Factions.Add(f);
        _customFactions.Add(f);
        return f;
    }

    private GraphSquad EnsureSquadLocked(string rawName, GraphFaction faction)
    {
        var name = string.IsNullOrWhiteSpace(rawName) ? "未编组" : rawName.Trim();
        var existing = _dataset.Squads.FirstOrDefault(s => s.FactionId == faction.Id &&
            string.Equals(s.Name, name, StringComparison.Ordinal));
        if (existing != null) return existing;
        var id = NextId("S", _dataset.Squads.Select(s => s.Id));
        var sq = new GraphSquad
        {
            Id = id,
            Name = name,
            ShortName = name.Contains('·') ? name[(name.LastIndexOf('·') + 1)..] : name,
            FactionId = faction.Id,
        };
        _dataset.Squads.Add(sq);
        _customSquads.Add(sq);
        return sq;
    }

    private static string NextId(string prefix, IEnumerable<string> ids)
    {
        var max = 0;
        foreach (var id in ids)
        {
            if (id == null || !id.StartsWith(prefix, StringComparison.Ordinal)) continue;
            if (int.TryParse(id[prefix.Length..], out var n)) max = Math.Max(max, n);
        }
        return prefix + (max + 1).ToString("00");
    }

    private (int q, int r)? FindAdjacentCellLocked(double shiftX, double shiftY, GraphFaction faction,
        GraphSquad? squad)
    {
        var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
        var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
        var occupied = new Dictionary<string, GraphCharacter>(StringComparer.Ordinal);
        foreach (var c in _dataset.Characters)
        {
            if (c.Q == 0 && c.R == 0 && c.X == 0 && c.Y == 0) continue;
            occupied[c.Q + "," + c.R] = c;
        }
        var factionChars = _dataset.Characters.Where(c => c.FactionId == faction.Id).ToList();
        if (factionChars.Count == 0) return null;
        var squadChars = squad == null ? new List<GraphCharacter>() :
            factionChars.Where(c => c.SquadId == squad.Id).ToList();
        var preferred = squadChars.Count > 0 ? squadChars : factionChars;
        var candidates = new HashSet<(int q, int r)>();
        var baseCells = squadChars.Count > 0 ? squadChars : factionChars;
        foreach (var c in baseCells)
        {
            foreach (var (dq, dr) in HexNeighbors) candidates.Add((c.Q + dq, c.R + dr));
        }
        // 如果小队周围没有空位，再扩大到整个势力的边缘。
        if (baseCells.Count != factionChars.Count)
        {
            foreach (var c in factionChars)
                foreach (var (dq, dr) in HexNeighbors) candidates.Add((c.Q + dq, c.R + dr));
        }
        var preferCx = preferred.Average(c => c.X);
        var preferCy = preferred.Average(c => c.Y);
        (int q, int r)? best = null;
        double bestScore = double.MaxValue;
        foreach (var cell in candidates)
        {
            if (occupied.ContainsKey(cell.q + "," + cell.r)) continue;
            var x = 1.5 * R * cell.q + shiftX;
            var y = H * (cell.r + cell.q / 2.0) + shiftY;
            if (x < R || y < H / 2) continue;
            var same = 0;
            var sameSquad = 0;
            var other = 0;
            foreach (var (dq, dr) in HexNeighbors)
            {
                if (!occupied.TryGetValue((cell.q + dq) + "," + (cell.r + dr), out var nb)) continue;
                if (nb.FactionId == faction.Id)
                {
                    same++;
                    if (squad != null && nb.SquadId == squad.Id) sameSquad++;
                }
                else other++;
            }
            if (same == 0) continue;
            // 先保证不与别的势力贴边，再优先贴着本小队、本势力。
            var score = other * 100000 + (squad != null && sameSquad == 0 ? 5000 : 0) - sameSquad * 100 - same * 10 +
                        Math.Sqrt((x - preferCx) * (x - preferCx) + (y - preferCy) * (y - preferCy)) * 0.01;
            if (score < bestScore)
            {
                bestScore = score;
                best = cell;
            }
        }
        return best;
    }

    private (int q, int r) FindRemoteCellLocked(double shiftX, double shiftY)
    {
        var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
        var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
        var existing = _dataset.Characters.Where(c => !(c.Q == 0 && c.R == 0 && c.X == 0 && c.Y == 0)).ToList();
        if (existing.Count == 0) return (0, 2);
        var maxQ = existing.Max(c => c.Q);
        var centerY = existing.Average(c => c.Y);
        var maxY = _dataset.Layout.Height > 0 ? _dataset.Layout.Height : 3000;
        for (var q = maxQ + 3; q < maxQ + 80; q++)
        {
            (int q, int r)? best = null;
            double bestDy = double.MaxValue;
            for (var r = -40; r <= 60; r++)
            {
                var x = 1.5 * R * q + shiftX;
                var y = H * (r + q / 2.0) + shiftY;
                if (y < H / 2 + 160 || y > maxY - 160) continue;
                var ok = true;
                foreach (var c in existing)
                {
                    if (HexDistance(q, r, c.Q, c.R) < 2) { ok = false; break; }
                }
                if (!ok) continue;
                var dy = Math.Abs(y - centerY);
                if (dy < bestDy) { bestDy = dy; best = (q, r); }
            }
            if (best != null) return best.Value;
        }
        return (maxQ + 4, 0);
    }

    public CharacterAddOutcome AddCharacter(NewCharacterInfo info)
    {
        lock (_gate)
        {
            if (string.IsNullOrWhiteSpace(info.Id)) return new CharacterAddOutcome { Error = "缺少角色编号" };
            var id = info.Id.Trim();
            if (_byId.ContainsKey(id)) return new CharacterAddOutcome { Created = false, Error = null };
            if (string.IsNullOrWhiteSpace(info.Name)) return new CharacterAddOutcome { Error = "缺少人物英文名" };
            var name = info.Name.Trim();
            var dup = _dataset.Characters.FirstOrDefault(c => string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase));
            if (dup != null)
                return new CharacterAddOutcome { Error = "人物英文名「" + name + "」已被角色编号 " + dup.Id + " 使用" };

            var R = _dataset.Layout.HexR > 0 ? _dataset.Layout.HexR : 104;
            var H = _dataset.Layout.HexH > 0 ? _dataset.Layout.HexH : Math.Sqrt(3) * R;
            var faction = EnsureFactionLocked(info.FactionName);
            var squad = EnsureSquadLocked(info.SquadName, faction);
            // 小队整队在布局阶段做过刚性平移，新人物沿用同小队（或同势力）已有节点的网格偏移，贴齐原有格子。
            var refChar = _dataset.Characters.FirstOrDefault(c => c.SquadId == squad.Id && !(c.Q == 0 && c.R == 0 && c.X == 0 && c.Y == 0))
                ?? _dataset.Characters.FirstOrDefault(c => c.FactionId == faction.Id && !(c.Q == 0 && c.R == 0 && c.X == 0 && c.Y == 0))
                ?? _dataset.Characters.FirstOrDefault();
            var shiftX = refChar != null ? refChar.X - 1.5 * R * refChar.Q : 170 + R;
            var shiftY = refChar != null ? refChar.Y - H * (refChar.R + refChar.Q / 2.0) : 170 + H / 2;
            var cell = FindAdjacentCellLocked(shiftX, shiftY, faction, squad) ?? FindRemoteCellLocked(shiftX, shiftY);
            var x = Math.Round(1.5 * R * cell.q + shiftX, 1);
            var y = Math.Round(H * (cell.r + cell.q / 2.0) + shiftY, 1);
            var charObj = new GraphCharacter
            {
                Id = id,
                Name = name,
                CnName = string.IsNullOrWhiteSpace(info.CnName) ? name : info.CnName.Trim(),
                Title = (info.Title ?? "").Trim(),
                FactionId = faction.Id,
                SquadId = squad.Id,
                Avatar = null,
                Q = cell.q,
                R = cell.r,
                X = x,
                Y = y,
            };
            _dataset.Characters.Add(charObj);
            _byId[id] = charObj;
            _customCharacters.Add(charObj);
            RecalcSquadLocked(squad);
            RecalcFactionLocked(faction);
            UpdateWorldBoundsLocked();
            RebuildEdgesLocked();
            try
            {
                SaveCustomLocked();
            }
            catch (Exception ex)
            {
                _log?.Invoke("custom character save failed " + id + ": " + ex.Message);
                return new CharacterAddOutcome { Created = true, Error = "人物节点已创建，但保存自定义人物失败：" + ex.Message };
            }
            _log?.Invoke("character added: " + id + " " + name + " -> " + faction.Id + "/" + squad.Id + " cell " +
                         cell.q + "," + cell.r);
            return new CharacterAddOutcome { Created = true };
        }
    }

    private static string SafeFileStem(string id)
    {
        var sb = new StringBuilder();
        foreach (var ch in id)
            sb.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '_');
        return sb.Length == 0 ? "character" : sb.ToString();
    }

    public bool SetAvatar(string characterId, byte[] bytes, string ext, out string? error)
    {
        error = null;
        if (bytes.Length == 0) { error = "图片内容为空"; return false; }
        if (bytes.Length > 8 * 1024 * 1024) { error = "图片不能超过 8 MB"; return false; }
        if (ext != "png" && ext != "jpg" && ext != "webp") { error = "仅支持 PNG / JPG / WebP 图片"; return false; }
        lock (_gate)
        {
            if (!_byId.TryGetValue(characterId, out var character))
            {
                error = "人物不存在";
                return false;
            }
            try
            {
                Directory.CreateDirectory(_avatarDir);
                var fileName = SafeFileStem(characterId) + "." + ext;
                var path = Path.Combine(_avatarDir, fileName);
                var tmp = path + ".tmp";
                File.WriteAllBytes(tmp, bytes);
                File.Move(tmp, path, overwrite: true);
                _avatarFiles[characterId] = fileName;
                character.Avatar = BuildAvatarMarker(characterId, fileName);
                SaveCustomLocked();
                _log?.Invoke("character avatar saved: " + characterId + " " + bytes.Length + " bytes");
                return true;
            }
            catch (Exception ex)
            {
                error = "保存头像失败：" + ex.Message;
                _log?.Invoke("character avatar save failed " + characterId + ": " + ex.Message);
                return false;
            }
        }
    }

    public string? GetAvatarFilePath(string characterId)
    {
        lock (_gate)
        {
            if (!_avatarFiles.TryGetValue(characterId, out var fileName)) return null;
            var path = Path.Combine(_avatarDir, fileName);
            return File.Exists(path) ? path : null;
        }
    }

    private sealed class RelationOverrideEntry
    {
        public string TargetId { get; set; } = "";
        public string Label { get; set; } = "";
    }

    private sealed class RelationOverrideFile
    {
        public int Version { get; set; } = 1;
        public Dictionary<string, List<RelationOverrideEntry>> Relations { get; set; } = new();
    }

    private void LoadDataset(string path)
    {
        if (!File.Exists(path))
        {
            _log?.Invoke("character dataset missing: " + path);
            return;
        }
        try
        {
            var json = File.ReadAllText(path, Encoding.UTF8);
            var loaded = JsonSerializer.Deserialize<CharacterDataset>(json, AtomicFile.JsonRead);
            if (loaded == null) return;
            _dataset.Version = loaded.Version;
            _dataset.Layout = loaded.Layout ?? new GraphLayout();
            _dataset.Factions = loaded.Factions ?? new();
            _dataset.Squads = loaded.Squads ?? new();
            _dataset.Characters = loaded.Characters ?? new();
            _dataset.Edges = loaded.Edges ?? new();
            foreach (var c in _dataset.Characters)
                if (!string.IsNullOrEmpty(c.Id)) _byId[c.Id] = c;
            _log?.Invoke("character dataset loaded: " + _dataset.Characters.Count + " characters, " +
                         _dataset.Factions.Count + " factions, " + _dataset.Squads.Count + " squads");
        }
        catch (Exception ex)
        {
            _log?.Invoke("character dataset load failed: " + ex.Message);
        }
    }

    private void LoadBindings()
    {
        if (!File.Exists(_bindingsPath)) return;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(_bindingsPath, Encoding.UTF8),
                new JsonDocumentOptions { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip });
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (!doc.RootElement.TryGetProperty("bindings", out var map) || map.ValueKind != JsonValueKind.Object) return;
            foreach (var prop in map.EnumerateObject())
            {
                if (prop.Value.ValueKind != JsonValueKind.Object) continue;
                if (!_byId.ContainsKey(prop.Name)) continue;
                if (!prop.Value.TryGetProperty("modelId", out var mid) || mid.ValueKind != JsonValueKind.String) continue;
                var modelId = (mid.GetString() ?? "").Trim();
                if (!LibraryStore.IsValidId(modelId)) continue;
                DateTimeOffset boundAt = default;
                if (prop.Value.TryGetProperty("boundAt", out var ba) && ba.ValueKind == JsonValueKind.String &&
                    DateTimeOffset.TryParse(ba.GetString(), out var parsed))
                    boundAt = parsed;
                _bindings[prop.Name] = new CharacterBinding { ModelId = modelId, BoundAt = boundAt };
            }
        }
        catch (Exception ex)
        {
            _log?.Invoke("character bindings load failed: " + ex.Message);
        }
    }

    private void LoadRelationOverrides()
    {
        if (!File.Exists(_relationsPath)) return;
        try
        {
            var doc = JsonSerializer.Deserialize<RelationOverrideFile>(
                File.ReadAllText(_relationsPath, Encoding.UTF8), AtomicFile.JsonRead);
            if (doc?.Relations == null) return;
            var dirty = false;
            foreach (var kv in doc.Relations)
            {
                if (!_byId.TryGetValue(kv.Key, out var character) || kv.Value == null) continue;
                var list = new List<CharacterRelation>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var entry in kv.Value)
                {
                    if (entry == null || string.IsNullOrWhiteSpace(entry.TargetId)) continue;
                    if (!_byId.TryGetValue(entry.TargetId, out var target) || target.Id == character.Id) continue;
                    if (!seen.Add(target.Id)) continue;
                    list.Add(new CharacterRelation
                    {
                        TargetId = target.Id,
                        Target = target.Name,
                        Label = (entry.Label ?? "").Trim(),
                    });
                }
                character.Relations = list;
                _relationOverrides[character.Id] = list
                    .Select(r => new RelationOverrideEntry { TargetId = r.TargetId ?? "", Label = r.Label })
                    .ToList();
                dirty = true;
            }
            if (dirty) RebuildEdgesLocked();
        }
        catch (Exception ex)
        {
            _log?.Invoke("character relations load failed: " + ex.Message);
        }
    }

    private void SaveRelationOverridesLocked()
    {
        var payload = new
        {
            version = 1,
            relations = _relationOverrides.ToDictionary(
                kv => kv.Key,
                kv => kv.Value.Select(e => new { targetId = e.TargetId, label = e.Label }).ToList()),
        };
        AtomicFile.WriteJson(_relationsPath, payload);
    }

    private void RebuildEdgesLocked()
    {
        var edges = new List<GraphEdge>();
        var map = new Dictionary<string, GraphEdge>(StringComparer.Ordinal);
        foreach (var c in _dataset.Characters)
        {
            foreach (var r in c.Relations)
            {
                if (string.IsNullOrEmpty(r.TargetId) || r.TargetId == c.Id) continue;
                var source = string.CompareOrdinal(c.Id, r.TargetId) <= 0 ? c.Id : r.TargetId;
                var target = source == c.Id ? r.TargetId : c.Id;
                var key = source + "|" + target;
                if (!map.TryGetValue(key, out var edge))
                {
                    edge = new GraphEdge { Source = source, Target = target };
                    map[key] = edge;
                    edges.Add(edge);
                }
                edge.Labels[c.Id] = r.Label;
            }
        }
        _dataset.Edges = edges;
    }

    private static List<string> SplitRelationTokens(string text)
    {
        var tokens = new List<string>();
        var sb = new StringBuilder();
        var depth = 0;
        foreach (var ch in text)
        {
            if (ch == '（' || ch == '(') { depth++; sb.Append(ch); continue; }
            if (ch == '）' || ch == ')') { if (depth > 0) depth--; sb.Append(ch); continue; }
            var sep = depth == 0 && (ch == '、' || ch == '，' || ch == ',' || ch == '；' || ch == ';' || ch == '\n' || ch == '\r');
            if (sep)
            {
                var t = sb.ToString().Trim();
                if (t.Length > 0) tokens.Add(t);
                sb.Clear();
            }
            else sb.Append(ch);
        }
        var tail = sb.ToString().Trim();
        if (tail.Length > 0) tokens.Add(tail);
        return tokens;
    }

    private GraphCharacter? ResolveRelationTargetLocked(string name)
    {
        var matches = new List<GraphCharacter>();
        foreach (var c in _dataset.Characters)
        {
            if (string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(c.CnName, name, StringComparison.Ordinal))
                matches.Add(c);
        }
        return matches.Count == 1 ? matches[0] : null;
    }

    private bool IsAmbiguousTargetLocked(string name)
    {
        var count = 0;
        foreach (var c in _dataset.Characters)
        {
            if (string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(c.CnName, name, StringComparison.Ordinal))
            {
                if (++count > 1) return true;
            }
        }
        return false;
    }

    /// <summary>
    /// 按导入人物卡中的「关系网」文本整组覆盖某个人物的关系。
    /// 条目格式：英文名（关系名），用顿号分隔；无效条目跳过并返回提示，合法条目仍然生效。
    /// </summary>
    public List<string> ReplaceRelationsFromText(string characterId, string? rawText)
    {
        var warnings = new List<string>();
        lock (_gate)
        {
            if (!_byId.TryGetValue(characterId, out var character))
            {
                warnings.Add("人物不存在，关系网未更新");
                return warnings;
            }
            var list = new List<CharacterRelation>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var token in SplitRelationTokens(rawText ?? ""))
            {
                var open = token.LastIndexOfAny(new[] { '（', '(' });
                var close = open >= 0 ? (token[open] == '（' ? '）' : ')') : '\0';
                if (open <= 0 || token[token.Length - 1] != close)
                {
                    warnings.Add("关系网条目格式不正确，已跳过：" + token);
                    continue;
                }
                var name = token.Substring(0, open).Trim();
                var label = token.Substring(open + 1, token.Length - open - 2).Trim();
                if (name.Length == 0 || label.Length == 0)
                {
                    warnings.Add("关系网条目格式不正确，已跳过：" + token);
                    continue;
                }
                var target = ResolveRelationTargetLocked(name);
                if (target == null)
                {
                    warnings.Add((IsAmbiguousTargetLocked(name) ? "关系网人物名不唯一，已跳过：" : "关系网中人物不存在，已跳过：") + name);
                    continue;
                }
                if (target.Id == character.Id)
                {
                    warnings.Add("关系网不能关联自己，已跳过：" + name);
                    continue;
                }
                if (!seen.Add(target.Id))
                {
                    warnings.Add("关系网中人物重复，已跳过：" + name);
                    continue;
                }
                list.Add(new CharacterRelation { TargetId = target.Id, Target = target.Name, Label = label });
            }
            character.Relations = list;
            _relationOverrides[character.Id] = list
                .Select(r => new RelationOverrideEntry { TargetId = r.TargetId ?? "", Label = r.Label })
                .ToList();
            RebuildEdgesLocked();
            try
            {
                SaveRelationOverridesLocked();
            }
            catch (Exception ex)
            {
                warnings.Add("关系网保存失败：" + ex.Message);
                _log?.Invoke("character relations save failed " + character.Id + ": " + ex.Message);
            }
            _log?.Invoke("character relations updated: " + character.Id + " -> " + list.Count + " relations, warnings=" + warnings.Count);
        }
        return warnings;
    }

    private void SaveBindingsLocked()
    {
        var payload = new
        {
            version = 1,
            bindings = _bindings.ToDictionary(kv => kv.Key, kv => new { modelId = kv.Value.ModelId, boundAt = kv.Value.BoundAt }),
        };
        AtomicFile.WriteJson(_bindingsPath, payload);
    }

    public bool HasCharacter(string? id) => !string.IsNullOrEmpty(id) && _byId.ContainsKey(id);

    public GraphCharacter? GetCharacter(string? id) =>
        !string.IsNullOrEmpty(id) && _byId.TryGetValue(id, out var c) ? c : null;

    public Dictionary<string, CharacterBinding> GetBindings()
    {
        lock (_gate) return _bindings.ToDictionary(kv => kv.Key, kv => new CharacterBinding
        {
            ModelId = kv.Value.ModelId,
            BoundAt = kv.Value.BoundAt,
        });
    }

    public CharacterBinding? GetBinding(string characterId)
    {
        lock (_gate)
            return _bindings.TryGetValue(characterId, out var b)
                ? new CharacterBinding { ModelId = b.ModelId, BoundAt = b.BoundAt }
                : null;
    }

    public CharacterBinding Bind(string characterId, string modelId)
    {
        if (!_byId.ContainsKey(characterId)) throw new ArgumentException("人物不存在");
        if (!LibraryStore.IsValidId(modelId)) throw new ArgumentException("模型 id 无效");
        lock (_gate)
        {
            var binding = new CharacterBinding { ModelId = modelId, BoundAt = DateTimeOffset.Now };
            _bindings[characterId] = binding;
            SaveBindingsLocked();
            return binding;
        }
    }

    /// <summary>导入流程完成入库后直接写入绑定，返回是否写成功。</summary>
    public bool BindInternal(string characterId, string modelId)
    {
        if (!_byId.ContainsKey(characterId) || !LibraryStore.IsValidId(modelId)) return false;
        lock (_gate)
        {
            _bindings[characterId] = new CharacterBinding { ModelId = modelId, BoundAt = DateTimeOffset.Now };
            try
            {
                SaveBindingsLocked();
                return true;
            }
            catch (Exception ex)
            {
                _log?.Invoke("character bind failed " + characterId + " -> " + modelId + ": " + ex.Message);
                return false;
            }
        }
    }

    public bool Unbind(string characterId)
    {
        lock (_gate)
        {
            if (!_bindings.Remove(characterId)) return false;
            SaveBindingsLocked();
            return true;
        }
    }
}
