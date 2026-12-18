using System.Collections.Immutable;
using XenoAtom.Glob;

namespace Noe.Policy.Engine;

/// <summary>
/// A single path matched against a protected path pattern or flagged for traversal escape.
/// </summary>
public sealed record ProtectedPathMatch(
    string OriginalPath,
    string NormalizedPath,
    string MatchedPattern);

/// <summary>
/// Result of evaluating one or more changed repository paths against the active protected-path set.
/// </summary>
public sealed record ProtectedPathEvaluation(
    bool RequiresOwnerApproval,
    bool HasTraversalEscape,
    bool UsedDefaultFallback,
    ImmutableArray<ProtectedPathMatch> Matches);

/// <summary>
/// Evaluates repository-relative paths against the protected-path glob set using XenoAtom.Glob (Astra H20).
/// </summary>
public sealed class ProtectedPathEvaluator
{
    public const string TraversalEscapePattern = "<traversal-escape>";

    public static readonly ImmutableArray<string> DefaultPatterns =
    [
        ".github/workflows/**",
        ".github/actions/**",
        ".noe/policy.toml",
        ".noe/events/**",
        ".noe/agents/**",
        ".noe/skills/**",
        "deploy/**",
        "docker/**",
    ];

    private readonly ImmutableArray<CompiledPattern> _compiledPatterns;

    public ImmutableArray<string> EffectivePatterns { get; }
    public bool UsedDefaultFallback { get; }
    public bool IsEmpty => EffectivePatterns.IsEmpty;

    public static ProtectedPathEvaluator Default { get; } = new(DefaultPatterns, usedDefaultFallback: false);

    private ProtectedPathEvaluator(ImmutableArray<string> patterns, bool usedDefaultFallback)
    {
        EffectivePatterns = patterns;
        UsedDefaultFallback = usedDefaultFallback;
        _compiledPatterns = patterns
            .Select(p => new CompiledPattern(p, GlobPattern.Parse(p.ToLowerInvariant())))
            .ToImmutableArray();
    }

    /// <summary>
    /// Creates an evaluator from configured patterns.
    /// An empty protected-path set is ONLY honored when <paramref name="adminAllowEmpty"/> is <c>true</c>
    /// and <paramref name="isFromRepositoryConfig"/> is <c>false</c>.
    /// Repository-supplied configs can add protected paths but can never remove defaults.
    /// </summary>
    public static ProtectedPathEvaluator Create(
        IEnumerable<string>? configuredPatterns,
        bool adminAllowEmpty = false,
        bool isFromRepositoryConfig = false)
    {
        var normalized = configuredPatterns?
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Select(NormalizePattern)
            .Where(p => p.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToImmutableArray() ?? [];

        if (normalized.IsEmpty)
        {
            if (adminAllowEmpty && !isFromRepositoryConfig)
            {
                return new ProtectedPathEvaluator([], usedDefaultFallback: false);
            }

            return new ProtectedPathEvaluator(DefaultPatterns, usedDefaultFallback: true);
        }

        if (isFromRepositoryConfig)
        {
            var merged = DefaultPatterns
                .Concat(normalized)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToImmutableArray();
            return new ProtectedPathEvaluator(merged, usedDefaultFallback: false);
        }

        return new ProtectedPathEvaluator(normalized, usedDefaultFallback: false);
    }

    /// <summary>
    /// Evaluates a single path and reports whether it is protected and which pattern matched.
    /// </summary>
    public bool IsProtected(string path, out string? matchedPattern)
    {
        ArgumentNullException.ThrowIfNull(path);

        var match = EvaluateSingle(path, out _);
        if (match is not null)
        {
            matchedPattern = match.MatchedPattern;
            return true;
        }

        matchedPattern = null;
        return false;
    }

    /// <summary>
    /// Evaluates a batch of changed paths and returns all matched paths with their matching pattern.
    /// </summary>
    public ProtectedPathEvaluation Evaluate(IEnumerable<string> changedPaths)
    {
        ArgumentNullException.ThrowIfNull(changedPaths);

        var matches = ImmutableArray.CreateBuilder<ProtectedPathMatch>();
        var hasTraversalEscape = false;

        foreach (var path in changedPaths)
        {
            if (path is null)
            {
                continue;
            }

            var match = EvaluateSingle(path, out var escaped);
            if (escaped)
            {
                hasTraversalEscape = true;
            }

            if (match is not null)
            {
                matches.Add(match);
            }
        }

        return new ProtectedPathEvaluation(
            RequiresOwnerApproval: matches.Count > 0 || hasTraversalEscape,
            HasTraversalEscape: hasTraversalEscape,
            UsedDefaultFallback: UsedDefaultFallback,
            Matches: matches.ToImmutable());
    }

    /// <summary>
    /// Normalizes a repository-relative path to forward slashes, strips leading <c>./</c>,
    /// collapses redundant segments, and detects attempts to escape above the repository root.
    /// </summary>
    public static bool TryNormalizePath(string rawPath, out string normalizedPath, out bool isTraversalEscape)
    {
        isTraversalEscape = false;

        if (string.IsNullOrWhiteSpace(rawPath) || rawPath.Contains('\0'))
        {
            normalizedPath = string.Empty;
            isTraversalEscape = rawPath.Contains('\0');
            return false;
        }

        var replaced = rawPath.Replace('\\', '/');

        // Reject rooted/absolute paths (POSIX leading '/' or Windows drive prefix like 'C:/')
        if (replaced.StartsWith('/') || HasWindowsDrivePrefix(replaced))
        {
            normalizedPath = replaced;
            isTraversalEscape = true;
            return false;
        }

        var segments = replaced.Split('/', StringSplitOptions.RemoveEmptyEntries);
        var stack = new List<string>(segments.Length);

        foreach (var segment in segments)
        {
            if (segment == ".")
            {
                continue;
            }

            if (segment == "..")
            {
                if (stack.Count == 0)
                {
                    // Escapes above the repository root — fail closed.
                    normalizedPath = replaced;
                    isTraversalEscape = true;
                    return false;
                }

                stack.RemoveAt(stack.Count - 1);
                continue;
            }

            stack.Add(segment);
        }

        normalizedPath = string.Join('/', stack);
        return normalizedPath.Length > 0;
    }

    private ProtectedPathMatch? EvaluateSingle(string rawPath, out bool escaped)
    {
        if (!TryNormalizePath(rawPath, out var normalized, out escaped))
        {
            if (escaped)
            {
                return new ProtectedPathMatch(rawPath, normalized, TraversalEscapePattern);
            }

            return null;
        }

        var lowerNormalized = normalized.ToLowerInvariant();
        var isDirectoryHint = rawPath.EndsWith('/') || rawPath.EndsWith('\\');

        foreach (var compiled in _compiledPatterns)
        {
            if (compiled.Glob.IsMatch(lowerNormalized, isDirectory: isDirectoryHint) ||
                (isDirectoryHint && compiled.Glob.IsMatch(lowerNormalized, isDirectory: false)))
            {
                return new ProtectedPathMatch(rawPath, normalized, compiled.OriginalPattern);
            }
        }

        return null;
    }

    private static string NormalizePattern(string pattern)
    {
        var normalized = pattern.Trim().Replace('\\', '/');
        while (normalized.StartsWith("./", StringComparison.Ordinal))
        {
            normalized = normalized[2..];
        }

        return normalized.TrimStart('/');
    }

    private static bool HasWindowsDrivePrefix(string path) =>
        path.Length >= 2 && char.IsAsciiLetter(path[0]) && path[1] == ':';

    private sealed record CompiledPattern(string OriginalPattern, GlobPattern Glob);
}
