using System.Text.Json.Serialization;
using Noe.Contracts.Ui;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Source-generated <see cref="System.Text.Json"/> serialization context for all diagnostics DTOs (zero reflection).</summary>
[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    UseStringEnumConverter = true,
    WriteIndented = false)]
[JsonSerializable(typeof(DoctorReport))]
[JsonSerializable(typeof(DoctorCheckResult))]
[JsonSerializable(typeof(DoctorCheckStatus))]
[JsonSerializable(typeof(RecoverabilityFactsReport))]
[JsonSerializable(typeof(RecoverabilityTileFact))]
[JsonSerializable(typeof(TileHealth))]
[JsonSerializable(typeof(ToolchainLockDocument))]
[JsonSerializable(typeof(ToolchainLockSnapshot))]
[JsonSerializable(typeof(LastDrillRecord))]
[JsonSerializable(typeof(QuarantineFileDocument))]
[JsonSerializable(typeof(BackupCreateCliOutput))]
[JsonSerializable(typeof(BackupListCliOutput))]
[JsonSerializable(typeof(BackupListItemCliOutput))]
[JsonSerializable(typeof(BackupVerifyCliOutput))]
[JsonSerializable(typeof(RestoreCliOutput))]
[JsonSerializable(typeof(DrillCliOutput))]
[JsonSerializable(typeof(DrillCheckCliOutput))]
[JsonSerializable(typeof(CliErrorOutput))]
[JsonSerializable(typeof(IReadOnlyList<Noe.Web.Projections.NoeLogEntry>))]
public sealed partial class DiagnosticsJsonContext : JsonSerializerContext;
