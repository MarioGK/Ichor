using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<WorkspaceId>))]
public readonly record struct WorkspaceId : IComparable<WorkspaceId>, ISpanParsable<WorkspaceId>
{
    private readonly IdText _text;
    private WorkspaceId(IdText text) => _text = text;
    public WorkspaceId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static WorkspaceId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(WorkspaceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WorkspaceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkspaceId.");

    public static WorkspaceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkspaceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WorkspaceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WorkspaceId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out WorkspaceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static ProjectId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(ProjectId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProjectId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProjectId.");

    public static ProjectId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProjectId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProjectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProjectId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out ProjectId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static ThreadId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public static ThreadId ForProjectBot(ProjectId projectId)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        return new(IdText.FromValidated(IdText.HashParts("bot", projectId.Value)));
    }

    public int CompareTo(ThreadId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ThreadId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ThreadId.");

    public static ThreadId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ThreadId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ThreadId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out ThreadId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static ProviderThreadId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(ProviderThreadId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProviderThreadId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderThreadId.");

    public static ProviderThreadId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderThreadId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProviderThreadId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProviderThreadId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out ProviderThreadId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static ProviderInstanceId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(ProviderInstanceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ProviderInstanceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderInstanceId.");

    public static ProviderInstanceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ProviderInstanceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ProviderInstanceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ProviderInstanceId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out ProviderInstanceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out ProviderInstanceId result)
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
    public static McpServerId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(McpServerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static McpServerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid McpServerId.");

    public static McpServerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid McpServerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out McpServerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out McpServerId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out McpServerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static SkillId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(SkillId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SkillId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SkillId.");

    public static SkillId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SkillId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SkillId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SkillId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SkillId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out SkillId result)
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
    public static ShareSnapshotId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(ShareSnapshotId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static ShareSnapshotId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ShareSnapshotId.");

    public static ShareSnapshotId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid ShareSnapshotId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out ShareSnapshotId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out ShareSnapshotId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out ShareSnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out ShareSnapshotId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
