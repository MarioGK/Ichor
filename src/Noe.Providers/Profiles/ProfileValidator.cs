using System.Collections.Immutable;

namespace Noe.Providers.Profiles;

public enum ValidationSeverity
{
    Info,
    Warning,
    Error,
}

/// <summary>One profile validation finding.</summary>
public sealed record ProfileValidationIssue(ValidationSeverity Severity, string Code, string Subject, string Message)
{
    public override string ToString() => $"{Severity} {Code} [{Subject}]: {Message}";
}

/// <summary>The outcome of <see cref="ProfileValidator.Validate"/>.</summary>
public sealed record ProfileValidationResult(ImmutableArray<ProfileValidationIssue> Issues)
{
    public bool IsValid => !Issues.Any(i => i.Severity == ValidationSeverity.Error);

    public IEnumerable<ProfileValidationIssue> Errors => Issues.Where(i => i.Severity == ValidationSeverity.Error);

    public IEnumerable<ProfileValidationIssue> Warnings => Issues.Where(i => i.Severity == ValidationSeverity.Warning);

    public void ThrowIfInvalid()
    {
        if (!IsValid)
        {
            throw new ProfileValidationException(this);
        }
    }
}

public sealed class ProfileValidationException(ProfileValidationResult result)
    : InvalidOperationException(
        "Model profile validation failed:" + Environment.NewLine
        + string.Join(Environment.NewLine, result.Errors.Select(e => "  " + e)))
{
    public ProfileValidationResult Result { get; } = result;
}

/// <summary>
/// Startup validation of model profiles (Astra L06, M14). Codes:
/// <list type="bullet">
/// <item><c>PRV001</c> empty/blank profile name or model reference.</item>
/// <item><c>PRV002</c> duplicate profile name.</item>
/// <item><c>PRV003</c> Fireworks Ember-1 ($3/$15) inside a <c>flash-*</c> profile (error) or elsewhere (warning).</item>
/// <item><c>PRV004</c> specialist references an unknown profile.</item>
/// <item><c>PRV005</c> no endpoint wire profile resolves for a referenced model.</item>
/// <item><c>PRV006</c> flash-tier model has no price entry (warning).</item>
/// <item><c>PRV007</c> tier/name mismatch (<c>flash-*</c> must be <see cref="ProfileTier.Flash"/>).</item>
/// <item><c>PRV008</c> peak override declared on a profile whose primary has no peak window (info).</item>
/// <item><c>PRV009</c> reserved legacy profile name <c>"standard"</c> is forbidden (Astra L06).</item>
/// </list>
/// </summary>
public static class ProfileValidator
{
    public const string FlashPrefix = "flash-";
    public const string ReservedLegacyProfileName = "standard";

    public static ProfileValidationResult Validate(
        IReadOnlyCollection<ModelProfile> profiles,
        IEnumerable<SpecialistProfileRef> specialistRefs,
        EndpointWireCatalog wireCatalog,
        VersionedPricingCatalog? pricing,
        DateOnly asOf)
    {
        ArgumentNullException.ThrowIfNull(profiles);
        ArgumentNullException.ThrowIfNull(specialistRefs);
        ArgumentNullException.ThrowIfNull(wireCatalog);

        var issues = ImmutableArray.CreateBuilder<ProfileValidationIssue>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var profile in profiles)
        {
            var subject = string.IsNullOrWhiteSpace(profile.Name) ? "<unnamed>" : profile.Name;
            if (string.IsNullOrWhiteSpace(profile.Name))
            {
                issues.Add(new(ValidationSeverity.Error, "PRV001", subject, "Profile name is empty."));
            }
            else
            {
                if (string.Equals(profile.Name.Trim(), ReservedLegacyProfileName, StringComparison.OrdinalIgnoreCase))
                {
                    issues.Add(new(ValidationSeverity.Error, "PRV009", subject,
                        "Profile name 'standard' is a removed legacy name (Astra L06) and must not be defined."));
                }

                if (!names.Add(profile.Name))
                {
                    issues.Add(new(ValidationSeverity.Error, "PRV002", subject, "Duplicate profile name."));
                }
            }

            var isFlashName = profile.Name?.StartsWith(FlashPrefix, StringComparison.OrdinalIgnoreCase) == true;
            if (isFlashName && profile.Tier != ProfileTier.Flash)
            {
                issues.Add(new(ValidationSeverity.Error, "PRV007", subject, "A 'flash-*' profile must have the Flash tier."));
            }

            if (profile.Models.IsDefaultOrEmpty)
            {
                issues.Add(new(ValidationSeverity.Error, "PRV001", subject, "Profile has no models."));
            }

            var emptyRefs = (profile.Models.IsDefault ? [] : profile.Models)
                .Concat(profile.PeakOverride.IsDefault ? [] : profile.PeakOverride)
                .Concat(profile.RoleAssignments.Values)
                .Count(m => m.IsEmpty);
            if (emptyRefs > 0)
            {
                issues.Add(new(ValidationSeverity.Error, "PRV001", subject,
                    $"Profile contains {emptyRefs} empty model reference(s)."));
            }

            foreach (var model in profile.AllModels().Where(m => !m.IsEmpty))
            {
                if (model.Family == ModelFamily.FireworksEmber)
                {
                    issues.Add(isFlashName || profile.Tier == ProfileTier.Flash
                        ? new(ValidationSeverity.Error, "PRV003", subject,
                            $"'{model}' is priced at $3/$15 per M tokens and must not be used in a flash profile; use '{KnownModels.MuseEmber}'.")
                        : new(ValidationSeverity.Warning, "PRV003", subject,
                            $"'{model}' is priced at $3/$15 per M tokens; confirm this is intended."));
                }

                if (!wireCatalog.TryResolve(model, endpoint: null, asOf, out _))
                {
                    issues.Add(new(ValidationSeverity.Error, "PRV005", subject,
                        $"No endpoint wire profile resolves for '{model}' on {asOf:yyyy-MM-dd}."));
                }

                if (pricing is not null && profile.Tier == ProfileTier.Flash && !pricing.TryGet(model, asOf, out _))
                {
                    issues.Add(new(ValidationSeverity.Warning, "PRV006", subject,
                        $"Flash model '{model}' has no price entry on {asOf:yyyy-MM-dd}; cost estimates are unavailable."));
                }
            }

            if (!profile.PeakOverride.IsDefaultOrEmpty && !profile.Models.IsDefaultOrEmpty
                && pricing is not null && !profile.Primary.IsEmpty
                && !(pricing.TryGet(profile.Primary, asOf, out var price) && price.PeakWindow != PeakWindowKind.None))
            {
                issues.Add(new(ValidationSeverity.Info, "PRV008", subject,
                    $"Peak override is declared but primary '{profile.Primary}' has no priced peak window."));
            }
        }

        foreach (var r in specialistRefs)
        {
            if (string.IsNullOrWhiteSpace(r.Profile) || !names.Contains(r.Profile))
            {
                issues.Add(new(ValidationSeverity.Error, "PRV004", r.Specialist,
                    $"Specialist '{r.Specialist}' references unknown profile '{r.Profile}'."));
            }
        }

        return new ProfileValidationResult(issues.ToImmutable());
    }
}
