namespace Noe.Provider.OpenCode.Probe;

/// <summary>
/// Detected OpenCode HTTP server generation.
/// </summary>
public enum OpenCodeGeneration
{
    /// <summary>
    /// Server did not identify as a recognized OpenCode generation.
    /// </summary>
    Unknown = 0,

    /// <summary>
    /// OpenCode 1.x generation (identified via <c>/global/health</c>).
    /// </summary>
    V1 = 1,

    /// <summary>
    /// OpenCode 2.x+ generation (identified via <c>/api/info</c>).
    /// </summary>
    V2 = 2,
}
