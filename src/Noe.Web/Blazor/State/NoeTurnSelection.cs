namespace Noe.Web.Blazor.State;

/// <summary>Composer choices for one turn (T3-style model, reasoning effort and Build/Plan toggle).
/// Null fields mean "team default". <see cref="NoeAppState.SendMessageAsync"/> validates every field
/// against the workspace catalog and allowlists before anything is persisted.</summary>
public sealed record NoeTurnSelection(
    string? ProviderKey = null,
    string? ModelId = null,
    string? ReasoningEffort = null,
    string? InteractionMode = null)
{
    public const string Build = "build";
    public const string Plan = "plan";

    /// <summary>Wire values accepted for <see cref="ReasoningEffort"/>, lowest first.</summary>
    public static IReadOnlyList<string> Efforts { get; } = Projections.Live.LiveTurnOptions.Efforts;

    public bool IsPlan => string.Equals(InteractionMode, Plan, StringComparison.OrdinalIgnoreCase);
}
