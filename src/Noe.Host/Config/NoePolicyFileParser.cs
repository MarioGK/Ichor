using System.Text.RegularExpressions;

namespace Noe.Host.Config;

/// <summary>
/// Parses <c>.noe/policy.toml</c> strictly: unknown keys, wrong types and admin-only settings are errors.
/// Repository text is untrusted, so nothing in it can weaken the admin policy (e.g. <c>allow_empty</c>).
/// </summary>
public static partial class NoePolicyFileParser
{
    public const string DefaultSourceName = ".noe/policy.toml";

    /// <summary>Keys only an owner may set, in node admin settings. Rejected wherever they appear in a repository file.</summary>
    public static readonly IReadOnlySet<string> AdminOnlyKeys = new HashSet<string>(StringComparer.Ordinal) { "allow_empty" };

    private static readonly HashSet<string> CapabilityRoots = new(StringComparer.Ordinal)
    {
        "dispatch", "gates", "merge", "github", "bot", "drive", "emit", "http", "secret", "sandbox", "events", "notes",
    };

    public static NoePolicyParseResult Parse(string toml, string sourceName = DefaultSourceName)
    {
        ArgumentNullException.ThrowIfNull(toml);
        var errors = new List<NoeConfigError>();
        var root = TomlSection.ParseRoot(toml, sourceName, errors);
        if (root is null)
        {
            return new NoePolicyParseResult(null, errors);
        }

        var policy = new NoePolicyFile();
        ForbidAdminOnly(root);

        if (!root.Has("schema"))
        {
            root.Error("schema", $"is required; this version reads schema = {NoePolicyFile.SupportedSchema}.");
        }

        policy.Schema = root.Int("schema", policy.Schema);
        if (policy.Schema != NoePolicyFile.SupportedSchema)
        {
            root.Error("schema", $"{policy.Schema} is not supported; expected {NoePolicyFile.SupportedSchema}.");
        }

        if (root.Table("merge") is { } merge)
        {
            BindMerge(merge, policy.Merge);
        }

        if (root.Table("checks") is { } checks)
        {
            foreach (var (name, check) in checks.NamedTables())
            {
                ForbidAdminOnly(check);
                if (!CheckNameRegex().IsMatch(name))
                {
                    checks.Error(name, $"'{name}' is not a valid check name; use lowercase letters, digits, '-' or '_'.");
                }

                var c = new NoePolicyCheck();
                c.Command = check.StringList("command", c.Command);
                c.TimeoutMinutes = check.Int("timeout_minutes", c.TimeoutMinutes);
                if (c.Command.Count == 0)
                {
                    check.Error("command", "is required: a non-empty argument vector, e.g. [\"dotnet\", \"test\"].");
                }
                else if (string.IsNullOrWhiteSpace(c.Command[0]) || c.Command[0].StartsWith('-'))
                {
                    check.Error("command", $"'{c.Command[0]}' is not a program name.");
                }

                if (c.TimeoutMinutes is < 1 or > 240)
                {
                    check.Error("timeout_minutes", $"{c.TimeoutMinutes} is out of range; expected 1-240.");
                }

                check.Complete();
                policy.Checks[name] = c;
            }
        }

        if (root.Table("trust") is { } trust)
        {
            ForbidAdminOnly(trust);
            policy.TrustGroup = trust.Enum("group", policy.TrustGroup, NoeTomlNames.TrustGroup);
            trust.Complete();
        }

        if (root.Table("handlers") is { } handlers)
        {
            BindHandlers(handlers, policy.Handlers);
        }

        if (root.Table("agents") is { } agents)
        {
            ForbidAdminOnly(agents);
            var a = policy.Agents;
            a.ReviewAngles = agents.StringList("review_angles", a.ReviewAngles);
            if (agents.Table("max_returns") is { } maxReturns)
            {
                foreach (var (edge, value) in maxReturns.NamedIntegers())
                {
                    if (!EdgeRegex().IsMatch(edge))
                    {
                        maxReturns.Error(edge, $"'{edge}' is not an edge; expected \"from->to\", e.g. \"review->coding\".");
                    }
                    else if (value is < 0 or > 10)
                    {
                        maxReturns.Error(edge, $"{value} is out of range; expected 0-10.");
                    }
                    else
                    {
                        a.MaxReturns[edge] = (int)value;
                    }
                }
            }

            agents.Complete();
        }

        root.Complete();

        foreach (var required in policy.Merge.RequiredChecks.Where(name => !policy.Checks.ContainsKey(name)))
        {
            errors.Add(new NoeConfigError(sourceName, "merge.required_checks", $"'{required}' has no [checks.{required}] definition."));
        }

        return errors.Count == 0 ? new NoePolicyParseResult(policy, errors) : new NoePolicyParseResult(null, errors);
    }

    private static void BindMerge(TomlSection merge, NoePolicyMerge m)
    {
        ForbidAdminOnly(merge);
        m.AutoMerge = merge.Bool("auto_merge", m.AutoMerge);
        m.Method = merge.Enum("method", m.Method, NoeTomlNames.MergeMethod);
        m.PreferMergeQueue = merge.Bool("prefer_merge_queue", m.PreferMergeQueue);
        m.RequireStrictUpToDate = merge.Bool("require_strict_up_to_date", m.RequireStrictUpToDate);
        m.MaxUpdateAttempts = merge.Int("max_update_attempts", m.MaxUpdateAttempts);
        if (m.MaxUpdateAttempts is < 0 or > 20)
        {
            merge.Error("max_update_attempts", $"{m.MaxUpdateAttempts} is out of range; expected 0-20.");
        }

        m.RequiredChecks = merge.StringList("required_checks", m.RequiredChecks);

        foreach (var external in merge.TableArray("external_checks"))
        {
            var name = external.String("name", string.Empty);
            var app = external.String("app", string.Empty);
            if (name.Length == 0)
            {
                external.Error("name", "is required.");
            }

            if (app.Length == 0)
            {
                external.Error("app", "is required: a check is identified by its name and its expected source app.");
            }

            external.Complete();
            m.ExternalChecks.Add(new NoePolicyExternalCheck(name, app));
        }

        if (merge.Table("protected_paths") is { } protectedPaths)
        {
            ForbidAdminOnly(protectedPaths);
            m.ProtectedPaths = protectedPaths.StringList("paths", m.ProtectedPaths);
            NoeConfigValidator.ValidateGlobs("paths", m.ProtectedPaths, protectedPaths.Error);
            protectedPaths.Complete();
        }

        merge.Complete();
    }

    private static void BindHandlers(TomlSection handlers, NoePolicyHandlers h)
    {
        ForbidAdminOnly(handlers);
        h.AutoEnableWithinGranted = handlers.Bool("auto_enable_within_granted", h.AutoEnableWithinGranted);
        h.GrantedCapabilities = handlers.StringList("granted_capabilities", h.GrantedCapabilities);
        for (var i = 0; i < h.GrantedCapabilities.Count; i++)
        {
            if (CapabilityError(h.GrantedCapabilities[i]) is { } error)
            {
                handlers.Error($"granted_capabilities[{i}]", error);
            }
        }

        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var target in handlers.TableArray("outbound_allowlist"))
        {
            var id = target.String("id", string.Empty);
            var url = target.String("url", string.Empty);
            if (!CheckNameRegex().IsMatch(id))
            {
                target.Error("id", $"'{id}' is not a valid id; use lowercase letters, digits, '-' or '_'.");
            }
            else if (!ids.Add(id))
            {
                target.Error("id", $"duplicate id '{id}'.");
            }

            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps || !string.IsNullOrEmpty(uri.UserInfo))
            {
                target.Error("url", $"'{url}' must be an absolute https URL without credentials.");
            }

            target.Complete();
            h.OutboundAllowlist.Add(new NoePolicyOutboundTarget(id, url));
        }

        handlers.Complete();
    }

    private static string? CapabilityError(string capability)
    {
        if (!CapabilityRegex().IsMatch(capability))
        {
            return $"'{capability}' is not a capability; expected e.g. \"gates.run\", \"dispatch:coding\" or \"emit:custom.*\".";
        }

        var rootEnd = capability.AsSpan().IndexOfAny('.', ':');
        var root = rootEnd < 0 ? capability : capability[..rootEnd];
        if (!CapabilityRoots.Contains(root))
        {
            return $"'{capability}' has unknown capability root '{root}'.";
        }

        if (root == "emit" && !capability.StartsWith("emit:custom.", StringComparison.Ordinal))
        {
            return $"'{capability}': scripts may emit only custom.* events.";
        }

        return null;
    }

    private static void ForbidAdminOnly(TomlSection section)
    {
        foreach (var key in AdminOnlyKeys)
        {
            section.Forbid(key, $"{key} is an admin-only setting and is never accepted from the repository; an owner sets it in noe.toml [policy].");
        }
    }

    [GeneratedRegex("^[a-z0-9][a-z0-9_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex CheckNameRegex();

    [GeneratedRegex("^[a-z]+->[a-z]+$", RegexOptions.CultureInvariant)]
    private static partial Regex EdgeRegex();

    [GeneratedRegex(@"^[a-z][a-zA-Z]*(\.[a-zA-Z*]+)*(:[A-Za-z0-9*{}|/._-]+)?$", RegexOptions.CultureInvariant)]
    private static partial Regex CapabilityRegex();
}
