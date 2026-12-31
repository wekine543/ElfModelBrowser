using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ModelBrowser.Services;

/// <summary>Metadata stored in data\poses\&lt;id&gt;\pose.json.</summary>
public sealed class PoseRecord
{
    public int Version { get; set; } = 1;
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public DateTimeOffset ImportedAt { get; set; }
    /// <summary>Only "capture" is produced by the viewer's pause-and-snapshot flow.</summary>
    public string Origin { get; set; } = "capture";
    public string? SourceModelId { get; set; }
    public string? SourceModelName { get; set; }
    public string? SourceMotionId { get; set; }
    public string? SourceMotionName { get; set; }
    public double SourceTime { get; set; }
    /// <summary>Derived from thumbnail.png on disk; refreshed on every read.</summary>
    public bool HasThumbnail { get; set; }
    public long ThumbVersion { get; set; }
}

/// <summary>
/// Independent pose library. A pose is one frozen, retargetable snapshot:
/// canonical body-bone rotations in the same world/mirrored convention as
/// MotionStore payloads, plus the hip position and the source rig's rest hip.
/// data\poses\&lt;id&gt;\pose.json holds metadata and pose.bin the binary snapshot.
/// </summary>
public sealed class PoseStore
{
    private static readonly Regex IdRx = new(@"^\d{8}-\d{6}-[0-9a-f]{4}$", RegexOptions.Compiled);
    private static readonly HashSet<string> AllowedBones =
        new(MotionStore.CanonicalBones, StringComparer.Ordinal);
    private const int MaxNameLen = 120;
    private const int MaxBones = 128;
    private const int MaxSourceTextLen = 200;
    private const string Magic = "MBPOSE01";

    private sealed class BoneSnapshot
    {
        public float[] Rot = new float[4];
        public float[]? Pos;
    }

    private sealed class PoseSnapshot
    {
        public float[] RestHip = new float[3];
        public Dictionary<string, BoneSnapshot> Bones = new(StringComparer.Ordinal);
    }

    private readonly string _root;
    private readonly Action<string>? _log;
    private readonly object _gate = new();

    public string Root => _root;

    public PoseStore(string dataRoot, Action<string>? log = null)
    {
        _root = Path.Combine(Path.GetFullPath(dataRoot), "poses");
        _log = log;
        Directory.CreateDirectory(_root);
    }

    public static bool IsValidId(string? id) => !string.IsNullOrEmpty(id) && IdRx.IsMatch(id);

    private string DirOf(string id) => Path.Combine(_root, id);
    private string RecordPath(string id) => Path.Combine(DirOf(id), "pose.json");
    private string PayloadPath(string id) => Path.Combine(DirOf(id), "pose.bin");
    public string ThumbPath(string id) => Path.Combine(DirOf(id), "thumbnail.png");

    // ------------------------------------------------------------------ API --

    public List<PoseRecord> ListAll()
    {
        var list = new List<PoseRecord>();
        foreach (var dir in Directory.EnumerateDirectories(_root))
        {
            var id = Path.GetFileName(dir);
            if (!IdRx.IsMatch(id)) continue;
            var rec = ReadRecord(id);
            if (rec != null) list.Add(rec);
        }
        list.Sort((a, b) => b.ImportedAt.CompareTo(a.ImportedAt));
        return list;
    }

    public PoseRecord? Get(string id)
    {
        if (!IsValidId(id)) return null;
        return ReadRecord(id);
    }

    public PoseRecord? Rename(string id, string? rawName)
    {
        if (!IsValidId(id)) return null;
        var name = (rawName ?? "").Trim();
        if (name.Length == 0 || name.Length > MaxNameLen)
            throw new ArgumentException("名称长度需在 1~" + MaxNameLen + " 个字符之间");
        if (name.Any(char.IsControl))
            throw new ArgumentException("名称包含控制字符");
        lock (_gate)
        {
            var rec = ReadRecord(id);
            if (rec == null) return null;
            rec.Name = name;
            AtomicFile.WriteJson(RecordPath(id), rec);
            return rec;
        }
    }

    /// <summary>Atomically store a 720x900 thumbnail rendered by the live viewer or headless page.</summary>
    public PoseRecord? SaveThumbnail(string id, byte[] png, int width, int height)
    {
        if (!IsValidId(id)) return null;
        lock (_gate)
        {
            if (!Directory.Exists(DirOf(id))) return null;
            var path = ThumbPath(id);
            var tmp = path + ".new";
            File.WriteAllBytes(tmp, png);
            File.Move(tmp, path, overwrite: true);
            return ReadRecord(id);
        }
    }

    public bool Delete(string id, out string error)
    {
        error = "";
        if (!IsValidId(id)) { error = "姿态 id 无效"; return false; }
        var dir = DirOf(id);
        if (!Directory.Exists(dir)) { error = "姿态不存在"; return false; }
        if (!RecycleBin.TryMoveToRecycleBin(dir, out error)) return false;
        if (Directory.Exists(dir))
        {
            error = "送入回收站后目录仍存在，请检查文件占用或权限";
            return false;
        }
        _log?.Invoke("pose deleted " + id);
        return true;
    }

    /// <summary>Save a snapshot of the currently displayed pose sent from the viewer.</summary>
    public PoseRecord CaptureFromJson(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new ArgumentException("姿态快照格式错误");

            var sourceModelId = OptionalText(root, "sourceModelId", 64);
            if (sourceModelId.Length > 0 && !LibraryStore.IsValidId(sourceModelId))
                sourceModelId = "";
            var sourceModelName = OptionalText(root, "sourceModelName", MaxSourceTextLen);
            var sourceMotionId = OptionalText(root, "sourceMotionId", 64);
            if (sourceMotionId.Length > 0 && !IsValidId(sourceMotionId))
                sourceMotionId = "";
            var sourceMotionName = OptionalText(root, "sourceMotionName", MaxSourceTextLen);
            var sourceTime = 0d;
            if (root.TryGetProperty("sourceTime", out var st))
            {
                if (st.ValueKind != JsonValueKind.Number || !st.TryGetDouble(out sourceTime) ||
                    !double.IsFinite(sourceTime))
                    throw new ArgumentException("姿态来源时间无效");
                sourceTime = Math.Clamp(sourceTime, 0, 86400);
            }

            var name = OptionalText(root, "name", MaxNameLen * 2);
            if (name.Length == 0)
                name = "截取姿态 " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            if (name.Length > MaxNameLen) name = name[..MaxNameLen];
            if (name.Any(char.IsControl))
                throw new ArgumentException("名称包含控制字符");

            if (!root.TryGetProperty("restHip", out var restEl) || restEl.ValueKind != JsonValueKind.Array)
                throw new ArgumentException("姿态缺少 restHip");
            var restHip = ReadFloats(restEl, 3, "restHip");

            if (!root.TryGetProperty("bones", out var bonesEl) || bonesEl.ValueKind != JsonValueKind.Object)
                throw new ArgumentException("姿态缺少骨骼数据");
            var snapshot = new PoseSnapshot { RestHip = restHip };
            foreach (var prop in bonesEl.EnumerateObject())
            {
                if (!AllowedBones.Contains(prop.Name))
                    throw new ArgumentException("姿态包含未知骨骼：" + prop.Name);
                if (snapshot.Bones.ContainsKey(prop.Name))
                    throw new ArgumentException("姿态包含重复骨骼：" + prop.Name);
                if (snapshot.Bones.Count >= MaxBones)
                    throw new ArgumentException("姿态骨骼数量过多");
                if (prop.Value.ValueKind != JsonValueKind.Object)
                    throw new ArgumentException("骨骼数据格式错误：" + prop.Name);
                if (!prop.Value.TryGetProperty("rot", out var rotEl))
                    throw new ArgumentException("骨骼缺少旋转：" + prop.Name);
                var rot = ReadFloats(rotEl, 4, prop.Name + ".rot");
                var len = Math.Sqrt(
                    (double)rot[0] * rot[0] + (double)rot[1] * rot[1] +
                    (double)rot[2] * rot[2] + (double)rot[3] * rot[3]);
                if (!(len > 1e-6) || !double.IsFinite(len))
                    throw new ArgumentException("骨骼旋转无效：" + prop.Name);
                for (var i = 0; i < 4; i++) rot[i] = (float)(rot[i] / len);

                float[]? pos = null;
                if (prop.Value.TryGetProperty("pos", out var posEl))
                    pos = ReadFloats(posEl, 3, prop.Name + ".pos");
                var bone = new BoneSnapshot { Rot = rot, Pos = pos };
                snapshot.Bones[prop.Name] = bone;
            }
            if (!snapshot.Bones.TryGetValue("hip", out var hip) || hip.Pos == null)
                throw new ArgumentException("姿态缺少 hip 或 hip 位置");

            lock (_gate)
            {
                var rec = new PoseRecord
                {
                    Id = NewIdLocked(),
                    Name = name,
                    ImportedAt = DateTimeOffset.Now,
                    Origin = "capture",
                    SourceModelId = sourceModelId.Length > 0 ? sourceModelId : null,
                    SourceModelName = sourceModelName.Length > 0 ? sourceModelName : null,
                    SourceMotionId = sourceMotionId.Length > 0 ? sourceMotionId : null,
                    SourceMotionName = sourceMotionName.Length > 0 ? sourceMotionName : null,
                    SourceTime = Math.Round(sourceTime, 3),
                };
                SavePose(rec, snapshot);
                _log?.Invoke("pose captured " + rec.Id + " \"" + rec.Name + "\" bones=" + snapshot.Bones.Count +
                             " from=" + (rec.SourceModelName ?? "") + " t=" + rec.SourceTime.ToString("F3"));
                return rec;
            }
        }
        catch (JsonException)
        {
            throw new ArgumentException("请求 JSON 格式错误");
        }
    }

    /// <summary>Pose payload consumed by the viewer: {id, name, restHip, bones:{name:{rot,pos?}}}.</summary>
    public object GetPayload(string id)
    {
        var rec = Get(id) ?? throw new KeyNotFoundException("姿态不存在");
        var snapshot = ReadPayload(PayloadPath(id));
        var bones = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var kv in snapshot.Bones)
        {
            var entry = new Dictionary<string, object>(StringComparer.Ordinal) { ["rot"] = kv.Value.Rot };
            if (kv.Value.Pos != null) entry["pos"] = kv.Value.Pos;
            bones[kv.Key] = entry;
        }
        return new
        {
            id = rec.Id,
            name = rec.Name,
            restHip = snapshot.RestHip,
            bones,
        };
    }

    // -------------------------------------------------------------- helpers --

    private static string OptionalText(JsonElement root, string field, int maxLen)
    {
        if (!root.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.String)
            return "";
        var s = (el.GetString() ?? "").Trim();
        if (s.Length > maxLen) s = s[..maxLen];
        return new string(s.Where(c => !char.IsControl(c)).ToArray());
    }

    private static float[] ReadFloats(JsonElement el, int count, string field)
    {
        if (el.ValueKind != JsonValueKind.Array || el.GetArrayLength() != count)
            throw new ArgumentException("姿态数值长度无效：" + field);
        var arr = new float[count];
        var i = 0;
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetSingle(out var f) || !float.IsFinite(f))
                throw new ArgumentException("姿态包含无效数值：" + field);
            arr[i++] = f;
        }
        return arr;
    }

    private PoseRecord? ReadRecord(string id)
    {
        var path = RecordPath(id);
        if (!File.Exists(path)) return null;
        try
        {
            var rec = JsonSerializer.Deserialize<PoseRecord>(File.ReadAllText(path, Encoding.UTF8), AtomicFile.JsonRead);
            if (rec == null) return null;
            rec.Id = id;
            rec.HasThumbnail = false;
            rec.ThumbVersion = 0;
            var thumb = ThumbPath(id);
            if (File.Exists(thumb))
            {
                var ti = new FileInfo(thumb);
                rec.HasThumbnail = ti.Length > 0;
                rec.ThumbVersion = new DateTimeOffset(ti.LastWriteTimeUtc).ToUnixTimeMilliseconds();
            }
            return rec;
        }
        catch (Exception ex)
        {
            _log?.Invoke("read pose.json failed " + id + ": " + ex.Message);
            return null;
        }
    }

    private string NewIdLocked()
    {
        for (var i = 0; i < 30; i++)
        {
            var id = DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" +
                     Convert.ToHexString(RandomNumberGenerator.GetBytes(2)).ToLowerInvariant();
            if (!Directory.Exists(DirOf(id))) return id;
            Thread.Sleep(15);
        }
        return DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N")[..4];
    }

    private void SavePose(PoseRecord rec, PoseSnapshot snapshot)
    {
        var dir = DirOf(rec.Id);
        Directory.CreateDirectory(dir);
        WritePayload(Path.Combine(dir, "pose.bin"), snapshot);
        AtomicFile.WriteJson(Path.Combine(dir, "pose.json"), rec);
    }

    // pose.bin: "MBPOSE01" | i32 boneCount | f32 restHip[3] |
    //           boneCount × { i32 nameLen | utf8 name | f32 rot[4] | u8 hasPos | f32 pos[3]? }
    private static void WritePayload(string path, PoseSnapshot snapshot)
    {
        var tmp = path + ".tmp";
        using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 32 * 1024))
        using (var bw = new BinaryWriter(fs, Encoding.UTF8, leaveOpen: false))
        {
            bw.Write(Encoding.ASCII.GetBytes(Magic));
            bw.Write(snapshot.Bones.Count);
            for (var i = 0; i < 3; i++) bw.Write(snapshot.RestHip[i]);
            foreach (var kv in snapshot.Bones)
            {
                var nb = Encoding.UTF8.GetBytes(kv.Key);
                bw.Write(nb.Length);
                bw.Write(nb);
                for (var i = 0; i < 4; i++) bw.Write(kv.Value.Rot[i]);
                bw.Write((byte)(kv.Value.Pos != null ? 1 : 0));
                if (kv.Value.Pos != null)
                    for (var i = 0; i < 3; i++) bw.Write(kv.Value.Pos[i]);
            }
            bw.Flush();
        }
        File.Move(tmp, path, overwrite: true);
    }

    private PoseSnapshot ReadPayload(string path)
    {
        if (!File.Exists(path)) throw new FileNotFoundException("姿态数据文件不存在");
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 32 * 1024);
        using var br = new BinaryReader(fs, Encoding.UTF8, leaveOpen: false);
        var magic = Encoding.ASCII.GetString(br.ReadBytes(Magic.Length));
        if (magic != Magic) throw new InvalidDataException("姿态数据文件格式无效");
        var count = br.ReadInt32();
        if (count < 1 || count > MaxBones) throw new InvalidDataException("姿态骨骼数量无效");
        var snapshot = new PoseSnapshot();
        for (var i = 0; i < 3; i++) snapshot.RestHip[i] = br.ReadSingle();
        for (var b = 0; b < count; b++)
        {
            var nl = br.ReadInt32();
            if (nl < 1 || nl > 64) throw new InvalidDataException("姿态骨骼名称无效");
            var name = Encoding.UTF8.GetString(br.ReadBytes(nl));
            if (!AllowedBones.Contains(name)) throw new InvalidDataException("姿态包含未知骨骼：" + name);
            if (snapshot.Bones.ContainsKey(name)) throw new InvalidDataException("姿态包含重复骨骼：" + name);
            var rot = new float[4];
            for (var i = 0; i < 4; i++) rot[i] = br.ReadSingle();
            var hasPos = br.ReadByte();
            if (hasPos > 1) throw new InvalidDataException("姿态位置标记无效");
            float[]? pos = null;
            if (hasPos == 1)
            {
                pos = new float[3];
                for (var i = 0; i < 3; i++) pos[i] = br.ReadSingle();
            }
            snapshot.Bones[name] = new BoneSnapshot { Rot = rot, Pos = pos };
        }
        if (fs.Position != fs.Length) throw new InvalidDataException("姿态数据有尾随内容");
        if (!snapshot.Bones.TryGetValue("hip", out var hip) || hip.Pos == null)
            throw new InvalidDataException("姿态数据缺少 hip 或 hip 位置");
        return snapshot;
    }
}
