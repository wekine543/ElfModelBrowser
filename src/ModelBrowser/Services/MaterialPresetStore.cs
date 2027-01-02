using System.Text;
using System.Text.Json;

namespace ModelBrowser.Services;

/// <summary>把模型当前材质参数并入全局预设后的统计。</summary>
public sealed class MaterialPresetMergeResult
{
    public int Saved { get; set; }
    public int Added { get; set; }
    public int Overwritten { get; set; }
    public int Total { get; set; }
}

/// <summary>
/// 全局材质预设：按材质 ID（GLB 材质名）保存材质调整，存于
/// config/material-presets.json。查看页保存时按材质 ID 合并，同 ID 覆盖；
/// 新导入的模型由 ImportService 套用相同材质 ID 的预设。
/// </summary>
public sealed class MaterialPresetStore
{
    private readonly object _gate = new();
    private readonly string _path;
    private readonly Action<string>? _log;

    public MaterialPresetStore(string dataRoot, Action<string>? log = null)
    {
        _path = Path.Combine(Path.GetFullPath(dataRoot), "config", "material-presets.json");
        _log = log;
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
    }

    public MaterialOverridesConfig Get()
    {
        lock (_gate)
        {
            if (!File.Exists(_path)) return new MaterialOverridesConfig();
            try
            {
                var raw = JsonSerializer.Deserialize<MaterialOverridesConfig>(
                    File.ReadAllText(_path, Encoding.UTF8), AtomicFile.JsonRead);
                if (MaterialStore.TryNormalize(raw, out var cfg, out var error)) return cfg!;
                _log?.Invoke("material presets ignored: " + error);
            }
            catch (Exception ex)
            {
                _log?.Invoke("material presets unreadable: " + ex.Message);
            }
            return new MaterialOverridesConfig();
        }
    }

    /// <summary>
    /// 把一份材质参数并入全局预设：相同材质 ID 覆盖，其余保留；
    /// 空配置或非法字段抛出 ArgumentException（接口层返回 400）。
    /// </summary>
    public MaterialPresetMergeResult MergeFromJson(string json)
    {
        MaterialOverridesConfig? raw;
        try
        {
            raw = JsonSerializer.Deserialize<MaterialOverridesConfig>(json, AtomicFile.JsonRead);
        }
        catch (JsonException ex)
        {
            throw new ArgumentException("材质预设 JSON 解析失败：" + ex.Message);
        }
        if (!MaterialStore.TryNormalize(raw, out var incoming, out var error))
            throw new ArgumentException(error);
        if (incoming!.Overrides.Count == 0)
            throw new ArgumentException("没有可保存的材质参数");

        var result = new MaterialPresetMergeResult { Saved = incoming.Overrides.Count };
        lock (_gate)
        {
            var current = Get();
            var merged = new Dictionary<string, MaterialOverride>(current.Overrides, StringComparer.Ordinal);
            foreach (var pair in incoming.Overrides.OrderBy(p => p.Key, StringComparer.Ordinal))
            {
                if (merged.ContainsKey(pair.Key)) result.Overwritten++;
                else result.Added++;
                merged[pair.Key] = pair.Value;
            }
            if (merged.Count > MaterialStore.MaxEntries)
                throw new ArgumentException("全局材质预设数量过多（上限 " + MaterialStore.MaxEntries + "）");
            var cfg = new MaterialOverridesConfig { Version = 1, Overrides = merged };
            AtomicFile.WriteJson(_path, cfg);
            result.Total = merged.Count;
        }
        _log?.Invoke("saved global material presets saved=" + result.Saved + " added=" + result.Added +
                     " overwritten=" + result.Overwritten + " total=" + result.Total);
        return result;
    }
}
