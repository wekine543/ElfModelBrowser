using System.Text;
using System.Text.Json;

namespace ModelBrowser.Services;

/// <summary>关系网画布视口：平移与缩放。</summary>
public sealed class GraphUiView
{
    public double X { get; set; }
    public double Y { get; set; }
    public double Scale { get; set; }
}

/// <summary>人物关系网页面的上次状态：选中的人物、画布视口、搜索过滤词。</summary>
public sealed class GraphUiState
{
    public string? Selected { get; set; }
    public GraphUiView? View { get; set; }
    public string Query { get; set; } = "";
    public double LayoutWidth { get; set; }
    public double LayoutHeight { get; set; }
}

/// <summary>
/// 关系网页面状态持久化在 data\characters\ui.json。
/// 页面源随每次启动的随机端口变化，浏览器本地存储带不过重启，所以放服务端。
/// </summary>
public sealed class GraphUiStore
{
    private const int MaxQueryLen = 200;
    private const int MaxIdLen = 80;
    private const double MaxCoord = 1e7;
    private const double MinScale = 0.01;
    private const double MaxScale = 8;
    private readonly object _gate = new();
    private readonly string _path;
    private readonly Action<string>? _log;

    public GraphUiStore(string dataRoot, Action<string>? log = null)
    {
        _path = Path.Combine(Path.GetFullPath(dataRoot), "characters", "ui.json");
        _log = log;
    }

    public GraphUiState Get()
    {
        lock (_gate)
        {
            if (!File.Exists(_path)) return new GraphUiState();
            try
            {
                var raw = JsonSerializer.Deserialize<GraphUiState>(File.ReadAllText(_path, Encoding.UTF8), AtomicFile.JsonRead);
                if (TryNormalize(raw, out var clean, out var error)) return clean!;
                _log?.Invoke("graph ui ignored: " + error);
            }
            catch (Exception ex)
            {
                _log?.Invoke("graph ui unreadable: " + ex.Message);
            }
            return new GraphUiState();
        }
    }

    public GraphUiState Save(string json)
    {
        GraphUiState? raw;
        try
        {
            raw = JsonSerializer.Deserialize<GraphUiState>(json, AtomicFile.JsonRead);
        }
        catch (JsonException ex)
        {
            throw new ArgumentException("关系网状态 JSON 解析失败：" + ex.Message);
        }
        if (!TryNormalize(raw, out var clean, out var error)) throw new ArgumentException(error!);
        lock (_gate)
        {
            if (clean!.Selected == null && clean.Query.Length == 0 && clean.View == null)
            {
                if (File.Exists(_path)) File.Delete(_path);
            }
            else
            {
                AtomicFile.WriteJson(_path, clean);
            }
        }
        return clean;
    }

    private static bool TryNormalize(GraphUiState? raw, out GraphUiState? normalized, out string? error)
    {
        normalized = null;
        error = null;
        if (raw == null) { error = "状态为空"; return false; }

        var selected = string.IsNullOrWhiteSpace(raw.Selected) ? null : raw.Selected.Trim();
        if (selected != null && selected.Length > MaxIdLen) { error = "人物编号过长"; return false; }

        var query = raw.Query ?? "";
        if (query.Length > MaxQueryLen) query = query.Substring(0, MaxQueryLen);

        var width = raw.LayoutWidth;
        var height = raw.LayoutHeight;
        if (!double.IsFinite(width) || !double.IsFinite(height) || width < 0 || height < 0 || width > 1e6 || height > 1e6)
        {
            error = "画布尺寸无效";
            return false;
        }

        GraphUiView? view = null;
        if (raw.View != null)
        {
            var v = raw.View;
            if (!double.IsFinite(v.X) || !double.IsFinite(v.Y) || !double.IsFinite(v.Scale) ||
                Math.Abs(v.X) > MaxCoord || Math.Abs(v.Y) > MaxCoord || v.Scale < MinScale || v.Scale > MaxScale)
            {
                error = "画布视口无效";
                return false;
            }
            view = new GraphUiView { X = v.X, Y = v.Y, Scale = v.Scale };
        }

        normalized = new GraphUiState
        {
            Selected = selected,
            View = view,
            Query = query,
            LayoutWidth = width,
            LayoutHeight = height,
        };
        return true;
    }
}
