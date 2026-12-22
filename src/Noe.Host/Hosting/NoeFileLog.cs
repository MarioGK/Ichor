using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Providers.Claude;
using Noe.Web.Projections;

namespace Noe.Host.Hosting;

/// <summary>
/// Keeps warnings, errors and the lifecycle of turns, servers and deployments as JSON lines in <c>&lt;data&gt;/logs</c>, so
/// they survive a deployment. Callers only queue an entry: formatting, redaction and disk writes happen on one background
/// task, and entries are dropped rather than ever slowing a caller down. Which entries arrive here is ordinary logging
/// configuration under <c>Logging:File</c> (see <see cref="NoeLogDefaults"/>).
/// </summary>
[ProviderAlias(Alias)]
internal sealed class NoeFileLog : ILoggerProvider
{
    internal const string Alias = "File";
    private const string Prefix = "noe-";
    private const string NameFormat = "yyyyMMdd-HHmmssfff";
    private const int FilesPerLimit = 4;
    private const int MaxBatchBytes = 64 * 1024;
    private static readonly TimeSpan MaxFileAge = TimeSpan.FromDays(1);

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly record struct Pending(DateTimeOffset Time, LogLevel Level, string Category, string Message, Exception? Error);

    private readonly string _folder;
    private readonly long _maxFileBytes;
    private readonly long _maxTotalBytes;
    private readonly TimeSpan _retention;
    private readonly Channel<Pending> _queue;
    private readonly Task _writer;
    private long _dropped;
    private string? _current;

    public NoeFileLog(string folder, IConfiguration? configuration = null)
    {
        _folder = folder;
        var settings = configuration?.GetSection("Logging:" + Alias);
        _maxTotalBytes = Math.Clamp(settings?.GetValue<int?>("MaxMegabytes") ?? 20, 1, 1024) * 1024L * 1024;
        _maxFileBytes = _maxTotalBytes / FilesPerLimit;
        _retention = TimeSpan.FromDays(Math.Clamp(settings?.GetValue<int?>("RetentionDays") ?? 14, 1, 365));
        _queue = Channel.CreateBounded<Pending>(new BoundedChannelOptions(4096) { SingleReader = true, FullMode = BoundedChannelFullMode.DropWrite },
            _ => Interlocked.Increment(ref _dropped));
        _writer = Task.Run(WriteAsync);
    }

    /// <summary>Also removes the secrets of the vault. Set once the host is built.</summary>
    internal Func<string, string>? Redact { get; set; }

    public ILogger CreateLogger(string categoryName) => new FileLogger(this, categoryName);

    private sealed class FileLogger(NoeFileLog log, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => level != LogLevel.None;

        public void Log<TState>(LogLevel level, Microsoft.Extensions.Logging.EventId id, TState state, Exception? error, Func<TState, Exception?, string> formatter)
        {
            if (IsEnabled(level)) log._queue.Writer.TryWrite(new(DateTimeOffset.UtcNow, level, category, formatter(state, error), error));
        }
    }

    private async Task WriteAsync()
    {
        var batch = new StringBuilder();
        while (await _queue.Reader.WaitToReadAsync().ConfigureAwait(false))
        {
            batch.Clear();
            if (Interlocked.Exchange(ref _dropped, 0) is > 0 and var dropped)
                Append(batch, new(DateTimeOffset.UtcNow, LogLevel.Warning, typeof(NoeFileLog).FullName!, $"{dropped} log entries were dropped because too many arrived at once.", null));
            while (batch.Length < MaxBatchBytes && _queue.Reader.TryRead(out var entry)) Append(batch, entry);
            try { Save(Encoding.UTF8.GetBytes(batch.ToString())); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // A full or read-only disk must not stop the host, and there is nowhere else to report it.
            }
        }
    }

    private void Append(StringBuilder batch, Pending entry) => batch.Append(JsonSerializer.Serialize(new NoeLogEntry(entry.Time,
        entry.Level.ToString(), entry.Category, Clean(entry.Message, 2000), entry.Error is { } error ? Clean(error.ToString(), 4000) : null), Json)).Append('\n');

    private string Clean(string text, int limit)
    {
        if (Redact is { } redact)
        {
            try { text = redact(text); }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // The vault is closed during shutdown. The patterns below still apply.
            }
        }
        return ClaudeSecretRedactor.Scrub(text, limit);
    }

    private void Save(byte[] bytes)
    {
        var fresh = _current is null;
        _current ??= Files().FirstOrDefault();
        if (_current is null || !File.Exists(_current) || new FileInfo(_current).Length + bytes.Length > _maxFileBytes || Age(_current) is not { } age || age > MaxFileAge)
        {
            Directory.CreateDirectory(_folder);
            _current = Path.Combine(_folder, Prefix + DateTime.UtcNow.ToString(NameFormat, CultureInfo.InvariantCulture) + ".log");
            fresh = true;
        }
        if (fresh) Prune();
        var options = new FileStreamOptions { Mode = FileMode.Append, Access = FileAccess.Write, Share = FileShare.ReadWrite | FileShare.Delete };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using var file = new FileStream(_current, options);
        // A killed process can leave half a line behind.
        if (fresh && file.Position > 0) file.WriteByte((byte)'\n');
        file.Write(bytes);
    }

    /// <summary>Leaves room for one whole file, so the folder never grows beyond its limit.</summary>
    private void Prune()
    {
        var total = _maxFileBytes;
        foreach (var file in Files())
        {
            if (file == _current) continue;
            total += new FileInfo(file).Length;
            if (total > _maxTotalBytes || Age(file) is not { } age || age > _retention) File.Delete(file);
        }
    }

    private static TimeSpan? Age(string file) =>
        DateTime.TryParseExact(Path.GetFileNameWithoutExtension(file)[Prefix.Length..], NameFormat, CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var started) ? DateTime.UtcNow - started : null;

    /// <summary>Newest first. The name holds the start time.</summary>
    private string[] Files() => !Directory.Exists(_folder) ? []
        : [.. Directory.EnumerateFiles(_folder, Prefix + "*.log").OrderDescending(StringComparer.Ordinal)];

    /// <summary>The latest entries of at least <paramref name="level"/>, newest first.</summary>
    internal IReadOnlyList<NoeLogEntry> Read(LogLevel level, int limit)
    {
        var found = new List<NoeLogEntry>();
        foreach (var file in Files())
        {
            if (found.Count >= limit) break;
            var latest = new Queue<NoeLogEntry>();
            try
            {
                using var reader = new StreamReader(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete));
                while (reader.ReadLine() is { } line)
                {
                    if (Parse(line) is not { } entry || !Enum.TryParse<LogLevel>(entry.Level, out var actual) || actual < level) continue;
                    latest.Enqueue(entry);
                    if (latest.Count > limit - found.Count) latest.Dequeue();
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            found.AddRange(latest.Reverse());
        }
        return found;

        static NoeLogEntry? Parse(string line)
        {
            if (line.Length == 0) return null;
            try { return JsonSerializer.Deserialize<NoeLogEntry>(line, Json); }
            catch (JsonException) { return null; }
        }
    }

    public void Dispose()
    {
        _queue.Writer.TryComplete();
        _writer.Wait(TimeSpan.FromSeconds(3));
    }
}

/// <summary>The log belongs to the whole host, so only its administrator may read it, not every owner of a workspace.</summary>
internal sealed class NoeLogReader(NoeFileLog log, IIdentityStore identities) : INoeLogReader
{
    public async ValueTask<IReadOnlyList<NoeLogEntry>?> ReadAsync(ViewerContext viewer, bool all, int limit, CancellationToken ct)
    {
        if (viewer.Role != WorkspaceRole.Owner ||
            !await identities.ExecuteAsync(tx => tx.ListUsers().Any(u => u is { IsInstanceAdmin: true, Account.DisabledAt: null } && u.Account.UserId == viewer.UserId), ct))
            return null;
        return await Task.Run(() => log.Read(all ? LogLevel.Information : LogLevel.Warning, Math.Clamp(limit, 1, 1000)), ct);
    }
}

/// <summary>
/// Logging defaults. They have the lowest priority, so the environment can change each one, for example
/// <c>Logging__LogLevel__Microsoft=Information</c> or <c>Logging__File__MaxMegabytes=50</c>.
/// </summary>
internal static class NoeLogDefaults
{
    public static IReadOnlyDictionary<string, string?> Values { get; } = new Dictionary<string, string?>
    {
        ["Logging:LogLevel:Default"] = "Information",
        // ASP.NET writes four or more lines for each request, and servers poll all the time.
        ["Logging:LogLevel:Microsoft"] = "Warning",
        ["Logging:LogLevel:Microsoft.Hosting.Lifetime"] = "Information",
        ["Logging:LogLevel:System"] = "Warning",
        ["Logging:Console:FormatterName"] = "simple",
        ["Logging:Console:FormatterOptions:SingleLine"] = "true",
        ["Logging:Console:FormatterOptions:ColorBehavior"] = "Disabled",
        ["Logging:Console:FormatterOptions:UseUtcTimestamp"] = "true",
        ["Logging:Console:FormatterOptions:TimestampFormat"] = "yyyy-MM-ddTHH:mm:ss.fffZ ",
        [$"Logging:{NoeFileLog.Alias}:LogLevel:Default"] = "Warning",
        // Turns, servers and the host's own start and stop.
        [$"Logging:{NoeFileLog.Alias}:LogLevel:Noe.Host"] = "Information",
    };
}
