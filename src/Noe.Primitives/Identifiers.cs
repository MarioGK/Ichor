using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<PeerId>))]
public readonly record struct PeerId : IComparable<PeerId>, ISpanParsable<PeerId>
{
    private readonly IdText _text;
    private PeerId(IdText text) => _text = text;
    public PeerId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static PeerId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(PeerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PeerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerId.");

    public static PeerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PeerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PeerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out PeerId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out PeerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<PeerIncarnationId>))]
public readonly record struct PeerIncarnationId : IComparable<PeerIncarnationId>, ISpanParsable<PeerIncarnationId>
{
    private readonly IdText _text;
    private PeerIncarnationId(IdText text) => _text = text;
    public PeerIncarnationId(string value) : this(IdText.Require(value, IdFormat.Incarnation)) { }
    public string Value => _text.Value;
    public static PeerIncarnationId New() => new(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8)));

    public int CompareTo(PeerIncarnationId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PeerIncarnationId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerIncarnationId.");

    public static PeerIncarnationId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PeerIncarnationId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PeerIncarnationId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PeerIncarnationId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out PeerIncarnationId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out PeerIncarnationId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Incarnation, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<UserId>))]
public readonly record struct UserId : IComparable<UserId>, ISpanParsable<UserId>
{
    private readonly IdText _text;
    private UserId(IdText text) => _text = text;
    public UserId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static UserId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(UserId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static UserId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid UserId.");

    public static UserId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid UserId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out UserId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out UserId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out UserId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out UserId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<WorkspaceId>))]
public readonly record struct WorkspaceId : IComparable<WorkspaceId>, ISpanParsable<WorkspaceId>
{
    private readonly IdText _text;
    private WorkspaceId(IdText text) => _text = text;
    public WorkspaceId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static WorkspaceId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(WorkspaceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WorkspaceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkspaceId.");

    public static WorkspaceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkspaceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WorkspaceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WorkspaceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out WorkspaceId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out WorkspaceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<ProjectId>))]
public readonly record struct ProjectId : IComparable<ProjectId>, ISpanParsable<ProjectId>
{
    private readonly IdText _text;
    private ProjectId(IdText text) => _text = text;
    public ProjectId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static ProjectId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(ProjectId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProjectId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProjectId.");

    public static ProjectId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProjectId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProjectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProjectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out ProjectId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out ProjectId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<ThreadId>))]
public readonly record struct ThreadId : IComparable<ThreadId>, ISpanParsable<ThreadId>
{
    private readonly IdText _text;
    private ThreadId(IdText text) => _text = text;
    public ThreadId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static ThreadId New() => new(Guid.CreateVersion7().ToString("D"));

    public static ThreadId ForProjectBot(ProjectId projectId)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        return new(IdText.HashParts("bot", projectId.Value));
    }

    public int CompareTo(ThreadId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ThreadId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ThreadId.");

    public static ThreadId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ThreadId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out ThreadId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out ThreadId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<ProviderThreadId>))]
public readonly record struct ProviderThreadId : IComparable<ProviderThreadId>, ISpanParsable<ProviderThreadId>
{
    private readonly IdText _text;
    private ProviderThreadId(IdText text) => _text = text;
    public ProviderThreadId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static ProviderThreadId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(ProviderThreadId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProviderThreadId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderThreadId.");

    public static ProviderThreadId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderThreadId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProviderThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProviderThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out ProviderThreadId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out ProviderThreadId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<ProviderInstanceId>))]
public readonly record struct ProviderInstanceId : IComparable<ProviderInstanceId>, ISpanParsable<ProviderInstanceId>
{
    private readonly IdText _text;
    private ProviderInstanceId(IdText text) => _text = text;
    public ProviderInstanceId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static ProviderInstanceId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(ProviderInstanceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProviderInstanceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderInstanceId.");

    public static ProviderInstanceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderInstanceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProviderInstanceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProviderInstanceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out ProviderInstanceId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out ProviderInstanceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<RunId>))]
public readonly record struct RunId : IComparable<RunId>, ISpanParsable<RunId>
{
    private readonly IdText _text;
    private RunId(IdText text) => _text = text;
    public RunId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static RunId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(RunId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RunId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunId.");

    public static RunId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out RunId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out RunId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<RunAttemptId>))]
public readonly record struct RunAttemptId : IComparable<RunAttemptId>, ISpanParsable<RunAttemptId>
{
    private readonly IdText _text;
    private RunAttemptId(IdText text) => _text = text;
    public RunAttemptId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static RunAttemptId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(RunAttemptId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RunAttemptId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunAttemptId.");

    public static RunAttemptId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunAttemptId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RunAttemptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RunAttemptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out RunAttemptId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out RunAttemptId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<WorkItemId>))]
public readonly record struct WorkItemId : IComparable<WorkItemId>, ISpanParsable<WorkItemId>
{
    private readonly IdText _text;
    private WorkItemId(IdText text) => _text = text;
    public WorkItemId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static WorkItemId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(WorkItemId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WorkItemId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkItemId.");

    public static WorkItemId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkItemId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WorkItemId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WorkItemId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out WorkItemId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out WorkItemId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SandboxId>))]
public readonly record struct SandboxId : IComparable<SandboxId>, ISpanParsable<SandboxId>
{
    private readonly IdText _text;
    private SandboxId(IdText text) => _text = text;
    public SandboxId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SandboxId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(SandboxId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SandboxId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxId.");

    public static SandboxId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SandboxId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SandboxId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SandboxId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SandboxId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SandboxExternalId>))]
public readonly record struct SandboxExternalId : IComparable<SandboxExternalId>, ISpanParsable<SandboxExternalId>
{
    private readonly IdText _text;
    private SandboxExternalId(IdText text) => _text = text;
    public SandboxExternalId(string value) : this(IdText.Require(value, IdFormat.Sandbox)) { }
    public string Value => _text.Value;
    public static SandboxExternalId New() => new(Guid.CreateVersion7().ToString("N"));

    public int CompareTo(SandboxExternalId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SandboxExternalId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxExternalId.");

    public static SandboxExternalId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SandboxExternalId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SandboxExternalId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SandboxExternalId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SandboxExternalId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SandboxExternalId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Sandbox, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SnapshotId>))]
public readonly record struct SnapshotId : IComparable<SnapshotId>, ISpanParsable<SnapshotId>
{
    private readonly IdText _text;
    private SnapshotId(IdText text) => _text = text;
    public SnapshotId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SnapshotId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(SnapshotId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SnapshotId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SnapshotId.");

    public static SnapshotId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SnapshotId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SnapshotId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SecretId>))]
public readonly record struct SecretId : IComparable<SecretId>, ISpanParsable<SecretId>
{
    private readonly IdText _text;
    private SecretId(IdText text) => _text = text;
    public SecretId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SecretId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(SecretId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SecretId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SecretId.");

    public static SecretId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SecretId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SecretId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SecretId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SecretId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SecretId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<VaultKeyId>))]
public readonly record struct VaultKeyId : IComparable<VaultKeyId>, ISpanParsable<VaultKeyId>
{
    private readonly IdText _text;
    private VaultKeyId(IdText text) => _text = text;
    public VaultKeyId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static VaultKeyId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(VaultKeyId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static VaultKeyId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid VaultKeyId.");

    public static VaultKeyId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid VaultKeyId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out VaultKeyId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out VaultKeyId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out VaultKeyId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out VaultKeyId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<McpServerId>))]
public readonly record struct McpServerId : IComparable<McpServerId>, ISpanParsable<McpServerId>
{
    private readonly IdText _text;
    private McpServerId(IdText text) => _text = text;
    public McpServerId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static McpServerId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(McpServerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static McpServerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid McpServerId.");

    public static McpServerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid McpServerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out McpServerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out McpServerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out McpServerId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out McpServerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SkillId>))]
public readonly record struct SkillId : IComparable<SkillId>, ISpanParsable<SkillId>
{
    private readonly IdText _text;
    private SkillId(IdText text) => _text = text;
    public SkillId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SkillId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(SkillId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SkillId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SkillId.");

    public static SkillId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SkillId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SkillId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SkillId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SkillId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SkillId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<HandlerId>))]
public readonly record struct HandlerId : IComparable<HandlerId>, ISpanParsable<HandlerId>
{
    private readonly IdText _text;
    private HandlerId(IdText text) => _text = text;
    public HandlerId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static HandlerId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(HandlerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerId.");

    public static HandlerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out HandlerId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out HandlerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<HandlerVersionId>))]
public readonly record struct HandlerVersionId : IComparable<HandlerVersionId>, ISpanParsable<HandlerVersionId>
{
    private readonly IdText _text;
    private HandlerVersionId(IdText text) => _text = text;
    public HandlerVersionId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static HandlerVersionId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(HandlerVersionId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerVersionId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerVersionId.");

    public static HandlerVersionId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerVersionId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerVersionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerVersionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out HandlerVersionId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out HandlerVersionId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<HandlerRunId>))]
public readonly record struct HandlerRunId : IComparable<HandlerRunId>, ISpanParsable<HandlerRunId>
{
    private readonly IdText _text;
    private HandlerRunId(IdText text) => _text = text;
    public HandlerRunId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static HandlerRunId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(HandlerRunId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerRunId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerRunId.");

    public static HandlerRunId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerRunId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerRunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerRunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out HandlerRunId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out HandlerRunId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<EventId>))]
public readonly record struct EventId : IComparable<EventId>, ISpanParsable<EventId>
{
    private readonly IdText _text;
    private EventId(IdText text) => _text = text;
    public EventId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static EventId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(EventId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EventId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EventId.");

    public static EventId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EventId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EventId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EventId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out EventId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out EventId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<EffectId>))]
public readonly record struct EffectId : IComparable<EffectId>, ISpanParsable<EffectId>
{
    private readonly IdText _text;
    private EffectId(IdText text) => _text = text;
    public EffectId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static EffectId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(EffectId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EffectId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EffectId.");

    public static EffectId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EffectId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EffectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EffectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out EffectId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out EffectId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<IntentKey>))]
public readonly record struct IntentKey : IComparable<IntentKey>, ISpanParsable<IntentKey>
{
    private readonly IdText _text;
    private IntentKey(IdText text) => _text = text;
    public IntentKey(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static IntentKey New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(IntentKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static IntentKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid IntentKey.");

    public static IntentKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid IntentKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out IntentKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out IntentKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out IntentKey result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out IntentKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<TransferId>))]
public readonly record struct TransferId : IComparable<TransferId>, ISpanParsable<TransferId>
{
    private readonly IdText _text;
    private TransferId(IdText text) => _text = text;
    public TransferId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static TransferId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(TransferId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static TransferId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TransferId.");

    public static TransferId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TransferId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out TransferId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out TransferId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out TransferId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out TransferId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<RoundKey>))]
public readonly record struct RoundKey : IComparable<RoundKey>, ISpanParsable<RoundKey>
{
    private readonly IdText _text;
    private RoundKey(IdText text) => _text = text;
    public RoundKey(string value) : this(IdText.Require(value, IdFormat.Digest)) { }
    public string Value => _text.Value;
    public static RoundKey New() => new(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    public static RoundKey Create(ProjectId projectId, string repositoryId, int prNumber,
        GitRevision headSha, GitRevision baseSha, Sha256Digest policyDigest, int round)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryId);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(prNumber);
        ArgumentException.ThrowIfNullOrEmpty(headSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(baseSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(policyDigest.Value);
        ArgumentOutOfRangeException.ThrowIfNegative(round);
        return new(IdText.HashParts(projectId.Value, repositoryId, prNumber.ToString(CultureInfo.InvariantCulture),
            headSha.Value, baseSha.Value, policyDigest.Value, round.ToString(CultureInfo.InvariantCulture)));
    }

    public int CompareTo(RoundKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RoundKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RoundKey.");

    public static RoundKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RoundKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RoundKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RoundKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out RoundKey result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out RoundKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<EvidenceId>))]
public readonly record struct EvidenceId : IComparable<EvidenceId>, ISpanParsable<EvidenceId>
{
    private readonly IdText _text;
    private EvidenceId(IdText text) => _text = text;
    public EvidenceId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static EvidenceId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(EvidenceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EvidenceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EvidenceId.");

    public static EvidenceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EvidenceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EvidenceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EvidenceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out EvidenceId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out EvidenceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<PowId>))]
public readonly record struct PowId : IComparable<PowId>, ISpanParsable<PowId>
{
    private readonly IdText _text;
    private PowId(IdText text) => _text = text;
    public PowId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static PowId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(PowId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PowId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PowId.");

    public static PowId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PowId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PowId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PowId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out PowId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out PowId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<FindingId>))]
public readonly record struct FindingId : IComparable<FindingId>, ISpanParsable<FindingId>
{
    private readonly IdText _text;
    private FindingId(IdText text) => _text = text;
    public FindingId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static FindingId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(FindingId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static FindingId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid FindingId.");

    public static FindingId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid FindingId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out FindingId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out FindingId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out FindingId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out FindingId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<WebhookId>))]
public readonly record struct WebhookId : IComparable<WebhookId>, ISpanParsable<WebhookId>
{
    private readonly IdText _text;
    private WebhookId(IdText text) => _text = text;
    public WebhookId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static WebhookId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(WebhookId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WebhookId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WebhookId.");

    public static WebhookId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WebhookId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WebhookId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WebhookId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out WebhookId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out WebhookId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<RequestId>))]
public readonly record struct RequestId : IComparable<RequestId>, ISpanParsable<RequestId>
{
    private readonly IdText _text;
    private RequestId(IdText text) => _text = text;
    public RequestId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static RequestId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(RequestId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RequestId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RequestId.");

    public static RequestId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RequestId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RequestId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RequestId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out RequestId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out RequestId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<DeletionReceiptId>))]
public readonly record struct DeletionReceiptId : IComparable<DeletionReceiptId>, ISpanParsable<DeletionReceiptId>
{
    private readonly IdText _text;
    private DeletionReceiptId(IdText text) => _text = text;
    public DeletionReceiptId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static DeletionReceiptId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(DeletionReceiptId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static DeletionReceiptId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid DeletionReceiptId.");

    public static DeletionReceiptId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid DeletionReceiptId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out DeletionReceiptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out DeletionReceiptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out DeletionReceiptId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out DeletionReceiptId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<SessionId>))]
public readonly record struct SessionId : IComparable<SessionId>, ISpanParsable<SessionId>
{
    private readonly IdText _text;
    private SessionId(IdText text) => _text = text;
    public SessionId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SessionId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(SessionId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SessionId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SessionId.");

    public static SessionId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SessionId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SessionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SessionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out SessionId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out SessionId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<ShareSnapshotId>))]
public readonly record struct ShareSnapshotId : IComparable<ShareSnapshotId>, ISpanParsable<ShareSnapshotId>
{
    private readonly IdText _text;
    private ShareSnapshotId(IdText text) => _text = text;
    public ShareSnapshotId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static ShareSnapshotId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(ShareSnapshotId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ShareSnapshotId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ShareSnapshotId.");

    public static ShareSnapshotId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ShareSnapshotId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ShareSnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ShareSnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out ShareSnapshotId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out ShareSnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<GrantId>))]
public readonly record struct GrantId : IComparable<GrantId>, ISpanParsable<GrantId>
{
    private readonly IdText _text;
    private GrantId(IdText text) => _text = text;
    public GrantId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static GrantId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(GrantId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static GrantId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GrantId.");

    public static GrantId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GrantId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out GrantId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out GrantId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out GrantId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out GrantId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<CommandId>))]
public readonly record struct CommandId : IComparable<CommandId>, ISpanParsable<CommandId>
{
    private readonly IdText _text;
    private CommandId(IdText text) => _text = text;
    public CommandId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static CommandId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(CommandId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static CommandId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CommandId.");

    public static CommandId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CommandId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out CommandId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out CommandId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out CommandId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out CommandId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<TopicKey>))]
public readonly record struct TopicKey : IComparable<TopicKey>, ISpanParsable<TopicKey>
{
    private readonly IdText _text;
    private TopicKey(IdText text) => _text = text;
    public TopicKey(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static TopicKey New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(TopicKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static TopicKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TopicKey.");

    public static TopicKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TopicKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out TopicKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out TopicKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out TopicKey result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out TopicKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<QueueName>))]
public readonly record struct QueueName : IComparable<QueueName>, ISpanParsable<QueueName>
{
    private readonly IdText _text;
    private QueueName(IdText text) => _text = text;
    public QueueName(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static QueueName New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(QueueName other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static QueueName Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid QueueName.");

    public static QueueName Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid QueueName.");

    public static bool TryParse(string? s, IFormatProvider? provider, out QueueName result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out QueueName result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out QueueName result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out QueueName result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<CallIdentity>))]
public readonly record struct CallIdentity : IComparable<CallIdentity>, ISpanParsable<CallIdentity>
{
    private readonly IdText _text;
    private CallIdentity(IdText text) => _text = text;
    public CallIdentity(string value) : this(IdText.Require(value, IdFormat.Digest)) { }
    public string Value => _text.Value;
    public static CallIdentity New() => new(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    public static CallIdentity Create(HandlerRunId handlerRunId, string stepKey, string? itemKey = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(handlerRunId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(stepKey);
        return new(IdText.HashParts(handlerRunId.Value, stepKey, itemKey ?? string.Empty));
    }

    public int CompareTo(CallIdentity other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static CallIdentity Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CallIdentity.");

    public static CallIdentity Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CallIdentity.");

    public static bool TryParse(string? s, IFormatProvider? provider, out CallIdentity result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out CallIdentity result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out CallIdentity result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out CallIdentity result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<Sha256Digest>))]
public readonly record struct Sha256Digest : IComparable<Sha256Digest>, ISpanParsable<Sha256Digest>
{
    private readonly IdText _text;
    private Sha256Digest(IdText text) => _text = text;
    public Sha256Digest(string value) : this(IdText.Require(value, IdFormat.Digest)) { }
    public string Value => _text.Value;
    public static Sha256Digest New() => new(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    public static Sha256Digest Compute(ReadOnlySpan<byte> bytes) => new(Convert.ToHexStringLower(SHA256.HashData(bytes)));
    public static Sha256Digest Compute(string text) => Compute(IdText.Utf8.GetBytes(text));

    public int CompareTo(Sha256Digest other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static Sha256Digest Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid Sha256Digest.");

    public static Sha256Digest Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid Sha256Digest.");

    public static bool TryParse(string? s, IFormatProvider? provider, out Sha256Digest result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out Sha256Digest result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out Sha256Digest result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out Sha256Digest result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<GitRevision>))]
public readonly record struct GitRevision : IComparable<GitRevision>, ISpanParsable<GitRevision>
{
    private readonly IdText _text;
    private GitRevision(IdText text) => _text = text;
    public GitRevision(string value) : this(IdText.Require(value, IdFormat.Git)) { }
    public string Value => _text.Value;
    public static GitRevision New() => new(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    public int CompareTo(GitRevision other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static GitRevision Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GitRevision.");

    public static GitRevision Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GitRevision.");

    public static bool TryParse(string? s, IFormatProvider? provider, out GitRevision result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out GitRevision result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out GitRevision result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out GitRevision result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Git, out var text);
        result = new(text);
        return valid;
    }
}

[JsonConverter(typeof(StringValueConverter<LeaseId>))]
public readonly record struct LeaseId : IComparable<LeaseId>, ISpanParsable<LeaseId>
{
    private readonly IdText _text;
    private LeaseId(IdText text) => _text = text;
    public LeaseId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static LeaseId New() => new(Guid.CreateVersion7().ToString("D"));

    public int CompareTo(LeaseId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static LeaseId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid LeaseId.");

    public static LeaseId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid LeaseId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out LeaseId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out LeaseId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, out LeaseId result) => TryParse(s.ToString(), out result);

    public static bool TryParse(string? s, out LeaseId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
