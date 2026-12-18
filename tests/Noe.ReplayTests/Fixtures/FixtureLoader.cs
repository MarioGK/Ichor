using System.Text.Json;
using System.Text.RegularExpressions;

namespace Noe.ReplayTests.Fixtures;

public enum ReplayFixtureKind
{
    Transcript,
    HttpExchange,
    HttpProbe,
}

public enum ReplayEntryType
{
    ExpectOutbound,
    EmitInbound,
    RuntimeExit,
}

public sealed record ReplayEntry(
    ReplayEntryType Type,
    string? Label,
    JsonElement? Frame,
    int? AfterMs,
    string? ExitStatus,
    int? ExitCode,
    JsonElement? ExitError);

public sealed record ReplayHttpRequest(
    string Method,
    string Path,
    IReadOnlyDictionary<string, string> Headers,
    IReadOnlyDictionary<string, string> Query,
    JsonElement? Body);

public sealed record ReplaySseFrame(
    string? Event,
    string? Id,
    JsonElement Data);

public sealed record ReplayHttpResponse(
    int Status,
    string? ContentType,
    IReadOnlyDictionary<string, string> Headers,
    JsonElement? Body,
    IReadOnlyList<ReplaySseFrame> SseFrames);

public sealed record ReplayHttpExchange(
    string Label,
    ReplayHttpRequest Request,
    ReplayHttpResponse Response);

public sealed record ReplayHttpProbeCase(
    string Name,
    ReplayHttpRequest Request,
    ReplayHttpResponse Response,
    JsonElement Expected);

public sealed record ReplayFixture(
    string RelativePath,
    string FullPath,
    string DirectoryName,
    int SchemaVersion,
    ReplayFixtureKind Kind,
    string Harness,
    string Protocol,
    string Version,
    string Scenario,
    IReadOnlyList<string> ParityIds,
    JsonElement? Metadata,
    IReadOnlyList<ReplayEntry> Entries,
    IReadOnlyList<ReplayHttpExchange> Exchanges,
    IReadOnlyList<ReplayHttpProbeCase> ProbeCases);

public sealed class ReplayFixtureFormatException : Exception
{
    public ReplayFixtureFormatException(string relativePath, string message)
        : base($"{relativePath}: {message}")
    {
        RelativePath = relativePath;
    }

    public ReplayFixtureFormatException(string relativePath, string message, Exception innerException)
        : base($"{relativePath}: {message}", innerException)
    {
        RelativePath = relativePath;
    }

    public string RelativePath { get; }
}

public static partial class FixtureLoader
{
    public const int SupportedSchemaVersion = 1;

    private static readonly IReadOnlyDictionary<string, HashSet<string>> DirectoryAllowedHarnesses =
        new Dictionary<string, HashSet<string>>(StringComparer.Ordinal)
        {
            ["DirectApi"] = new(StringComparer.Ordinal) { "direct-api" },
            ["OpenCode"] = new(StringComparer.Ordinal) { "opencode", "opencode-v1", "opencode-v2" },
            ["Codex"] = new(StringComparer.Ordinal) { "codex" },
            ["Claude"] = new(StringComparer.Ordinal) { "claude" },
            ["Antigravity"] = new(StringComparer.Ordinal) { "antigravity" },
            ["Pi"] = new(StringComparer.Ordinal) { "pi" },
        };

    private static readonly HashSet<string> ValidHttpMethods = new(StringComparer.Ordinal)
    {
        "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
    };

    private static readonly HashSet<string> ValidExitStatuses = new(StringComparer.Ordinal)
    {
        "success", "error", "cancelled",
    };

    private static readonly IReadOnlyDictionary<string, string> EmptyStringMap =
        new Dictionary<string, string>(StringComparer.Ordinal);

    [GeneratedRegex(@"^T\d{2}$", RegexOptions.CultureInvariant)]
    private static partial Regex ParityIdPattern();

    [GeneratedRegex(@"^[a-z0-9]+(?:_[a-z0-9]+)*$", RegexOptions.CultureInvariant)]
    private static partial Regex ScenarioPattern();

    public static string FindRepositoryRoot(string? startDirectory = null)
    {
        string[] candidates = startDirectory is not null
            ? [startDirectory]
            : [AppContext.BaseDirectory, Directory.GetCurrentDirectory()];

        foreach (var start in candidates)
        {
            if (string.IsNullOrWhiteSpace(start))
            {
                continue;
            }

            var current = new DirectoryInfo(Path.GetFullPath(start));
            while (current is not null)
            {
                if (File.Exists(Path.Combine(current.FullName, "Noe.slnx")))
                {
                    return current.FullName;
                }

                current = current.Parent;
            }
        }

        throw new DirectoryNotFoundException(
            $"Could not locate repository root containing 'Noe.slnx' starting from '{startDirectory ?? AppContext.BaseDirectory}'.");
    }

    public static string GetFixturesRoot(string? startDirectory = null)
    {
        var repoRoot = FindRepositoryRoot(startDirectory);
        var fixturesRoot = Path.Combine(repoRoot, "tests", "Noe.ReplayTests", "Fixtures");
        if (!Directory.Exists(fixturesRoot))
        {
            throw new DirectoryNotFoundException($"Fixtures directory does not exist: '{fixturesRoot}'.");
        }

        return fixturesRoot;
    }

    public static IReadOnlyList<string> DiscoverFixturePaths(string? harnessDirectory = null)
    {
        var fixturesRoot = GetFixturesRoot();
        var searchRoot = harnessDirectory is null
            ? fixturesRoot
            : Path.Combine(fixturesRoot, harnessDirectory);

        if (!Directory.Exists(searchRoot))
        {
            return [];
        }

        return Directory
            .EnumerateFiles(searchRoot, "*", SearchOption.AllDirectories)
            .Where(IsFixtureFile)
            .Select(path => (FullPath: path, RelativePath: NormalizeRelativePath(fixturesRoot, path)))
            .OrderBy(item => item.RelativePath, StringComparer.Ordinal)
            .Select(item => item.FullPath)
            .ToArray();
    }

    public static IReadOnlyList<ReplayFixture> LoadAll(string? harnessDirectory = null)
    {
        var fixturesRoot = GetFixturesRoot();
        var paths = DiscoverFixturePaths(harnessDirectory);
        var fixtures = new List<ReplayFixture>(paths.Count);
        foreach (var path in paths)
        {
            if (harnessDirectory is null && IsClaudeCompactionTranscriptFixture(path, fixturesRoot))
            {
                continue;
            }

            fixtures.Add(LoadFile(path, fixturesRoot));
        }

        return fixtures;
    }

    private static bool IsClaudeCompactionTranscriptFixture(string fullPath, string fixturesRoot)
    {
        var relativePath = NormalizeRelativePath(fixturesRoot, fullPath);
        if (!relativePath.StartsWith("Claude/", StringComparison.Ordinal))
        {
            return false;
        }

        if (string.Equals(relativePath, "Claude/expected.json", StringComparison.Ordinal))
        {
            return true;
        }

        using var reader = new StreamReader(fullPath);
        var firstLine = reader.ReadLine();
        return firstLine is not null && firstLine.Contains("noe.replay.claude-transcript/v1", StringComparison.Ordinal);
    }

    public static ReplayFixture LoadByRelativePath(string relativePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(relativePath);
        var fixturesRoot = GetFixturesRoot();
        var normalized = relativePath.Replace('\\', '/').TrimStart('/');
        var fullPath = Path.GetFullPath(Path.Combine(fixturesRoot, normalized));
        var canonicalRoot = Path.GetFullPath(fixturesRoot);
        if (!fullPath.StartsWith(canonicalRoot + Path.DirectorySeparatorChar, StringComparison.Ordinal))
        {
            throw new ArgumentException($"Fixture path escapes fixtures root: '{relativePath}'.", nameof(relativePath));
        }

        if (!File.Exists(fullPath))
        {
            throw new FileNotFoundException($"Replay fixture not found: '{normalized}'.", fullPath);
        }

        return LoadFile(fullPath, fixturesRoot);
    }

    public static ReplayFixture LoadFile(string fullPath, string? fixturesRoot = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fullPath);
        fixturesRoot ??= GetFixturesRoot();
        var relativePath = NormalizeRelativePath(fixturesRoot, fullPath);

        var segments = relativePath.Split('/');
        if (segments.Length < 2)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                "Fixture must reside inside a harness subdirectory under Fixtures/.");
        }

        var directoryName = segments[0];
        if (!DirectoryAllowedHarnesses.TryGetValue(directoryName, out var allowedHarnesses))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Unknown harness directory '{directoryName}'.");
        }

        var rawBytes = File.ReadAllBytes(fullPath);
        if (rawBytes.Length >= 3 && rawBytes[0] == 0xEF && rawBytes[1] == 0xBB && rawBytes[2] == 0xBF)
        {
            throw new ReplayFixtureFormatException(relativePath, "Fixture must be UTF-8 without BOM.");
        }

        var text = System.Text.Encoding.UTF8.GetString(rawBytes);
        if (text.Contains('\r', StringComparison.Ordinal))
        {
            throw new ReplayFixtureFormatException(relativePath, "Fixture must use LF line endings only.");
        }

        var extension = Path.GetExtension(fullPath);
        var fixture = extension.Equals(".jsonl", StringComparison.OrdinalIgnoreCase)
            ? ParseJsonlTranscript(relativePath, fullPath, directoryName, text)
            : extension.Equals(".json", StringComparison.OrdinalIgnoreCase)
                ? ParseJsonFixture(relativePath, fullPath, directoryName, text)
                : throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Unsupported fixture extension '{extension}'. Expected '.json' or '.jsonl'.");

        if (!allowedHarnesses.Contains(fixture.Harness))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Harness '{fixture.Harness}' is not allowed inside directory '{directoryName}'. Allowed: {string.Join(", ", allowedHarnesses.OrderBy(static h => h, StringComparer.Ordinal))}.");
        }

        return fixture;
    }

    private static bool IsFixtureFile(string path)
    {
        var ext = Path.GetExtension(path);
        return ext.Equals(".json", StringComparison.OrdinalIgnoreCase)
            || ext.Equals(".jsonl", StringComparison.OrdinalIgnoreCase);
    }

    private static string NormalizeRelativePath(string fixturesRoot, string fullPath) =>
        Path.GetRelativePath(fixturesRoot, fullPath).Replace('\\', '/');

    private static ReplayFixture ParseJsonlTranscript(
        string relativePath,
        string fullPath,
        string directoryName,
        string text)
    {
        var trimmed = text.EndsWith('\n') ? text[..^1] : text;
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            throw new ReplayFixtureFormatException(relativePath, "JSONL transcript is empty.");
        }

        var lines = trimmed.Split('\n');
        if (lines.Length < 2)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                "JSONL transcript must have a transcript_start header on line 1 and at least one entry.");
        }

        ReplayEnvelope header;
        try
        {
            using var headerDoc = JsonDocument.Parse(lines[0]);
            var root = RequireObject(headerDoc.RootElement, relativePath, "line 1");
            var type = RequireNonEmptyString(root, "type", relativePath, "line 1");
            if (!string.Equals(type, "transcript_start", StringComparison.Ordinal))
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Line 1 must have type 'transcript_start', found '{type}'.");
            }

            header = ParseEnvelope(root, relativePath, "line 1", requireKind: false);
        }
        catch (JsonException ex)
        {
            throw new ReplayFixtureFormatException(relativePath, $"Invalid JSON on line 1: {ex.Message}", ex);
        }

        var entries = new List<ReplayEntry>(lines.Length - 1);
        for (var i = 1; i < lines.Length; i++)
        {
            var lineNumber = i + 1;
            var line = lines[i];
            if (string.IsNullOrWhiteSpace(line))
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Line {lineNumber} is blank; blank lines are not permitted inside JSONL transcripts.");
            }

            try
            {
                using var doc = JsonDocument.Parse(line);
                entries.Add(ParseEntry(doc.RootElement, relativePath, $"line {lineNumber}"));
            }
            catch (JsonException ex)
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Invalid JSON on line {lineNumber}: {ex.Message}",
                    ex);
            }
        }

        return new ReplayFixture(
            RelativePath: relativePath,
            FullPath: fullPath,
            DirectoryName: directoryName,
            SchemaVersion: header.SchemaVersion,
            Kind: ReplayFixtureKind.Transcript,
            Harness: header.Harness,
            Protocol: header.Protocol,
            Version: header.Version,
            Scenario: header.Scenario,
            ParityIds: header.ParityIds,
            Metadata: header.Metadata,
            Entries: entries,
            Exchanges: [],
            ProbeCases: []);
    }

    private static ReplayFixture ParseJsonFixture(
        string relativePath,
        string fullPath,
        string directoryName,
        string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            var root = RequireObject(doc.RootElement, relativePath, "root");
            var envelope = ParseEnvelope(root, relativePath, "root", requireKind: true);

            return envelope.Kind switch
            {
                ReplayFixtureKind.Transcript => new ReplayFixture(
                    RelativePath: relativePath,
                    FullPath: fullPath,
                    DirectoryName: directoryName,
                    SchemaVersion: envelope.SchemaVersion,
                    Kind: ReplayFixtureKind.Transcript,
                    Harness: envelope.Harness,
                    Protocol: envelope.Protocol,
                    Version: envelope.Version,
                    Scenario: envelope.Scenario,
                    ParityIds: envelope.ParityIds,
                    Metadata: envelope.Metadata,
                    Entries: ParseEntriesArray(root, relativePath),
                    Exchanges: [],
                    ProbeCases: []),

                ReplayFixtureKind.HttpExchange => new ReplayFixture(
                    RelativePath: relativePath,
                    FullPath: fullPath,
                    DirectoryName: directoryName,
                    SchemaVersion: envelope.SchemaVersion,
                    Kind: ReplayFixtureKind.HttpExchange,
                    Harness: envelope.Harness,
                    Protocol: envelope.Protocol,
                    Version: envelope.Version,
                    Scenario: envelope.Scenario,
                    ParityIds: envelope.ParityIds,
                    Metadata: envelope.Metadata,
                    Entries: [],
                    Exchanges: ParseExchangesArray(root, relativePath),
                    ProbeCases: []),

                ReplayFixtureKind.HttpProbe => new ReplayFixture(
                    RelativePath: relativePath,
                    FullPath: fullPath,
                    DirectoryName: directoryName,
                    SchemaVersion: envelope.SchemaVersion,
                    Kind: ReplayFixtureKind.HttpProbe,
                    Harness: envelope.Harness,
                    Protocol: envelope.Protocol,
                    Version: envelope.Version,
                    Scenario: envelope.Scenario,
                    ParityIds: envelope.ParityIds,
                    Metadata: envelope.Metadata,
                    Entries: [],
                    Exchanges: [],
                    ProbeCases: ParseProbeCasesArray(root, relativePath)),

                _ => throw new ReplayFixtureFormatException(relativePath, $"Unsupported fixture kind '{envelope.Kind}'."),
            };
        }
        catch (JsonException ex)
        {
            throw new ReplayFixtureFormatException(relativePath, $"Invalid JSON: {ex.Message}", ex);
        }
    }

    private sealed record ReplayEnvelope(
        int SchemaVersion,
        ReplayFixtureKind Kind,
        string Harness,
        string Protocol,
        string Version,
        string Scenario,
        IReadOnlyList<string> ParityIds,
        JsonElement? Metadata);

    private static ReplayEnvelope ParseEnvelope(
        JsonElement root,
        string relativePath,
        string context,
        bool requireKind)
    {
        var schemaVersion = RequireInt(root, "schemaVersion", relativePath, context);
        if (schemaVersion != SupportedSchemaVersion)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Unsupported schemaVersion {schemaVersion} at {context}; expected {SupportedSchemaVersion}.");
        }

        var kind = ReplayFixtureKind.Transcript;
        if (requireKind)
        {
            var rawKind = RequireNonEmptyString(root, "kind", relativePath, context);
            kind = rawKind switch
            {
                "transcript" => ReplayFixtureKind.Transcript,
                "http_exchange" => ReplayFixtureKind.HttpExchange,
                "http_probe" => ReplayFixtureKind.HttpProbe,
                _ => throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Unknown kind '{rawKind}' at {context}. Expected 'transcript', 'http_exchange', or 'http_probe'."),
            };
        }

        var harness = RequireNonEmptyString(root, "harness", relativePath, context);
        var protocol = RequireNonEmptyString(root, "protocol", relativePath, context);
        var version = RequireNonEmptyString(root, "version", relativePath, context);
        var scenario = RequireNonEmptyString(root, "scenario", relativePath, context);
        if (!ScenarioPattern().IsMatch(scenario))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Scenario '{scenario}' at {context} must be lower snake_case (matching ^[a-z0-9]+(?:_[a-z0-9]+)*$).");
        }

        var parityIds = ParseParityIds(root, relativePath, context);
        JsonElement? metadata = null;
        if (root.TryGetProperty("metadata", out var metadataProp) && metadataProp.ValueKind != JsonValueKind.Null)
        {
            if (metadataProp.ValueKind != JsonValueKind.Object)
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Field 'metadata' at {context} must be a JSON object.");
            }

            metadata = metadataProp.Clone();
        }

        return new ReplayEnvelope(schemaVersion, kind, harness, protocol, version, scenario, parityIds, metadata);
    }

    private static IReadOnlyList<string> ParseParityIds(JsonElement root, string relativePath, string context)
    {
        if (!root.TryGetProperty("parityIds", out var prop) || prop.ValueKind != JsonValueKind.Array)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Missing required array 'parityIds' at {context}.");
        }

        var ids = new List<string>();
        foreach (var item in prop.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Every element of 'parityIds' at {context} must be a string.");
            }

            var value = item.GetString()!;
            if (!ParityIdPattern().IsMatch(value))
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Invalid parity ID '{value}' at {context}; expected format 'T01'..'T99'.");
            }

            ids.Add(value);
        }

        if (ids.Count == 0)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Field 'parityIds' at {context} must not be empty.");
        }

        return ids;
    }

    private static IReadOnlyList<ReplayEntry> ParseEntriesArray(JsonElement root, string relativePath)
    {
        if (!root.TryGetProperty("entries", out var entriesProp) || entriesProp.ValueKind != JsonValueKind.Array)
        {
            throw new ReplayFixtureFormatException(relativePath, "Transcript fixture must define a non-empty 'entries' array.");
        }

        var entries = new List<ReplayEntry>();
        var idx = 0;
        foreach (var item in entriesProp.EnumerateArray())
        {
            entries.Add(ParseEntry(item, relativePath, $"entries[{idx}]"));
            idx++;
        }

        if (entries.Count == 0)
        {
            throw new ReplayFixtureFormatException(relativePath, "Transcript fixture 'entries' array must not be empty.");
        }

        return entries;
    }

    private static ReplayEntry ParseEntry(JsonElement element, string relativePath, string context)
    {
        var obj = RequireObject(element, relativePath, context);
        var rawType = RequireNonEmptyString(obj, "type", relativePath, context);
        var label = OptionalNonEmptyString(obj, "label", relativePath, context);

        switch (rawType)
        {
            case "expect_outbound":
            {
                var frame = RequireProperty(obj, "frame", relativePath, context).Clone();
                return new ReplayEntry(ReplayEntryType.ExpectOutbound, label, frame, null, null, null, null);
            }
            case "emit_inbound":
            {
                var frame = RequireProperty(obj, "frame", relativePath, context).Clone();
                int? afterMs = null;
                if (obj.TryGetProperty("afterMs", out var afterProp) && afterProp.ValueKind != JsonValueKind.Null)
                {
                    if (afterProp.ValueKind != JsonValueKind.Number || !afterProp.TryGetInt32(out var ms) || ms < 0)
                    {
                        throw new ReplayFixtureFormatException(
                            relativePath,
                            $"Field 'afterMs' at {context} must be a non-negative integer.");
                    }

                    afterMs = ms;
                }

                return new ReplayEntry(ReplayEntryType.EmitInbound, label, frame, afterMs, null, null, null);
            }
            case "runtime_exit":
            {
                var status = RequireNonEmptyString(obj, "status", relativePath, context);
                if (!ValidExitStatuses.Contains(status))
                {
                    throw new ReplayFixtureFormatException(
                        relativePath,
                        $"Invalid runtime_exit status '{status}' at {context}. Expected 'success', 'error', or 'cancelled'.");
                }

                int? exitCode = null;
                if (obj.TryGetProperty("exitCode", out var codeProp) && codeProp.ValueKind != JsonValueKind.Null)
                {
                    if (codeProp.ValueKind != JsonValueKind.Number || !codeProp.TryGetInt32(out var code))
                    {
                        throw new ReplayFixtureFormatException(
                            relativePath,
                            $"Field 'exitCode' at {context} must be an integer.");
                    }

                    exitCode = code;
                }

                JsonElement? error = null;
                if (obj.TryGetProperty("error", out var errProp) && errProp.ValueKind != JsonValueKind.Null)
                {
                    error = errProp.Clone();
                }

                return new ReplayEntry(ReplayEntryType.RuntimeExit, label, null, null, status, exitCode, error);
            }
            default:
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Unknown entry type '{rawType}' at {context}. Expected 'expect_outbound', 'emit_inbound', or 'runtime_exit'.");
        }
    }

    private static IReadOnlyList<ReplayHttpExchange> ParseExchangesArray(JsonElement root, string relativePath)
    {
        if (!root.TryGetProperty("exchanges", out var prop) || prop.ValueKind != JsonValueKind.Array)
        {
            throw new ReplayFixtureFormatException(relativePath, "http_exchange fixture must define a non-empty 'exchanges' array.");
        }

        var exchanges = new List<ReplayHttpExchange>();
        var idx = 0;
        foreach (var item in prop.EnumerateArray())
        {
            var ctx = $"exchanges[{idx}]";
            var obj = RequireObject(item, relativePath, ctx);
            var label = RequireNonEmptyString(obj, "label", relativePath, ctx);
            var request = ParseHttpRequest(RequireProperty(obj, "request", relativePath, ctx), relativePath, $"{ctx}.request");
            var response = ParseHttpResponse(RequireProperty(obj, "response", relativePath, ctx), relativePath, $"{ctx}.response");
            exchanges.Add(new ReplayHttpExchange(label, request, response));
            idx++;
        }

        if (exchanges.Count == 0)
        {
            throw new ReplayFixtureFormatException(relativePath, "http_exchange fixture 'exchanges' array must not be empty.");
        }

        return exchanges;
    }

    private static IReadOnlyList<ReplayHttpProbeCase> ParseProbeCasesArray(JsonElement root, string relativePath)
    {
        if (!root.TryGetProperty("cases", out var prop) || prop.ValueKind != JsonValueKind.Array)
        {
            throw new ReplayFixtureFormatException(relativePath, "http_probe fixture must define a non-empty 'cases' array.");
        }

        var cases = new List<ReplayHttpProbeCase>();
        var seenNames = new HashSet<string>(StringComparer.Ordinal);
        var idx = 0;
        foreach (var item in prop.EnumerateArray())
        {
            var ctx = $"cases[{idx}]";
            var obj = RequireObject(item, relativePath, ctx);
            var name = RequireNonEmptyString(obj, "name", relativePath, ctx);
            if (!seenNames.Add(name))
            {
                throw new ReplayFixtureFormatException(relativePath, $"Duplicate probe case name '{name}' at {ctx}.");
            }

            var request = ParseHttpRequest(RequireProperty(obj, "request", relativePath, ctx), relativePath, $"{ctx}.request");
            var response = ParseHttpResponse(RequireProperty(obj, "response", relativePath, ctx), relativePath, $"{ctx}.response");
            var expected = RequireObject(RequireProperty(obj, "expected", relativePath, ctx), relativePath, $"{ctx}.expected").Clone();
            cases.Add(new ReplayHttpProbeCase(name, request, response, expected));
            idx++;
        }

        if (cases.Count == 0)
        {
            throw new ReplayFixtureFormatException(relativePath, "http_probe fixture 'cases' array must not be empty.");
        }

        return cases;
    }

    private static ReplayHttpRequest ParseHttpRequest(JsonElement element, string relativePath, string context)
    {
        var obj = RequireObject(element, relativePath, context);
        var method = RequireNonEmptyString(obj, "method", relativePath, context);
        if (!ValidHttpMethods.Contains(method))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Invalid HTTP method '{method}' at {context}.");
        }

        var path = RequireNonEmptyString(obj, "path", relativePath, context);
        if (!path.StartsWith('/'))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"HTTP request path '{path}' at {context} must start with '/'.");
        }

        var headers = ParseOptionalStringMap(obj, "headers", relativePath, context);
        var query = ParseOptionalStringMap(obj, "query", relativePath, context);
        JsonElement? body = obj.TryGetProperty("body", out var bodyProp) && bodyProp.ValueKind != JsonValueKind.Null
            ? bodyProp.Clone()
            : null;

        return new ReplayHttpRequest(method, path, headers, query, body);
    }

    private static ReplayHttpResponse ParseHttpResponse(JsonElement element, string relativePath, string context)
    {
        var obj = RequireObject(element, relativePath, context);
        var status = RequireInt(obj, "status", relativePath, context);
        if (status < 100 || status > 599)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"HTTP status {status} at {context} must be between 100 and 599.");
        }

        var contentType = OptionalNonEmptyString(obj, "contentType", relativePath, context);
        var headers = ParseOptionalStringMap(obj, "headers", relativePath, context);

        JsonElement? body = null;
        var hasBody = obj.TryGetProperty("body", out var bodyProp) && bodyProp.ValueKind != JsonValueKind.Null;
        if (hasBody)
        {
            body = bodyProp.Clone();
        }

        var sseFrames = new List<ReplaySseFrame>();
        var hasSse = obj.TryGetProperty("sseFrames", out var sseProp) && sseProp.ValueKind != JsonValueKind.Null;
        if (hasSse)
        {
            if (sseProp.ValueKind != JsonValueKind.Array)
            {
                throw new ReplayFixtureFormatException(relativePath, $"Field 'sseFrames' at {context} must be an array.");
            }

            var frameIdx = 0;
            foreach (var frameEl in sseProp.EnumerateArray())
            {
                var frameCtx = $"{context}.sseFrames[{frameIdx}]";
                var frameObj = RequireObject(frameEl, relativePath, frameCtx);
                var ev = OptionalNonEmptyString(frameObj, "event", relativePath, frameCtx);
                var id = OptionalNonEmptyString(frameObj, "id", relativePath, frameCtx);
                var data = RequireProperty(frameObj, "data", relativePath, frameCtx).Clone();
                sseFrames.Add(new ReplaySseFrame(ev, id, data));
                frameIdx++;
            }

            if (sseFrames.Count == 0)
            {
                throw new ReplayFixtureFormatException(relativePath, $"Field 'sseFrames' at {context} must not be empty.");
            }
        }

        if (!hasBody && !hasSse && status is not (204 or 304))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"HTTP response at {context} (status {status}) must define either 'body' or 'sseFrames'.");
        }

        return new ReplayHttpResponse(status, contentType, headers, body, sseFrames);
    }

    private static IReadOnlyDictionary<string, string> ParseOptionalStringMap(
        JsonElement obj,
        string propertyName,
        string relativePath,
        string context)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return EmptyStringMap;
        }

        if (prop.ValueKind != JsonValueKind.Object)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Field '{propertyName}' at {context} must be a JSON object of string values.");
        }

        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var kv in prop.EnumerateObject())
        {
            if (kv.Value.ValueKind != JsonValueKind.String)
            {
                throw new ReplayFixtureFormatException(
                    relativePath,
                    $"Field '{propertyName}.{kv.Name}' at {context} must be a string.");
            }

            result[kv.Name] = kv.Value.GetString()!;
        }

        return result;
    }

    private static JsonElement RequireObject(JsonElement element, string relativePath, string context) =>
        element.ValueKind == JsonValueKind.Object
            ? element
            : throw new ReplayFixtureFormatException(relativePath, $"Expected JSON object at {context}, found {element.ValueKind}.");

    private static JsonElement RequireProperty(JsonElement obj, string propertyName, string relativePath, string context) =>
        obj.TryGetProperty(propertyName, out var value)
            ? value
            : throw new ReplayFixtureFormatException(relativePath, $"Missing required property '{propertyName}' at {context}.");

    private static string RequireNonEmptyString(JsonElement obj, string propertyName, string relativePath, string context)
    {
        var prop = RequireProperty(obj, propertyName, relativePath, context);
        if (prop.ValueKind != JsonValueKind.String)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Property '{propertyName}' at {context} must be a string.");
        }

        var value = prop.GetString();
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Property '{propertyName}' at {context} must not be empty or whitespace.");
        }

        return value;
    }

    private static string? OptionalNonEmptyString(JsonElement obj, string propertyName, string relativePath, string context)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind != JsonValueKind.String)
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Property '{propertyName}' at {context} must be a string.");
        }

        var value = prop.GetString();
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Property '{propertyName}' at {context} must not be empty or whitespace when present.");
        }

        return value;
    }

    private static int RequireInt(JsonElement obj, string propertyName, string relativePath, string context)
    {
        var prop = RequireProperty(obj, propertyName, relativePath, context);
        if (prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt32(out var value))
        {
            throw new ReplayFixtureFormatException(
                relativePath,
                $"Property '{propertyName}' at {context} must be an integer.");
        }

        return value;
    }
}
