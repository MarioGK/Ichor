using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Policy.Engine;
using Noe.Primitives;
using Tomlyn;
using Tomlyn.Model;
using Tomlyn.Parsing;
using Tomlyn.Serialization;

namespace Noe.Policy.Parsing;

/// <summary>
/// Strict, fail-closed parser for <c>.noe/policy.toml</c> (schema v2, plan §24.2).
/// Enforces Astra H20: repository configs can NEVER clear default protected paths via <c>allow_empty = true</c>.
/// </summary>
public static class PolicyTomlParser
{
    public const int SupportedSchemaVersion = 2;
    public const int MaxPolicyFileBytes = 256 * 1024;
    public const string PolicyFilePath = ".noe/policy.toml";

    private static readonly HashSet<string> AllowedMergeMethods = new(StringComparer.Ordinal)
    {
        "squash",
        "merge",
        "rebase",
    };

    private static readonly HashSet<string> AllowedRootKeys = new(StringComparer.Ordinal)
    {
        "schema",
        "merge",
        "checks",
        "trust",
        "handlers",
        "agents",
    };

    /// <summary>
    /// Safe fail-closed defaults used when <c>.noe/policy.toml</c> is absent on the trusted base revision.
    /// <c>auto_merge = false</c> and empty <c>required_checks</c> refuse autonomous merging.
    /// </summary>
    public static ParsedPolicyDocument CreateFailClosedDefaults() =>
        new(
            Schema: SupportedSchemaVersion,
            IsFromFile: false,
            HasEmptyProtectedPathsDeclaration: false,
            Merge: new MergePolicy(
                AutoMerge: false,
                Method: "squash",
                PreferMergeQueue: true,
                RequireStrictUpToDate: true,
                MaxUpdateAttempts: 3,
                RequiredChecks: [],
                ExternalChecks: []),
            ProtectedPaths: ProtectedPathEvaluator.DefaultPatterns,
            Checks: new Dictionary<string, CheckDefinition>(StringComparer.Ordinal),
            TrustGroup: TrustGroup.Private,
            Handlers: new HandlersPolicy(
                AutoEnableWithinGranted: false,
                GrantedCapabilities: [],
                OutboundAllowlist: []),
            Agents: new AgentsPolicy(
                ReviewAngles: [],
                MaxReturns: new Dictionary<string, int>(StringComparer.Ordinal)));

    /// <summary>
    /// Parses a <c>.noe/policy.toml</c> document strictly and fail-closed.
    /// Rejects malformed TOML, duplicate tables/keys, unknown schema versions, and repo-supplied <c>allow_empty = true</c>.
    /// </summary>
    public static ParsedPolicyDocument Parse(string tomlText)
    {
        ArgumentNullException.ThrowIfNull(tomlText);

        if (Encoding.UTF8.GetByteCount(tomlText) > MaxPolicyFileBytes)
        {
            throw new PolicyParseException(
                $"Policy file exceeds maximum allowed size of {MaxPolicyFileBytes} bytes.");
        }

        if (string.IsNullOrWhiteSpace(tomlText))
        {
            throw new PolicyParseException("Policy file is empty; expected schema = 2.");
        }

        TomlTable root;
        try
        {
            // Refuse duplicate tables or ambiguous syntax that a permissive parser would silently merge.
            SyntaxParser.ParseStrict(tomlText);
            root = TomlSerializer.Deserialize<TomlTable>(tomlText)
                ?? throw new PolicyParseException("Policy file did not deserialize to a TOML table.");
        }
        catch (PolicyParseException)
        {
            throw;
        }
        catch (Exception ex) when (ex is TomlException or InvalidOperationException or FormatException or ArgumentException)
        {
            throw new PolicyParseException($"Malformed TOML in {PolicyFilePath}: {ex.Message}", ex);
        }

        foreach (var key in root.Keys)
        {
            if (!AllowedRootKeys.Contains(key))
            {
                throw new PolicyParseException($"Unknown top-level policy section '{key}'.");
            }
        }

        var schema = ReadRequiredInt(root, "schema");
        if (schema != SupportedSchemaVersion)
        {
            throw new PolicyParseException(
                $"Unsupported policy schema version '{schema}'. Only schema = {SupportedSchemaVersion} is accepted.");
        }

        var (merge, protectedPaths, hasEmptyProtectedPaths) = ParseMergeSection(root);
        var checks = ParseChecksSection(root);
        var trustGroup = ParseTrustSection(root);
        var handlers = ParseHandlersSection(root);
        var agents = ParseAgentsSection(root);

        return new ParsedPolicyDocument(
            Schema: schema,
            IsFromFile: true,
            HasEmptyProtectedPathsDeclaration: hasEmptyProtectedPaths,
            Merge: merge,
            ProtectedPaths: protectedPaths,
            Checks: checks,
            TrustGroup: trustGroup,
            Handlers: handlers,
            Agents: agents);
    }

    /// <summary>
    /// Computes a deterministic SHA-256 digest over the canonicalized effective policy and admin overlay.
    /// </summary>
    public static Sha256Digest ComputeDigest(
        ParsedPolicyDocument document,
        AdminPolicyOverride adminOverride,
        MergePolicy effectiveMerge,
        IReadOnlyList<string> effectiveProtectedPaths,
        TrustGroup effectiveTrustGroup,
        IReadOnlyDictionary<HandlerId, IReadOnlyList<Capability>> effectiveHandlerGrants,
        IReadOnlyList<OutboundDestination> effectiveOutboundAllowlist)
    {
        ArgumentNullException.ThrowIfNull(document);
        ArgumentNullException.ThrowIfNull(adminOverride);
        ArgumentNullException.ThrowIfNull(effectiveMerge);
        ArgumentNullException.ThrowIfNull(effectiveProtectedPaths);
        ArgumentNullException.ThrowIfNull(effectiveHandlerGrants);
        ArgumentNullException.ThrowIfNull(effectiveOutboundAllowlist);

        var sb = new StringBuilder(1024);
        AppendField(sb, "schema", document.Schema.ToString(CultureInfo.InvariantCulture));
        AppendField(sb, "is_from_file", document.IsFromFile ? "true" : "false");
        AppendField(sb, "admin_version", adminOverride.Version.ToString(CultureInfo.InvariantCulture));
        AppendField(sb, "admin_allow_empty", adminOverride.AllowEmptyProtectedPaths ? "true" : "false");
        AppendField(sb, "admin_auto_merge_frozen", adminOverride.AutoMergeFrozen ? "true" : "false");

        AppendField(sb, "trust_group", effectiveTrustGroup.ToString());
        AppendField(sb, "merge.auto_merge", effectiveMerge.AutoMerge ? "true" : "false");
        AppendField(sb, "merge.method", effectiveMerge.Method);
        AppendField(sb, "merge.prefer_merge_queue", effectiveMerge.PreferMergeQueue ? "true" : "false");
        AppendField(sb, "merge.require_strict_up_to_date", effectiveMerge.RequireStrictUpToDate ? "true" : "false");
        AppendField(sb, "merge.max_update_attempts", effectiveMerge.MaxUpdateAttempts.ToString(CultureInfo.InvariantCulture));

        AppendSortedList(sb, "merge.required_checks", effectiveMerge.RequiredChecks);
        AppendSortedList(
            sb,
            "merge.external_checks",
            effectiveMerge.ExternalChecks.Select(ec => $"{ec.App}\0{ec.Name}"));
        AppendSortedList(sb, "merge.protected_paths", effectiveProtectedPaths);

        foreach (var check in document.Checks.Values.OrderBy(c => c.Name, StringComparer.Ordinal))
        {
            AppendField(sb, $"checks.{check.Name}.timeout", check.TimeoutMinutes?.ToString(CultureInfo.InvariantCulture) ?? "none");
            AppendField(sb, $"checks.{check.Name}.command", JsonSerializer.Serialize(check.Command));
        }

        AppendField(sb, "handlers.auto_enable_within_granted", document.Handlers.AutoEnableWithinGranted ? "true" : "false");
        AppendSortedList(sb, "handlers.granted_capabilities", document.Handlers.GrantedCapabilities);

        foreach (var (handlerId, caps) in effectiveHandlerGrants.OrderBy(kv => kv.Key.Value, StringComparer.Ordinal))
        {
            AppendSortedList(
                sb,
                $"admin.handler_grants.{handlerId.Value}",
                caps.Select(FormatCapability));
        }

        AppendSortedList(
            sb,
            "handlers.outbound_allowlist",
            effectiveOutboundAllowlist.Select(d => $"{d.AllowlistId}\0{d.Scheme}\0{d.Host}\0{d.Port}"));

        AppendSortedList(sb, "agents.review_angles", document.Agents.ReviewAngles);
        foreach (var (route, max) in document.Agents.MaxReturns.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            AppendField(sb, $"agents.max_returns.{route}", max.ToString(CultureInfo.InvariantCulture));
        }

        return Sha256Digest.Compute(sb.ToString());
    }

    public static Capability ParseCapability(string raw)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(raw);
        var trimmed = raw.Trim();
        var colon = trimmed.IndexOf(':', StringComparison.Ordinal);
        return colon < 0
            ? new Capability(trimmed)
            : new Capability(trimmed[..colon], trimmed[(colon + 1)..]);
    }

    public static string FormatCapability(Capability capability)
    {
        ArgumentNullException.ThrowIfNull(capability);
        return string.IsNullOrEmpty(capability.Qualifier)
            ? capability.Name
            : $"{capability.Name}:{capability.Qualifier}";
    }

    private static (MergePolicy Merge, IReadOnlyList<string> ProtectedPaths, bool HasEmptyDeclaration) ParseMergeSection(TomlTable root)
    {
        if (!TryGetTable(root, "merge", out var mergeTable))
        {
            return (
                new MergePolicy(
                    AutoMerge: false,
                    Method: "squash",
                    PreferMergeQueue: true,
                    RequireStrictUpToDate: true,
                    MaxUpdateAttempts: 3,
                    RequiredChecks: [],
                    ExternalChecks: []),
                ProtectedPathEvaluator.DefaultPatterns,
                false);
        }

        var autoMerge = ReadOptionalBool(mergeTable, "auto_merge", defaultValue: false);
        var method = ReadOptionalString(mergeTable, "method", defaultValue: "squash");
        if (!AllowedMergeMethods.Contains(method))
        {
            throw new PolicyParseException(
                $"Invalid merge.method '{method}'. Allowed values: squash, merge, rebase.");
        }

        var preferMergeQueue = ReadOptionalBool(mergeTable, "prefer_merge_queue", defaultValue: true);
        var requireStrictUpToDate = ReadOptionalBool(mergeTable, "require_strict_up_to_date", defaultValue: true);
        var maxUpdateAttempts = ReadOptionalInt(mergeTable, "max_update_attempts", defaultValue: 3);
        if (maxUpdateAttempts is < 0 or > 20)
        {
            throw new PolicyParseException(
                $"merge.max_update_attempts must be between 0 and 20 (got {maxUpdateAttempts}).");
        }

        var requiredChecks = ReadOptionalStringArray(mergeTable, "required_checks");
        var externalChecks = ParseExternalChecks(mergeTable);

        // Also guard against allow_empty placed directly under [merge].
        RejectRepoAllowEmpty(mergeTable, "merge");

        IReadOnlyList<string> protectedPaths = ProtectedPathEvaluator.DefaultPatterns;
        var hasEmptyDeclaration = false;

        if (TryGetTable(mergeTable, "protected_paths", out var protectedTable))
        {
            RejectRepoAllowEmpty(protectedTable, "merge.protected_paths");

            var hasPathsKey = protectedTable.ContainsKey("paths");
            var rawPaths = ReadOptionalStringArray(protectedTable, "paths");
            hasEmptyDeclaration = hasPathsKey && rawPaths.Count == 0;

            // Repository configs always preserve defaults (adminAllowEmpty: false, isFromRepositoryConfig: true).
            protectedPaths = ProtectedPathEvaluator.Create(
                rawPaths,
                adminAllowEmpty: false,
                isFromRepositoryConfig: true).EffectivePatterns;
        }

        return (
            new MergePolicy(
                AutoMerge: autoMerge,
                Method: method,
                PreferMergeQueue: preferMergeQueue,
                RequireStrictUpToDate: requireStrictUpToDate,
                MaxUpdateAttempts: maxUpdateAttempts,
                RequiredChecks: requiredChecks,
                ExternalChecks: externalChecks),
            protectedPaths,
            hasEmptyDeclaration);
    }

    private static void RejectRepoAllowEmpty(TomlTable table, string sectionName)
    {
        if (!table.TryGetValue("allow_empty", out var raw))
        {
            return;
        }

        if (raw is not bool allowEmpty)
        {
            throw new PolicyParseException(
                $"[{sectionName}].allow_empty is forbidden in repository policy files.");
        }

        if (allowEmpty)
        {
            throw new PolicyParseException(
                $"[{sectionName}].allow_empty = true is forbidden in repository policy files (Astra H20). " +
                "Only administrative policy overrides may permit empty protected paths.");
        }
    }

    private static List<ExternalCheck> ParseExternalChecks(TomlTable mergeTable)
    {
        var result = new List<ExternalCheck>();
        if (!mergeTable.TryGetValue("external_checks", out var raw))
        {
            return result;
        }

        if (raw is not TomlTableArray tableArray)
        {
            if (raw is TomlArray array)
            {
                foreach (var item in array)
                {
                    if (item is not TomlTable entry)
                    {
                        throw new PolicyParseException("Each merge.external_checks entry must be a table with 'name' and 'app'.");
                    }

                    result.Add(ParseExternalCheckEntry(entry));
                }

                return result;
            }

            throw new PolicyParseException("merge.external_checks must be an array of tables.");
        }

        foreach (var entry in tableArray)
        {
            result.Add(ParseExternalCheckEntry(entry));
        }

        return result;
    }

    private static ExternalCheck ParseExternalCheckEntry(TomlTable entry)
    {
        var name = ReadRequiredString(entry, "name", "merge.external_checks");
        var app = ReadRequiredString(entry, "app", "merge.external_checks");
        return new ExternalCheck(name, app);
    }

    private static Dictionary<string, CheckDefinition> ParseChecksSection(TomlTable root)
    {
        var checks = new Dictionary<string, CheckDefinition>(StringComparer.Ordinal);
        if (!TryGetTable(root, "checks", out var checksTable))
        {
            return checks;
        }

        foreach (var (name, value) in checksTable)
        {
            if (string.IsNullOrWhiteSpace(name))
            {
                throw new PolicyParseException("Check name must not be empty.");
            }

            if (value is not TomlTable checkTable)
            {
                throw new PolicyParseException($"[checks.{name}] must be a table.");
            }

            var command = ReadOptionalStringArray(checkTable, "command");
            if (command.Count == 0)
            {
                throw new PolicyParseException($"[checks.{name}].command must be a non-empty string array.");
            }

            int? timeoutMinutes = null;
            if (checkTable.ContainsKey("timeout_minutes"))
            {
                var parsedTimeout = ReadOptionalInt(checkTable, "timeout_minutes", defaultValue: 0);
                if (parsedTimeout <= 0)
                {
                    throw new PolicyParseException($"[checks.{name}].timeout_minutes must be positive.");
                }

                timeoutMinutes = parsedTimeout;
            }

            checks[name] = new CheckDefinition(name, command, timeoutMinutes);
        }

        return checks;
    }

    private static TrustGroup ParseTrustSection(TomlTable root)
    {
        if (!TryGetTable(root, "trust", out var trustTable))
        {
            return TrustGroup.Private;
        }

        var group = ReadOptionalString(trustTable, "group", defaultValue: "private");
        return group.ToLowerInvariant() switch
        {
            "private" => TrustGroup.Private,
            "public" => TrustGroup.Public,
            "sensitive" => TrustGroup.Sensitive,
            _ => throw new PolicyParseException(
                $"Invalid trust.group '{group}'. Allowed values: private, public, sensitive."),
        };
    }

    private static HandlersPolicy ParseHandlersSection(TomlTable root)
    {
        if (!TryGetTable(root, "handlers", out var handlersTable))
        {
            return new HandlersPolicy(false, [], []);
        }

        var autoEnable = ReadOptionalBool(handlersTable, "auto_enable_within_granted", defaultValue: false);
        var grantedCapabilities = ReadOptionalStringArray(handlersTable, "granted_capabilities");
        var outbound = ParseOutboundAllowlist(handlersTable);

        return new HandlersPolicy(autoEnable, grantedCapabilities, outbound);
    }

    private static List<OutboundDestination> ParseOutboundAllowlist(TomlTable handlersTable)
    {
        var result = new List<OutboundDestination>();
        if (!handlersTable.TryGetValue("outbound_allowlist", out var raw))
        {
            return result;
        }

        if (raw is TomlTableArray tableArray)
        {
            foreach (var entry in tableArray)
            {
                result.Add(ParseOutboundEntry(entry));
            }

            return result;
        }

        if (raw is TomlArray array)
        {
            foreach (var item in array)
            {
                if (item is not TomlTable entry)
                {
                    throw new PolicyParseException("Each handlers.outbound_allowlist entry must be a table with 'id' and 'url'.");
                }

                result.Add(ParseOutboundEntry(entry));
            }

            return result;
        }

        throw new PolicyParseException("handlers.outbound_allowlist must be an array of tables.");
    }

    private static OutboundDestination ParseOutboundEntry(TomlTable entry)
    {
        var id = ReadRequiredString(entry, "id", "handlers.outbound_allowlist");
        var rawUrl = ReadRequiredString(entry, "url", "handlers.outbound_allowlist");

        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri))
        {
            throw new PolicyParseException($"Invalid URL '{rawUrl}' in handlers.outbound_allowlist entry '{id}'.");
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            throw new PolicyParseException(
                $"Disallowed scheme '{uri.Scheme}' in handlers.outbound_allowlist entry '{id}'. Only http and https are allowed.");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            throw new PolicyParseException(
                $"Userinfo is forbidden in handlers.outbound_allowlist entry '{id}'.");
        }

        if (uri.Host.Contains('*', StringComparison.Ordinal))
        {
            throw new PolicyParseException(
                $"Wildcard host '{uri.Host}' is forbidden in handlers.outbound_allowlist entry '{id}'.");
        }

        // Validate host via P01-core SsrfAllowlistEntry rules.
        var validated = new SsrfAllowlistEntry(
            uri.Host,
            port: uri.Port,
            requireHttps: string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase));

        return new OutboundDestination(
            id,
            uri.Scheme.ToLowerInvariant(),
            validated.Hostname,
            uri.Port);
    }

    private static AgentsPolicy ParseAgentsSection(TomlTable root)
    {
        if (!TryGetTable(root, "agents", out var agentsTable))
        {
            return new AgentsPolicy([], new Dictionary<string, int>(StringComparer.Ordinal));
        }

        var reviewAngles = ReadOptionalStringArray(agentsTable, "review_angles");
        var maxReturns = new Dictionary<string, int>(StringComparer.Ordinal);

        if (TryGetTable(agentsTable, "max_returns", out var maxReturnsTable))
        {
            foreach (var (key, value) in maxReturnsTable)
            {
                var count = ConvertToInt(value, $"agents.max_returns.{key}");
                if (count < 0)
                {
                    throw new PolicyParseException($"agents.max_returns.{key} must be non-negative.");
                }

                maxReturns[key] = count;
            }
        }

        return new AgentsPolicy(reviewAngles, maxReturns);
    }

    private static bool TryGetTable(TomlTable parent, string key, out TomlTable table)
    {
        if (!parent.TryGetValue(key, out var raw))
        {
            table = default!;
            return false;
        }

        if (raw is not TomlTable t)
        {
            throw new PolicyParseException($"Policy section '{key}' must be a TOML table.");
        }

        table = t;
        return true;
    }

    private static int ReadRequiredInt(TomlTable table, string key)
    {
        if (!table.TryGetValue(key, out var raw))
        {
            throw new PolicyParseException($"Missing required policy field '{key}'.");
        }

        return ConvertToInt(raw, key);
    }

    private static int ReadOptionalInt(TomlTable table, string key, int defaultValue) =>
        table.TryGetValue(key, out var raw) ? ConvertToInt(raw, key) : defaultValue;

    private static int ConvertToInt(object? raw, string key)
    {
        return raw switch
        {
            long l when l is >= int.MinValue and <= int.MaxValue => (int)l,
            int i => i,
            _ => throw new PolicyParseException($"Policy field '{key}' must be an integer."),
        };
    }

    private static bool ReadOptionalBool(TomlTable table, string key, bool defaultValue)
    {
        if (!table.TryGetValue(key, out var raw))
        {
            return defaultValue;
        }

        return raw is bool b
            ? b
            : throw new PolicyParseException($"Policy field '{key}' must be a boolean.");
    }

    private static string ReadRequiredString(TomlTable table, string key, string context)
    {
        if (!table.TryGetValue(key, out var raw) || raw is not string s || string.IsNullOrWhiteSpace(s))
        {
            throw new PolicyParseException($"Policy field '{context}.{key}' must be a non-empty string.");
        }

        return s.Trim();
    }

    private static string ReadOptionalString(TomlTable table, string key, string defaultValue)
    {
        if (!table.TryGetValue(key, out var raw))
        {
            return defaultValue;
        }

        if (raw is not string s || string.IsNullOrWhiteSpace(s))
        {
            throw new PolicyParseException($"Policy field '{key}' must be a non-empty string.");
        }

        return s.Trim();
    }

    private static List<string> ReadOptionalStringArray(TomlTable table, string key)
    {
        var result = new List<string>();
        if (!table.TryGetValue(key, out var raw))
        {
            return result;
        }

        if (raw is not TomlArray array)
        {
            throw new PolicyParseException($"Policy field '{key}' must be an array of strings.");
        }

        foreach (var item in array)
        {
            if (item is not string s)
            {
                throw new PolicyParseException($"Policy field '{key}' must contain only strings.");
            }

            if (string.IsNullOrWhiteSpace(s))
            {
                throw new PolicyParseException($"Policy field '{key}' must not contain empty strings.");
            }

            result.Add(s.Trim());
        }

        return result;
    }

    private static void AppendField(StringBuilder sb, string key, string value)
    {
        sb.Append(key);
        sb.Append('=');
        sb.Append(JsonSerializer.Serialize(value));
        sb.Append('\n');
    }

    private static void AppendSortedList(StringBuilder sb, string key, IEnumerable<string> values)
    {
        var sorted = values.OrderBy(v => v, StringComparer.Ordinal).ToArray();
        sb.Append(key);
        sb.Append('=');
        sb.Append(JsonSerializer.Serialize(sorted));
        sb.Append('\n');
    }
}
