using System.Globalization;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Check 6: Verifies GitHub branch protection (strict up-to-date or Merge Queue, and Noe GitHub App NOT in bypass list).</summary>
public sealed class GitHubBranchProtectionDoctorProbe : INoeDoctorProbe
{
    private readonly IGitHubProtectionProbe? _probe;

    public GitHubBranchProtectionDoctorProbe(IGitHubProtectionProbe? probe = null)
    {
        _probe = probe;
    }

    public string Id => DoctorCheckIds.GitHubBranchProtection;
    public string Category => "github";
    public string Title => "GitHub Branch Protection & App Bypass Guard";
    public int Order => 6;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (_probe is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                "GitHub branch protection probe is not configured; cannot verify branch protection or App bypass posture.",
                "Configure an IGitHubProtectionProbe or connect GitHub App credentials to verify branch protection rules.",
                0);
        }

        var snapshots = await _probe.GetBranchProtectionsAsync(ct).ConfigureAwait(false);
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["repositoryCount"] = snapshots.Count.ToString(CultureInfo.InvariantCulture),
        };

        if (snapshots.Count == 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                "No repository branch protections were reported by the GitHub probe.",
                "Connect at least one repository and verify branch protection rules on its default branch.",
                0,
                details);
        }

        var bypassViolations = new List<string>();
        var unprotected = new List<string>();
        var missingStrictOrQueue = new List<string>();

        foreach (var snap in snapshots)
        {
            var label = $"{snap.Repository}@{snap.Branch}";
            if (snap.NoeAppInBypassList)
            {
                bypassViolations.Add(label);
            }

            if (!snap.IsProtected)
            {
                unprotected.Add(label);
            }
            else if (!snap.RequiresStrictUpToDate && !snap.UsesMergeQueue)
            {
                missingStrictOrQueue.Add(label);
            }
        }

        details["bypassViolationCount"] = bypassViolations.Count.ToString(CultureInfo.InvariantCulture);
        details["unprotectedCount"] = unprotected.Count.ToString(CultureInfo.InvariantCulture);
        details["missingStrictOrQueueCount"] = missingStrictOrQueue.Count.ToString(CultureInfo.InvariantCulture);

        if (bypassViolations.Count > 0)
        {
            details["bypassViolations"] = string.Join(", ", bypassViolations);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Noe GitHub App is in the branch protection bypass list on: {string.Join(", ", bypassViolations)}.",
                "Remove the Noe GitHub App from branch protection / ruleset bypass actors immediately.",
                0,
                details);
        }

        if (unprotected.Count > 0)
        {
            details["unprotected"] = string.Join(", ", unprotected);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Default branch is unprotected on: {string.Join(", ", unprotected)}.",
                "Enable branch protection or a GitHub ruleset with required status checks.",
                0,
                details);
        }

        if (missingStrictOrQueue.Count > 0)
        {
            details["missingStrictOrQueue"] = string.Join(", ", missingStrictOrQueue);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Branch protection lacks strict up-to-date checks or Merge Queue on: {string.Join(", ", missingStrictOrQueue)}.",
                "Enable 'Require branches to be up to date before merging' or GitHub Merge Queue.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"All {snapshots.Count} repository branch(es) enforce strict up-to-date or Merge Queue and exclude the Noe App from bypass.",
            null,
            0,
            details);
    }
}

/// <summary>Check 9: Evaluates all 7 day-1 harness parity entries (<c>DirectApi</c>, <c>OpenCodeV1</c>, <c>OpenCodeV2</c>, <c>Codex</c>, <c>ClaudeCode</c>, <c>Antigravity</c>, <c>Pi</c>).</summary>
public sealed class HarnessParityDoctorProbe : INoeDoctorProbe
{
    private readonly IHarnessParityProbe? _probe;
    private readonly IProviderCapabilityRegistry? _registry;

    public HarnessParityDoctorProbe(
        IHarnessParityProbe? probe = null,
        IProviderCapabilityRegistry? registry = null)
    {
        _probe = probe;
        _registry = registry;
    }

    public string Id => DoctorCheckIds.HarnessParity;
    public string Category => "providers";
    public string Title => "Harness Parity Matrix (7 Day-1 Entries)";
    public int Order => 9;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var requiredEntries = ProviderGeneration.ParityEntries;
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["expectedCount"] = requiredEntries.Count.ToString(CultureInfo.InvariantCulture),
            ["entries"] = string.Join(", ", requiredEntries),
        };

        if (_probe is not null)
        {
            var reported = await _probe.GetParityStatusAsync(ct).ConfigureAwait(false);
            var byParity = new Dictionary<HarnessParity, HarnessParityProbeEntry>();
            foreach (var item in reported)
            {
                byParity[item.Parity] = item;
            }

            var failing = new List<string>();
            var missing = new List<string>();
            var passing = 0;

            foreach (var entry in requiredEntries)
            {
                if (!byParity.TryGetValue(entry, out var item))
                {
                    missing.Add(entry.ToString());
                    details[$"parity.{entry}"] = "missing";
                    continue;
                }

                if (item.Passing)
                {
                    passing++;
                    details[$"parity.{entry}"] = string.IsNullOrWhiteSpace(item.Version) ? "pass" : $"pass ({item.Version})";
                }
                else
                {
                    failing.Add(entry.ToString());
                    details[$"parity.{entry}"] = string.IsNullOrWhiteSpace(item.Detail) ? "fail" : $"fail: {item.Detail}";
                }
            }

            details["passingCount"] = passing.ToString(CultureInfo.InvariantCulture);

            if (failing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    $"Harness parity failed ({passing}/{requiredEntries.Count} pass; failing: {string.Join(", ", failing)}).",
                    "Inspect failing provider harness adapters and re-run parity fixtures.",
                    0,
                    details);
            }

            if (missing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Warn,
                    $"Harness parity incomplete ({passing}/{requiredEntries.Count}; missing: {string.Join(", ", missing)}).",
                    "Ensure all 7 day-1 harness parity entries are probed against the pinned golden image.",
                    0,
                    details);
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                $"All {passing}/{requiredEntries.Count} day-1 harness parity entries passed.",
                null,
                0,
                details);
        }

        if (_registry is not null)
        {
            var map = _registry.ListParityGenerations();
            var missing = new List<string>();
            var covered = 0;

            foreach (var entry in requiredEntries)
            {
                var count = map.TryGetValue(entry, out var regs) ? regs.Count : 0;
                details[$"parity.{entry}"] = count > 0 ? $"registered ({count})" : "unregistered";
                if (count > 0)
                {
                    covered++;
                }
                else
                {
                    missing.Add(entry.ToString());
                }
            }

            details["passingCount"] = covered.ToString(CultureInfo.InvariantCulture);

            if (missing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Warn,
                    $"Provider registry covers {covered}/{requiredEntries.Count} harness parity entries (missing: {string.Join(", ", missing)}).",
                    "Register adapters covering all 7 day-1 harness parity generations.",
                    0,
                    details);
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                $"Provider registry covers all {covered}/{requiredEntries.Count} harness parity entries.",
                null,
                0,
                details);
        }

        foreach (var entry in requiredEntries)
        {
            details[$"parity.{entry}"] = ProviderGeneration.ProtocolOf(entry);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Skip,
            $"Harness parity probe is not configured (cannot verify {requiredEntries.Count} day-1 entries).",
            "Configure an IHarnessParityProbe or IProviderCapabilityRegistry to verify live harness parity.",
            0,
            details);
    }
}
