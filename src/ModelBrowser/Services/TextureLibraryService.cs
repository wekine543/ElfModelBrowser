using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ModelBrowser.Services;

public sealed class TextureProgress
{
    public int Done { get; set; }
    public int Total { get; set; }
    public string Label { get; set; } = "";
}

public sealed class TextureStats
{
    public int ModelCount { get; set; }
    public int GlbCount { get; set; }
    public long ModelBytes { get; set; }
    public int EmbeddedImages { get; set; }
    public long EmbeddedImageBytes { get; set; }
    public int ExternalImages { get; set; }
    public int StoreFiles { get; set; }
    public long StoreBytes { get; set; }
    public int ReferencedStoreFiles { get; set; }
    public long ReferencedStoreBytes { get; set; }
    public int UnreferencedStoreFiles { get; set; }
    public long UnreferencedStoreBytes { get; set; }
    public long PotentialSavingsBytes { get; set; }
    public int BackupFiles { get; set; }
    public long BackupBytes { get; set; }
    public bool Busy { get; set; }
    public TextureProgress? Progress { get; set; }
    public string? LastMessage { get; set; }
    public string? LastError { get; set; }
}

public sealed class TextureMigrationResult
{
    public bool Ok { get; set; } = true;
    public string? Error { get; set; }
    public string? Message { get; set; }
    public int ModelsScanned { get; set; }
    public int ModelsChanged { get; set; }
    public int FilesChanged { get; set; }
    public int EmbeddedImages { get; set; }
    public long EmbeddedBytes { get; set; }
    public long StoreAddedBytes { get; set; }
    public long ModelBytesBefore { get; set; }
    public long ModelBytesAfter { get; set; }
    public long SavedBytes { get; set; }
    public long BackupBytes { get; set; }
    public string? BackupDir { get; set; }
    public List<string> Errors { get; set; } = new();
}

public sealed class TextureCleanupResult
{
    public bool Ok { get; set; } = true;
    public string? Error { get; set; }
    public string? Message { get; set; }
    public int Files { get; set; }
    public long Bytes { get; set; }
}

public sealed class TextureBackupCleanupResult
{
    public bool Ok { get; set; } = true;
    public string? Error { get; set; }
    public string? Message { get; set; }
    public int Files { get; set; }
    public long Bytes { get; set; }
}

public sealed class GlbExternalizeResult
{
    public bool Changed { get; set; }
    public int EmbeddedImages { get; set; }
    public long EmbeddedBytes { get; set; }
    public int StoreAddedFiles { get; set; }
    public long StoreAddedBytes { get; set; }
}

public sealed class GlbMaterialDefaultsResult
{
    public bool Changed { get; set; }
    public int SkinMaterials { get; set; }
    public int MaterialsChanged { get; set; }
}

/// <summary>
/// Content-addressed shared texture library. Model GLBs reference final PNG /
/// JPEG / WebP bytes through standard glTF images[].uri entries; identical
/// images are written once under data\textures and reused by every model.
/// The model folder remains the unit for geometry, metadata, thumbnails and
/// light/material state, while texture files are immutable and only removed by
/// the explicit orphan cleanup action.
/// </summary>
public sealed class TextureLibraryService
{
    private static readonly Regex StoreNameRx = new(@"^[0-9a-f]{64}\.(png|jpg|jpeg|webp)$", RegexOptions.Compiled);
    private static readonly JsonSerializerOptions JsonOut = new()
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };
    private readonly string _dataRoot;
    private readonly LibraryStore _library;
    private readonly Action<string>? _log;
    private readonly object _stateGate = new();
    private readonly object _storeGate = new();
    private bool _busy;
    private TextureProgress? _progress;
    private string? _lastMessage;
    private string? _lastError;

    public string StoreRoot { get; }
    public string BackupRoot { get; }

    public TextureLibraryService(string dataRoot, LibraryStore library, Action<string>? log = null)
    {
        _dataRoot = Path.GetFullPath(dataRoot);
        _library = library;
        _log = log;
        StoreRoot = Path.Combine(_dataRoot, "textures");
        BackupRoot = Path.Combine(_dataRoot, "backups");
        Directory.CreateDirectory(StoreRoot);
    }

    public bool IsBusy { get { lock (_stateGate) return _busy; } }

    public TextureProgress? GetProgress()
    {
        lock (_stateGate)
            return _progress == null ? null : new TextureProgress { Done = _progress.Done, Total = _progress.Total, Label = _progress.Label };
    }

    public string? LastMessage { get { lock (_stateGate) return _lastMessage; } }
    public string? LastError { get { lock (_stateGate) return _lastError; } }

    public bool TryGetSharedTexturePath(string name, out string fullPath, out string mime)
    {
        fullPath = "";
        mime = "";
        if (!StoreNameRx.IsMatch(name)) return false;
        fullPath = Path.Combine(StoreRoot, name);
        mime = MimeForStoreName(name);
        return true;
    }

    public static bool IsSharedTextureUri(string? uri)
    {
        if (string.IsNullOrEmpty(uri)) return false;
        if (!uri.StartsWith("textures/", StringComparison.Ordinal)) return false;
        var name = uri["textures/".Length..];
        return StoreNameRx.IsMatch(name);
    }

    // ------------------------------------------------------------- stats ---

    public TextureStats GetStats()
    {
        lock (_stateGate)
        {
            if (_busy)
            {
                return new TextureStats
                {
                    Busy = true,
                    Progress = _progress == null ? null : new TextureProgress { Done = _progress.Done, Total = _progress.Total, Label = _progress.Label },
                    LastMessage = _lastMessage,
                    LastError = _lastError,
                };
            }
        }

        var stats = new TextureStats();
        var summaries = _library.ListAll();
        stats.ModelCount = summaries.Count;
        var referencedStoreNames = new HashSet<string>(StringComparer.Ordinal);
        var newStoreKeys = new HashSet<string>(StringComparer.Ordinal);
        var stores = EnumerateStoreFiles();
        long newStoreBytes = 0;
        long savingsBaseBytes = 0;

        foreach (var model in summaries)
        {
            foreach (var path in ModelGlbFiles(model))
            {
                if (!File.Exists(path)) continue;
                stats.GlbCount++;
                stats.ModelBytes += new FileInfo(path).Length;
                GlbHeader header;
                try { header = ReadGlbHeader(path); }
                catch (Exception ex)
                {
                    _log?.Invoke("texture stats skip " + path + ": " + ex.Message);
                    continue;
                }
                var images = header.Root["images"] as JsonArray;
                var views = header.Root["bufferViews"] as JsonArray;
                if (images == null || images.Count == 0) continue;
                try
                {
                    using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
                        1024 * 1024, FileOptions.SequentialScan);
                    foreach (var node in images)
                    {
                        if (node is not JsonObject img) continue;
                        if (img["bufferView"] is JsonValue bvValue && bvValue.TryGetValue<int>(out var vi))
                        {
                            stats.EmbeddedImages++;
                            if (views == null || vi < 0 || vi >= views.Count || views[vi] is not JsonObject bv)
                            {
                                continue;
                            }
                            var len = ReadLong(bv, "byteLength");
                            stats.EmbeddedImageBytes += len;
                            if (len <= 0) continue;
                            var mime = ReadString(img, "mimeType");
                            var ext = ExtFromMime(mime, null);
                            if (ext == null)
                            {
                                // Still count bytes, but such exotic embedded images are not migrated.
                                continue;
                            }
                            savingsBaseBytes += len;
                            var bytes = ReadRange(fs, header.BinOffset, header.BinLength, ReadLong(bv, "byteOffset"), len);
                            var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                            var key = hash + "." + ext;
                            if (!stores.ContainsKey(key) && newStoreKeys.Add(key)) newStoreBytes += len;
                        }
                        else if (img["uri"] is JsonValue uriValue && uriValue.TryGetValue<string>(out var uri) &&
                                 IsSharedTextureUri(uri))
                        {
                            stats.ExternalImages++;
                            referencedStoreNames.Add(uri["textures/".Length..]);
                        }
                    }
                }
                catch (Exception ex)
                {
                    _log?.Invoke("texture stats image scan failed " + path + ": " + ex.Message);
                }
            }
        }

        stats.PotentialSavingsBytes = Math.Max(0, savingsBaseBytes - newStoreBytes);
        foreach (var kv in stores)
        {
            stats.StoreFiles++;
            stats.StoreBytes += kv.Value;
            if (referencedStoreNames.Contains(kv.Key))
            {
                stats.ReferencedStoreFiles++;
                stats.ReferencedStoreBytes += kv.Value;
            }
            else
            {
                stats.UnreferencedStoreFiles++;
                stats.UnreferencedStoreBytes += kv.Value;
            }
        }
        var backups = EnumerateBackupFiles();
        stats.BackupFiles = backups.Count;
        stats.BackupBytes = backups.Sum(x => x.Value);
        lock (_stateGate)
        {
            stats.LastMessage = _lastMessage;
            stats.LastError = _lastError;
            stats.Busy = _busy;
        }
        return stats;
    }

    private IEnumerable<string> ModelGlbFiles(ModelSummary m)
    {
        yield return _library.GetGlbPath(m.Id);
        yield return _library.GetLodGlbPath(m.Id);
    }

    private Dictionary<string, long> EnumerateStoreFiles()
    {
        var result = new Dictionary<string, long>(StringComparer.Ordinal);
        if (!Directory.Exists(StoreRoot)) return result;
        foreach (var path in Directory.EnumerateFiles(StoreRoot, "*", SearchOption.TopDirectoryOnly))
        {
            var name = Path.GetFileName(path);
            if (!StoreNameRx.IsMatch(name)) continue;
            try { result[name] = new FileInfo(path).Length; } catch { /* ignore */ }
        }
        return result;
    }

    private Dictionary<string, long> EnumerateBackupFiles()
    {
        var result = new Dictionary<string, long>(StringComparer.Ordinal);
        if (!Directory.Exists(BackupRoot)) return result;
        foreach (var dir in Directory.EnumerateDirectories(BackupRoot, "texture-migration-*", SearchOption.TopDirectoryOnly))
        {
            foreach (var path in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
            {
                try { result[path] = new FileInfo(path).Length; } catch { /* ignore */ }
            }
        }
        return result;
    }

    // ---------------------------------------------------- import / rewrite --

    /// <summary>
    /// Writes an embedded-texture GLB to outputPath with every supported image
    /// moved to the shared store and replaced by a glTF external URI. Returns
    /// Changed=false without writing outputPath when there is nothing to move.
    /// The source file is never modified by this method.
    /// </summary>
    public GlbExternalizeResult ExternalizeGlb(string sourcePath, string outputPath, CancellationToken ct = default)
    {
        var result = new GlbExternalizeResult();
        var header = ReadGlbHeader(sourcePath);
        if (header.Root["images"] is not JsonArray images || images.Count == 0) return result;
        if (header.Root["bufferViews"] is not JsonArray views || views.Count == 0) return result;
        if (header.BinLength <= 0) return result;

        var imageViews = new List<int>();
        foreach (var node in images)
        {
            if (node is JsonObject img && img["bufferView"] is JsonValue bvValue && bvValue.TryGetValue<int>(out var vi))
                imageViews.Add(vi);
        }
        if (imageViews.Count == 0) return result;

        var nonImageRefs = new HashSet<int>();
        CollectBufferViewRefs(header.Root, nonImageRefs, true);
        var storedByView = new Dictionary<int, (string Uri, string Mime)>();
        var removeImageViews = new HashSet<int>();
        var keepImageViews = new HashSet<int>();
        var addedKeys = new HashSet<string>(StringComparer.Ordinal);

        using (var source = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
                   1024 * 1024, FileOptions.SequentialScan))
        {
            foreach (var node in images)
            {
                if (node is not JsonObject img) continue;
                if (img["bufferView"] is not JsonValue bvValue || !bvValue.TryGetValue<int>(out var vi)) continue;
                if (vi < 0 || vi >= views.Count || views[vi] is not JsonObject bv)
                    throw new InvalidDataException("GLB 的图片 bufferView 无效");
                if (!storedByView.TryGetValue(vi, out var stored))
                {
                    var mimeIn = ReadString(img, "mimeType");
                    var len = ReadLong(bv, "byteLength");
                    if (len <= 0 || len > int.MaxValue) throw new InvalidDataException("GLB 图片大小无效");
                    var bytes = ReadRange(source, header.BinOffset, header.BinLength, ReadLong(bv, "byteOffset"), len);
                    var ext = ExtFromMime(mimeIn, bytes);
                    if (ext == null)
                    {
                        // Preserve unknown compressed-image extensions rather than breaking them.
                        keepImageViews.Add(vi);
                        continue;
                    }
                    var mime = mimeIn is "image/jpeg" or "image/png" or "image/webp" ? mimeIn : MimeForExt(ext);
                    var fileName = StoreBytes(bytes, ext, addedKeys, out var added);
                    if (added)
                    {
                        result.StoreAddedFiles++;
                        result.StoreAddedBytes += len;
                    }
                    stored = ("textures/" + fileName, mime);
                    storedByView[vi] = stored;
                }
                img["uri"] = stored.Uri;
                img["mimeType"] = stored.Mime;
                img.Remove("bufferView");
                removeImageViews.Add(vi);
                result.EmbeddedImages++;
                result.EmbeddedBytes += ReadLong(views[vi]!.AsObject(), "byteLength");
            }

            if (removeImageViews.Count == 0) return result;

            var removeSet = new HashSet<int>(removeImageViews);
            foreach (var vi in keepImageViews) removeSet.Remove(vi);
            foreach (var vi in nonImageRefs) removeSet.Remove(vi);
            var map = new int[views.Count];
            Array.Fill(map, -1);
            var oldViews = views.Select(v => v!.AsObject()).ToList();
            var newViews = new JsonArray();
            var binTemp = outputPath + "." + Guid.NewGuid().ToString("N")[..8] + ".bin.tmp";
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);
            try
            {
                using (var binOut = new FileStream(binTemp, FileMode.Create, FileAccess.ReadWrite, FileShare.None,
                           1024 * 1024, FileOptions.SequentialScan))
                {
                    for (var oldIndex = 0; oldIndex < oldViews.Count; oldIndex++)
                    {
                        ct.ThrowIfCancellationRequested();
                        if (removeSet.Contains(oldIndex)) continue;
                        var oldView = oldViews[oldIndex];
                        var len = ReadLong(oldView, "byteLength");
                        var off = ReadLong(oldView, "byteOffset");
                        if (len < 0 || off < 0 || off + len > header.BinLength)
                            throw new InvalidDataException("GLB bufferView 超出 BIN 范围");
                        var pad = (4 - (binOut.Length & 3)) & 3;
                        for (var i = 0; i < pad; i++) binOut.WriteByte(0);
                        var newOffset = binOut.Length;
                        CopyRange(source, header.BinOffset + off, binOut, len, ct);
                        var newView = oldView.DeepClone().AsObject();
                        newView["byteOffset"] = newOffset;
                        newView["byteLength"] = len;
                        newViews.Add(newView);
                        map[oldIndex] = newViews.Count - 1;
                    }
                }
                RemapBufferViewRefs(header.Root, map);
                header.Root["bufferViews"] = newViews;
                if (header.Root["buffers"] is JsonArray buffers && buffers.Count > 0 && buffers[0] is JsonObject buffer)
                    buffer["byteLength"] = new FileInfo(binTemp).Length;
                WriteGlbFromBin(header.Root, binTemp, outputPath);
            }
            finally
            {
                try { if (File.Exists(binTemp)) File.Delete(binTemp); } catch { /* ignore */ }
            }
        }
        result.Changed = true;
        return result;
    }

    /// <summary>
    /// 新导入模型的皮肤类材质默认粗糙度为 0.50：把基线写入 glTF 材质的
    /// extras.mbDefaults（查看页「恢复默认」回到这组值）。转换器已经写入
    /// 的默认值不会重复改写；直接导入的 GLB 在这里补齐。没有皮肤材质时
    /// 不重写文件。
    /// </summary>
    public GlbMaterialDefaultsResult ApplySkinRoughnessDefault(string path)
    {
        var result = new GlbMaterialDefaultsResult();
        var header = ReadGlbHeader(path);
        if (header.Root["materials"] is not JsonArray materials) return result;
        foreach (var node in materials)
        {
            if (node is not JsonObject mat) continue;
            var extras = mat["extras"] as JsonObject;
            string? group = null;
            if (extras?["group"] is JsonValue groupValue && groupValue.TryGetValue<string>(out var g))
                group = g;
            var effective = MaterialGroups.IsKnown(group) ? group! : MaterialGroups.NameOf(ReadString(mat, "name"));
            if (effective != MaterialGroups.Skin) continue;
            result.SkinMaterials++;
            if (extras == null)
            {
                extras = new JsonObject();
                mat["extras"] = extras;
            }
            if (extras["mbDefaults"] is not JsonObject defaults)
            {
                defaults = new JsonObject();
                extras["mbDefaults"] = defaults;
            }
            if (defaults["roughness"] is JsonValue roughnessValue &&
                roughnessValue.TryGetValue<double>(out var roughness) &&
                Math.Abs(roughness - MaterialGroups.SkinRoughnessDefault) < 1e-9)
                continue;
            defaults["roughness"] = MaterialGroups.SkinRoughnessDefault;
            result.MaterialsChanged++;
        }
        if (result.MaterialsChanged == 0) return result;

        var temp = path + ".matdef.tmp";
        var binTemp = path + ".matdef.bin.tmp";
        try
        {
            if (header.BinLength > 0)
            {
                using (var source = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
                           1024 * 1024, FileOptions.SequentialScan))
                using (var binOut = new FileStream(binTemp, FileMode.Create, FileAccess.Write, FileShare.None,
                           1024 * 1024, FileOptions.SequentialScan))
                    CopyRange(source, header.BinOffset, binOut, header.BinLength, CancellationToken.None);
            }
            else
            {
                File.WriteAllBytes(binTemp, Array.Empty<byte>());
            }
            WriteGlbFromBin(header.Root, header.BinLength > 0 ? binTemp : null, temp);
            File.Move(temp, path, overwrite: true);
            result.Changed = true;
        }
        finally
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { /* ignore */ }
            try { if (File.Exists(binTemp)) File.Delete(binTemp); } catch { /* ignore */ }
        }
        return result;
    }

    /// <summary>Atomically replace an externalized temp GLB, optionally keeping the old file as backup.</summary>
    public void CommitExternalized(string targetPath, string tempPath, string? backupPath = null)
    {
        if (!string.IsNullOrEmpty(backupPath))
        {
            var dir = Path.GetDirectoryName(backupPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.Replace(tempPath, targetPath, backupPath, ignoreMetadataErrors: true);
        }
        else
        {
            File.Move(tempPath, targetPath, overwrite: true);
        }
    }

    /// <summary>Builds a self-contained GLB with all shared-store images embedded again.</summary>
    public void MaterializeGlb(string sourcePath, string outputPath, CancellationToken ct = default)
    {
        var header = ReadGlbHeader(sourcePath);
        var images = header.Root["images"] as JsonArray;
        var hasShared = false;
        if (images != null)
        {
            foreach (var node in images)
                if (node is JsonObject img && img["uri"] is JsonValue uv && uv.TryGetValue<string>(out var uri) && IsSharedTextureUri(uri))
                {
                    hasShared = true;
                    break;
                }
        }
        if (!hasShared)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);
            File.Copy(sourcePath, outputPath, overwrite: true);
            return;
        }

        var views = header.Root["bufferViews"] as JsonArray ?? new JsonArray();
        if (header.Root["bufferViews"] == null) header.Root["bufferViews"] = views;
        var newViews = views.Select(v => v!.DeepClone()).ToArray();
        views.Clear();
        foreach (var v in newViews) views.Add(v);

        var binTemp = outputPath + "." + Guid.NewGuid().ToString("N")[..8] + ".bin.tmp";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);
        try
        {
            using (var source = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
                       1024 * 1024, FileOptions.SequentialScan))
            using (var binOut = new FileStream(binTemp, FileMode.Create, FileAccess.ReadWrite, FileShare.None,
                       1024 * 1024, FileOptions.SequentialScan))
            {
                if (header.BinLength > 0) CopyRange(source, header.BinOffset, binOut, header.BinLength, ct);
                var byName = new Dictionary<string, (int View, string Mime)>(StringComparer.Ordinal);
                foreach (var node in images!)
                {
                    if (node is not JsonObject img || img["uri"] is not JsonValue uv || !uv.TryGetValue<string>(out var uri) ||
                        !IsSharedTextureUri(uri)) continue;
                    var name = uri["textures/".Length..];
                    if (!TryGetSharedTexturePath(name, out var storePath, out var mime) || !File.Exists(storePath))
                        throw new FileNotFoundException("共享贴图缺失：" + name);
                    if (!byName.TryGetValue(name, out var entry))
                    {
                        var bytes = File.ReadAllBytes(storePath);
                        var pad = (4 - (binOut.Length & 3)) & 3;
                        for (var i = 0; i < pad; i++) binOut.WriteByte(0);
                        var off = binOut.Length;
                        binOut.Write(bytes, 0, bytes.Length);
                        var bv = new JsonObject
                        {
                            ["buffer"] = 0,
                            ["byteOffset"] = off,
                            ["byteLength"] = bytes.Length,
                        };
                        views.Add(bv);
                        entry = (views.Count - 1, mime);
                        byName[name] = entry;
                    }
                    img["bufferView"] = entry.View;
                    img["mimeType"] = entry.Mime;
                    img.Remove("uri");
                }
            }
            if (header.Root["buffers"] is JsonArray buffers && buffers.Count > 0 && buffers[0] is JsonObject buffer)
                buffer["byteLength"] = new FileInfo(binTemp).Length;
            else
                header.Root["buffers"] = new JsonArray(new JsonObject { ["byteLength"] = new FileInfo(binTemp).Length });
            WriteGlbFromBin(header.Root, binTemp, outputPath);
        }
        finally
        {
            try { if (File.Exists(binTemp)) File.Delete(binTemp); } catch { /* ignore */ }
        }
    }

    // ---------------------------------------------------------- migration --

    public bool TryStartMigration(out string error)
    {
        lock (_stateGate)
        {
            if (_busy)
            {
                error = "贴图整理正在进行中，请稍候";
                return false;
            }
            _busy = true;
            _lastError = null;
            _lastMessage = null;
            _progress = new TextureProgress { Done = 0, Total = 0, Label = "准备优化已有模型贴图" };
        }
        error = "";
        _ = Task.Run(MigrateAllCore);
        return true;
    }

    private void MigrateAllCore()
    {
        var result = new TextureMigrationResult();
        var backupRoot = Path.Combine(BackupRoot, "texture-migration-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N")[..4]);
        try
        {
            var summaries = _library.ListAll();
            result.ModelsScanned = summaries.Count;
            var storeBefore = EnumerateStoreFiles().Values.Sum();
            long modelBefore = 0;
            var files = new List<(ModelSummary Model, string Path)>();
            foreach (var m in summaries)
            {
                var full = _library.GetGlbPath(m.Id);
                var lod = _library.GetLodGlbPath(m.Id);
                if (File.Exists(full))
                {
                    files.Add((m, full));
                    modelBefore += new FileInfo(full).Length;
                }
                if (File.Exists(lod))
                {
                    files.Add((m, lod));
                    modelBefore += new FileInfo(lod).Length;
                }
            }
            result.ModelBytesBefore = modelBefore;
            SetProgress(0, files.Count, "准备优化已有模型贴图");

            var errors = result.Errors;
            var processed = 0;
            foreach (var m in summaries)
            {
                var modelFiles = files.Where(f => f.Model.Id == m.Id).ToList();
                if (modelFiles.Count == 0) continue;
                var pending = new List<(string Target, string Temp, GlbExternalizeResult Info)>();
                foreach (var file in modelFiles)
                {
                    processed++;
                    SetProgress(Math.Min(processed, Math.Max(files.Count, 1)), files.Count,
                        "整理 " + (m.Name ?? m.Id) + " · " + Path.GetFileName(file.Path));
                    try
                    {
                        var temp = file.Path + ".texopt.tmp";
                        try { if (File.Exists(temp)) File.Delete(temp); } catch { /* ignore */ }
                        var info = ExternalizeGlb(file.Path, temp);
                        if (info.Changed)
                        {
                            pending.Add((file.Path, temp, info));
                            result.EmbeddedImages += info.EmbeddedImages;
                            result.EmbeddedBytes += info.EmbeddedBytes;
                            result.StoreAddedBytes += info.StoreAddedBytes;
                        }
                        else
                        {
                            try { if (File.Exists(temp)) File.Delete(temp); } catch { /* ignore */ }
                        }
                    }
                    catch (Exception ex)
                    {
                        errors.Add(Path.GetFileName(file.Path) + "：" + ex.Message);
                        _log?.Invoke("texture migrate scan failed " + file.Path + ": " + ex.Message);
                    }
                }
                if (pending.Count == 0) continue;

                var fullChanged = false;
                foreach (var item in pending)
                {
                    try
                    {
                        var backup = Path.Combine(backupRoot, m.Id, Path.GetFileName(item.Target));
                        CommitExternalized(item.Target, item.Temp, backup);
                        result.FilesChanged++;
                        if (Path.GetFileName(item.Target) == "model.glb") fullChanged = true;
                    }
                    catch (Exception ex)
                    {
                        errors.Add(Path.GetFileName(item.Target) + "：" + ex.Message);
                        _log?.Invoke("texture migrate commit failed " + item.Target + ": " + ex.Message);
                        try { if (File.Exists(item.Temp)) File.Delete(item.Temp); } catch { /* ignore */ }
                    }
                }
                if (fullChanged)
                {
                    try
                    {
                        var full = _library.GetGlbPath(m.Id);
                        var rec = _library.ReadRecord(m.Id);
                        if (rec != null && File.Exists(full))
                        {
                            rec.Glb ??= new GlbInfo();
                            rec.Glb.Bytes = new FileInfo(full).Length;
                            rec.Glb.Sha256 = ComputeFileSha256(full);
                            _library.WriteRecord(rec);
                        }
                        result.ModelsChanged++;
                    }
                    catch (Exception ex)
                    {
                        errors.Add("更新模型记录失败：" + ex.Message);
                        _log?.Invoke("texture migrate record update failed " + m.Id + ": " + ex.Message);
                    }
                }
            }

            foreach (var item in files.Where(f => f.Path.EndsWith("model_lod.glb", StringComparison.OrdinalIgnoreCase)))
            {
                var leftover = item.Path + ".texopt.tmp";
                try { if (File.Exists(leftover)) File.Delete(leftover); } catch { /* ignore */ }
            }

            long modelAfter = 0;
            foreach (var file in files)
                if (File.Exists(file.Path)) modelAfter += new FileInfo(file.Path).Length;
            result.ModelBytesAfter = modelAfter;
            var storeAfter = EnumerateStoreFiles().Values.Sum();
            result.SavedBytes = modelBefore - modelAfter - (storeAfter - storeBefore);
            var backups = EnumerateBackupFiles();
            result.BackupBytes = backups.Where(kv => kv.Key.StartsWith(backupRoot, StringComparison.OrdinalIgnoreCase)).Sum(x => x.Value);
            if (Directory.Exists(backupRoot) && Directory.EnumerateFiles(backupRoot, "*", SearchOption.AllDirectories).Any())
                result.BackupDir = backupRoot;
            result.Message = result.FilesChanged == 0
                ? "所有模型都已使用共享贴图，无需优化。"
                : "已优化 " + result.ModelsChanged + " 个模型 / " + result.FilesChanged + " 个 GLB，模型与共享贴图库合计减少 " +
                  FormatBytes(result.SavedBytes) + "；迁移备份占用 " + FormatBytes(result.BackupBytes) + "，验证模型后可删除备份。";
            if (errors.Count > 0) result.Error = string.Join("；", errors.Take(6)) + (errors.Count > 6 ? "…" : "");
            _log?.Invoke("texture migration: models=" + result.ModelsChanged + " files=" + result.FilesChanged +
                         " embedded=" + result.EmbeddedImages + " storeAdded=" + result.StoreAddedBytes + " saved=" + result.SavedBytes +
                         " errors=" + errors.Count);
        }
        catch (Exception ex)
        {
            result.Ok = false;
            result.Error = "优化贴图失败：" + ex.Message;
            _log?.Invoke("texture migration crashed: " + ex);
        }
        finally
        {
            lock (_stateGate)
            {
                _busy = false;
                _progress = null;
                _lastMessage = result.Message;
                _lastError = result.Error;
            }
        }
    }

    private void SetProgress(int done, int total, string label)
    {
        lock (_stateGate)
        {
            if (_progress == null) _progress = new TextureProgress();
            _progress.Done = done;
            _progress.Total = total;
            _progress.Label = label;
        }
    }

    // ------------------------------------------------------------ cleanup --

    public TextureCleanupResult CleanupUnreferenced()
    {
        lock (_stateGate)
        {
            if (_busy)
                return new TextureCleanupResult { Ok = false, Error = "贴图整理正在进行中，请稍候" };
            _busy = true;
            _progress = new TextureProgress { Total = 0, Label = "扫描未引用贴图" };
            _lastError = null;
        }
        var result = new TextureCleanupResult();
        try
        {
            var referenced = CollectReferencedStoreNames();
            var orphanFiles = new List<(string Path, string Name, long Bytes)>();
            foreach (var kv in EnumerateStoreFiles())
            {
                if (referenced.Contains(kv.Key)) continue;
                var path = Path.Combine(StoreRoot, kv.Key);
                orphanFiles.Add((path, kv.Key, kv.Value));
            }
            if (orphanFiles.Count == 0)
            {
                result.Message = "没有未引用的共享贴图。";
                return result;
            }
            var stage = Path.Combine(_dataRoot, "tmp", "texture-cleanup-" + Guid.NewGuid().ToString("N")[..8]);
            Directory.CreateDirectory(stage);
            var moved = new List<(string Original, string Staged)>();
            try
            {
                foreach (var item in orphanFiles)
                {
                    var staged = Path.Combine(stage, item.Name);
                    File.Move(item.Path, staged);
                    moved.Add((item.Path, staged));
                    result.Files++;
                    result.Bytes += item.Bytes;
                }
                if (!RecycleBin.TryMoveToRecycleBin(stage, out var recycleError))
                {
                    foreach (var item in moved)
                    {
                        try { if (File.Exists(item.Staged)) File.Move(item.Staged, item.Original); } catch { /* ignore */ }
                    }
                    result.Ok = false;
                    result.Error = recycleError;
                    result.Files = 0;
                    result.Bytes = 0;
                    return result;
                }
            }
            catch
            {
                foreach (var item in moved)
                {
                    try { if (File.Exists(item.Staged)) File.Move(item.Staged, item.Original); } catch { /* ignore */ }
                }
                throw;
            }
            finally
            {
                try { if (Directory.Exists(stage)) Directory.Delete(stage, recursive: true); } catch { /* ignore */ }
            }
            result.Message = "已将 " + result.Files + " 张未引用贴图（" + FormatBytes(result.Bytes) + "）送入回收站。";
            _log?.Invoke("texture cleanup: " + result.Files + " files " + result.Bytes + " bytes -> recycle bin");
            return result;
        }
        catch (Exception ex)
        {
            result.Ok = false;
            result.Error = "清理未引用贴图失败：" + ex.Message;
            _log?.Invoke("texture cleanup failed: " + ex);
            return result;
        }
        finally
        {
            lock (_stateGate)
            {
                _busy = false;
                _progress = null;
                if (result.Message != null) _lastMessage = result.Message;
                if (!result.Ok) _lastError = result.Error;
            }
        }
    }

    public TextureBackupCleanupResult DeleteBackups()
    {
        lock (_stateGate)
        {
            if (_busy)
                return new TextureBackupCleanupResult { Ok = false, Error = "贴图整理正在进行中，请稍候" };
            _busy = true;
            _progress = new TextureProgress { Label = "删除迁移备份" };
            _lastError = null;
        }
        var result = new TextureBackupCleanupResult();
        try
        {
            var files = EnumerateBackupFiles();
            result.Files = files.Count;
            result.Bytes = files.Sum(x => x.Value);
            if (Directory.Exists(BackupRoot))
            {
                foreach (var dir in Directory.GetDirectories(BackupRoot, "texture-migration-*", SearchOption.TopDirectoryOnly))
                    Directory.Delete(dir, recursive: true);
                if (!Directory.EnumerateFileSystemEntries(BackupRoot).Any()) Directory.Delete(BackupRoot);
            }
            result.Message = result.Files == 0
                ? "没有迁移备份需要删除。"
                : "已删除 " + result.Files + " 个迁移备份文件，释放 " + FormatBytes(result.Bytes) + "。";
            _log?.Invoke("texture backups deleted: " + result.Files + " files " + result.Bytes + " bytes");
            return result;
        }
        catch (Exception ex)
        {
            result.Ok = false;
            result.Error = "删除迁移备份失败：" + ex.Message;
            _log?.Invoke("texture backups delete failed: " + ex);
            return result;
        }
        finally
        {
            lock (_stateGate)
            {
                _busy = false;
                _progress = null;
                if (result.Message != null) _lastMessage = result.Message;
                if (!result.Ok) _lastError = result.Error;
            }
        }
    }

    private HashSet<string> CollectReferencedStoreNames()
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        foreach (var model in _library.ListAll())
        {
            foreach (var path in ModelGlbFiles(model))
            {
                if (!File.Exists(path)) continue;
                GlbHeader header;
                try { header = ReadGlbHeader(path); }
                catch (Exception ex)
                {
                    _log?.Invoke("texture ref scan skip " + path + ": " + ex.Message);
                    continue;
                }
                if (header.Root["images"] is not JsonArray images) continue;
                foreach (var node in images)
                {
                    if (node is JsonObject img && img["uri"] is JsonValue uv && uv.TryGetValue<string>(out var uri) &&
                        IsSharedTextureUri(uri))
                        result.Add(uri["textures/".Length..]);
                }
            }
        }
        return result;
    }

    // ---------------------------------------------------------- GLB helpers --

    private sealed class GlbHeader
    {
        public JsonObject Root = new();
        public long BinOffset;
        public long BinLength;
        public long FileLength;
    }

    private static GlbHeader ReadGlbHeader(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
            1024 * 1024, FileOptions.SequentialScan);
        var fileLength = fs.Length;
        if (fileLength < 20) throw new InvalidDataException("不是有效的 GLB");
        var head = new byte[20];
        fs.ReadExactly(head, 0, 20);
        if (BinaryPrimitives.ReadUInt32LittleEndian(head.AsSpan(0, 4)) != 0x46546C67)
            throw new InvalidDataException("不是有效的 GLB");
        if (BinaryPrimitives.ReadUInt32LittleEndian(head.AsSpan(4, 4)) != 2)
            throw new InvalidDataException("仅支持 glTF 2.0 GLB");
        var declared = BinaryPrimitives.ReadUInt32LittleEndian(head.AsSpan(8, 4));
        if (declared > 0 && Math.Abs((long)declared - fileLength) > 12)
            throw new InvalidDataException("GLB 文件长度与头部不一致");
        var root = (JsonObject?)null;
        long binOffset = 0, binLength = 0;
        var pos = 12L;
        while (pos + 8 <= fileLength)
        {
            fs.Position = pos;
            var ch = new byte[8];
            fs.ReadExactly(ch, 0, 8);
            var len = BinaryPrimitives.ReadUInt32LittleEndian(ch.AsSpan(0, 4));
            var kind = BinaryPrimitives.ReadUInt32LittleEndian(ch.AsSpan(4, 4));
            var dataPos = pos + 8;
            if (dataPos + len > fileLength) throw new InvalidDataException("GLB 数据块超过文件末尾");
            if (kind == 0x4E4F534A)
            {
                if (len > 64 * 1024 * 1024) throw new InvalidDataException("GLB JSON 块过大");
                var json = new byte[len];
                fs.ReadExactly(json, 0, json.Length);
                root = JsonNode.Parse(json) as JsonObject ?? throw new InvalidDataException("GLB JSON 根节点无效");
            }
            else if (kind == 0x004E4942)
            {
                binOffset = dataPos;
                binLength = len;
            }
            pos = dataPos + len;
        }
        if (root == null) throw new InvalidDataException("GLB 缺少 JSON 块");
        return new GlbHeader { Root = root, BinOffset = binOffset, BinLength = binLength, FileLength = fileLength };
    }

    private static byte[] ReadRange(FileStream fs, long binOffset, long binLength, long offset, long length)
    {
        if (length <= 0 || length > int.MaxValue) throw new InvalidDataException("图片大小无效");
        if (offset < 0 || offset + length > binLength) throw new InvalidDataException("图片超出 GLB BIN 范围");
        var bytes = new byte[(int)length];
        fs.Position = binOffset + offset;
        fs.ReadExactly(bytes, 0, bytes.Length);
        return bytes;
    }

    private static void CopyRange(FileStream source, long sourceOffset, Stream destination, long length, CancellationToken ct)
    {
        source.Position = sourceOffset;
        var buffer = new byte[1024 * 1024];
        var remaining = length;
        while (remaining > 0)
        {
            ct.ThrowIfCancellationRequested();
            var want = (int)Math.Min(buffer.Length, remaining);
            var read = source.Read(buffer, 0, want);
            if (read <= 0) throw new EndOfStreamException("GLB 数据意外结束");
            destination.Write(buffer, 0, read);
            remaining -= read;
        }
    }

    private static void WriteGlbFromBin(JsonObject root, string? binPath, string outputPath)
    {
        var json = Encoding.UTF8.GetBytes(root.ToJsonString(JsonOut));
        var jsonPad = (4 - (json.Length & 3)) & 3;
        var binLength = binPath == null ? 0 : new FileInfo(binPath).Length;
        var binPad = (int)((4 - (binLength & 3)) & 3);
        var total = 12L + 8 + json.Length + jsonPad + (binPath == null ? 0 : 8 + binLength + binPad);
        var dir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        using var output = new FileStream(outputPath, FileMode.Create, FileAccess.Write, FileShare.None,
            1024 * 1024, FileOptions.SequentialScan);
        var header = new byte[12];
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(0, 4), 0x46546C67);
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(4, 4), 2);
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(8, 4), checked((uint)total));
        output.Write(header);
        WriteUInt32(output, (uint)(json.Length + jsonPad));
        WriteUInt32(output, 0x4E4F534A);
        output.Write(json);
        for (var i = 0; i < jsonPad; i++) output.WriteByte(0x20);
        if (binPath == null) return;
        WriteUInt32(output, (uint)(binLength + binPad));
        WriteUInt32(output, 0x004E4942);
        using (var bin = new FileStream(binPath, FileMode.Open, FileAccess.Read, FileShare.Read,
                   1024 * 1024, FileOptions.SequentialScan))
            bin.CopyTo(output, 1024 * 1024);
        for (var i = 0; i < binPad; i++) output.WriteByte(0);
    }

    private static void WriteUInt32(Stream s, uint value)
    {
        var b = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(b, value);
        s.Write(b, 0, 4);
    }

    private static void CollectBufferViewRefs(JsonNode? node, HashSet<int> refs, bool skipImages)
    {
        if (node is JsonObject obj)
        {
            foreach (var kv in obj)
            {
                if (skipImages && kv.Key == "images") continue;
                if (kv.Key == "bufferView" && kv.Value is JsonValue v && v.TryGetValue<int>(out var idx))
                    refs.Add(idx);
                else
                    CollectBufferViewRefs(kv.Value, refs, false);
            }
        }
        else if (node is JsonArray arr)
        {
            foreach (var child in arr) CollectBufferViewRefs(child, refs, false);
        }
    }

    private static void RemapBufferViewRefs(JsonNode? node, int[] map)
    {
        if (node is JsonObject obj)
        {
            foreach (var key in obj.Select(kv => kv.Key).ToList())
            {
                var value = obj[key];
                if (key == "bufferView")
                {
                    if (value is JsonValue jv && jv.TryGetValue<int>(out var old) && old >= 0 && old < map.Length && map[old] >= 0)
                        obj[key] = map[old];
                }
                else
                {
                    RemapBufferViewRefs(value, map);
                }
            }
        }
        else if (node is JsonArray arr)
        {
            foreach (var child in arr) RemapBufferViewRefs(child, map);
        }
    }

    private static string? ReadString(JsonObject obj, string key)
    {
        return obj[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    }

    private static long ReadLong(JsonObject obj, string key)
    {
        return obj[key] is JsonValue v && v.TryGetValue<long>(out var n) ? n : 0;
    }

    private static string? ExtFromMime(string? mime, byte[]? bytes)
    {
        if (mime == "image/png") return "png";
        if (mime == "image/jpeg") return "jpg";
        if (mime == "image/webp") return "webp";
        if (bytes != null)
        {
            if (bytes.Length >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47) return "png";
            if (bytes.Length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) return "jpg";
            if (bytes.Length >= 12 && bytes[0] == (byte)'R' && bytes[1] == (byte)'I' && bytes[2] == (byte)'F' && bytes[3] == (byte)'F' &&
                bytes[8] == (byte)'W' && bytes[9] == (byte)'E' && bytes[10] == (byte)'B' && bytes[11] == (byte)'P') return "webp";
        }
        return null;
    }

    private static string MimeForExt(string ext) => ext switch
    {
        "png" => "image/png",
        "jpg" or "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    };

    private static string MimeForStoreName(string name)
    {
        var ext = Path.GetExtension(name).TrimStart('.').ToLowerInvariant();
        return MimeForExt(ext);
    }

    private string StoreBytes(byte[] bytes, string ext, HashSet<string> addedKeys, out bool added)
    {
        var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        var name = hash + "." + ext;
        var path = Path.Combine(StoreRoot, name);
        added = false;
        lock (_storeGate)
        {
            if (!File.Exists(path))
            {
                Directory.CreateDirectory(StoreRoot);
                var tmp = path + "." + Guid.NewGuid().ToString("N")[..8] + ".tmp";
                try
                {
                    File.WriteAllBytes(tmp, bytes);
                    try { File.Move(tmp, path, overwrite: false); added = true; }
                    catch (IOException) when (File.Exists(path)) { added = false; }
                }
                finally
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch { /* ignore */ }
                }
            }
            addedKeys.Add(name);
        }
        return name;
    }

    private static string ComputeFileSha256(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1024 * 1024, FileOptions.SequentialScan);
        return Convert.ToHexString(SHA256.HashData(fs)).ToLowerInvariant();
    }

    private static string FormatBytes(long bytes)
    {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.0") + " KB";
        if (bytes < 1024L * 1024 * 1024) return (bytes / 1048576.0).ToString("0.0") + " MB";
        return (bytes / 1073741824.0).ToString("0.00") + " GB";
    }
}
