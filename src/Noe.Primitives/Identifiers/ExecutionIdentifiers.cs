using System.Globalization;
using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<RunId>))]
public readonly record struct RunId : IComparable<RunId>, ISpanParsable<RunId>
{
    private readonly IdText _text;
    private RunId(IdText text) => _text = text;
    public RunId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static RunId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(RunId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RunId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunId.");

    public static RunId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RunId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out RunId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static RunAttemptId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(RunAttemptId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RunAttemptId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunAttemptId.");

    public static RunAttemptId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RunAttemptId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RunAttemptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RunAttemptId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out RunAttemptId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static WorkItemId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(WorkItemId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WorkItemId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkItemId.");

    public static WorkItemId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WorkItemId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WorkItemId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WorkItemId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out WorkItemId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out WorkItemId result)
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
    public static HandlerId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(HandlerId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerId.");

    public static HandlerId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out HandlerId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static HandlerVersionId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(HandlerVersionId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerVersionId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerVersionId.");

    public static HandlerVersionId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerVersionId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerVersionId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerVersionId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out HandlerVersionId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static HandlerRunId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(HandlerRunId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static HandlerRunId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerRunId.");

    public static HandlerRunId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HandlerRunId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HandlerRunId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HandlerRunId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out HandlerRunId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out HandlerRunId result)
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
    public static CallIdentity New() => new(IdText.FromValidated(IdText.NewRandomHex(32)));

    public static CallIdentity Create(HandlerRunId handlerRunId, string stepKey, string? itemKey = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(handlerRunId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(stepKey);
        return new(IdText.FromValidated(IdText.HashParts(handlerRunId.Value, stepKey, itemKey ?? string.Empty)));
    }

    public int CompareTo(CallIdentity other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static CallIdentity Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CallIdentity.");

    public static CallIdentity Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CallIdentity.");

    public static bool TryParse(string? s, IFormatProvider? provider, out CallIdentity result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out CallIdentity result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out CallIdentity result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out CallIdentity result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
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
    public static RoundKey New() => new(IdText.FromValidated(IdText.NewRandomHex(32)));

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
        return new(IdText.FromValidated(IdText.HashParts(
            projectId.Value,
            repositoryId,
            prNumber.ToString(CultureInfo.InvariantCulture),
            headSha.Value,
            baseSha.Value,
            policyDigest.Value,
            round.ToString(CultureInfo.InvariantCulture))));
    }

    public int CompareTo(RoundKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static RoundKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RoundKey.");

    public static RoundKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid RoundKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out RoundKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out RoundKey result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out RoundKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }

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
    public static EvidenceId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(EvidenceId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EvidenceId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EvidenceId.");

    public static EvidenceId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EvidenceId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EvidenceId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EvidenceId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out EvidenceId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out EvidenceId result)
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
    public static FindingId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(FindingId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static FindingId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid FindingId.");

    public static FindingId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid FindingId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out FindingId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out FindingId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out FindingId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out FindingId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
