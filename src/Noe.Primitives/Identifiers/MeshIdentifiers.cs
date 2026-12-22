using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<EventId>))]
public readonly record struct EventId : IComparable<EventId>, ISpanParsable<EventId>
{
    private readonly IdText _text;
    private EventId(IdText text) => _text = text;
    public EventId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static EventId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(EventId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EventId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EventId.");

    public static EventId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EventId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EventId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EventId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out EventId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static EffectId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(EffectId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static EffectId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EffectId.");

    public static EffectId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid EffectId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out EffectId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out EffectId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out EffectId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static IntentKey New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(IntentKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static IntentKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid IntentKey.");

    public static IntentKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid IntentKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out IntentKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out IntentKey result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out IntentKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static TransferId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(TransferId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static TransferId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TransferId.");

    public static TransferId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TransferId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out TransferId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out TransferId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out TransferId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out TransferId result)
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
    public static WebhookId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(WebhookId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static WebhookId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WebhookId.");

    public static WebhookId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid WebhookId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out WebhookId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out WebhookId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out WebhookId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out WebhookId result)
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
    public static CommandId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(CommandId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static CommandId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CommandId.");

    public static CommandId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid CommandId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out CommandId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out CommandId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out CommandId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static TopicKey New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(TopicKey other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static TopicKey Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TopicKey.");

    public static TopicKey Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid TopicKey.");

    public static bool TryParse(string? s, IFormatProvider? provider, out TopicKey result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out TopicKey result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out TopicKey result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static QueueName New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(QueueName other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static QueueName Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid QueueName.");

    public static QueueName Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid QueueName.");

    public static bool TryParse(string? s, IFormatProvider? provider, out QueueName result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out QueueName result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out QueueName result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out QueueName result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }
}
