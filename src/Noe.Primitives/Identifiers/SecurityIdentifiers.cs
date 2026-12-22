using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<SecretId>))]
public readonly record struct SecretId : IComparable<SecretId>, ISpanParsable<SecretId>
{
    private readonly IdText _text;
    private SecretId(IdText text) => _text = text;
    public SecretId(string value) : this(IdText.Require(value, IdFormat.Opaque)) { }
    public string Value => _text.Value;
    public static SecretId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(SecretId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static SecretId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SecretId.");

    public static SecretId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid SecretId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out SecretId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out SecretId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out SecretId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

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
    public static VaultKeyId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(VaultKeyId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static VaultKeyId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid VaultKeyId.");

    public static VaultKeyId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid VaultKeyId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out VaultKeyId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out VaultKeyId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out VaultKeyId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out VaultKeyId result)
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
    public static GrantId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(GrantId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static GrantId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GrantId.");

    public static GrantId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GrantId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out GrantId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out GrantId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out GrantId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out GrantId result)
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
    public static PowId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(PowId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static PowId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PowId.");

    public static PowId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid PowId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out PowId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out PowId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out PowId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out PowId result)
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
    public static DeletionReceiptId New() => new(IdText.FromValidated(Guid.CreateVersion7().ToString("D")));

    public int CompareTo(DeletionReceiptId other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static DeletionReceiptId Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid DeletionReceiptId.");

    public static DeletionReceiptId Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid DeletionReceiptId.");

    public static bool TryParse(string? s, IFormatProvider? provider, out DeletionReceiptId result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out DeletionReceiptId result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out DeletionReceiptId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out DeletionReceiptId result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Opaque, out var text);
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
    public static Sha256Digest New() => new(IdText.FromValidated(IdText.NewRandomHex(32)));

    public static Sha256Digest Compute(ReadOnlySpan<byte> bytes) => new(IdText.FromValidated(IdText.ComputeSha256Hex(bytes)));
    public static Sha256Digest Compute(string text) => new(IdText.FromValidated(IdText.ComputeSha256Hex(text)));

    public int CompareTo(Sha256Digest other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static Sha256Digest Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid Sha256Digest.");

    public static Sha256Digest Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid Sha256Digest.");

    public static bool TryParse(string? s, IFormatProvider? provider, out Sha256Digest result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out Sha256Digest result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out Sha256Digest result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Digest, out var text);
        result = new(text);
        return valid;
    }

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
    public static GitRevision New() => new(IdText.FromValidated(IdText.NewRandomHex(32)));

    public int CompareTo(GitRevision other) => string.CompareOrdinal(Value, other.Value);
    public override string ToString() => Value;

    public static GitRevision Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GitRevision.");

    public static GitRevision Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid GitRevision.");

    public static bool TryParse(string? s, IFormatProvider? provider, out GitRevision result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out GitRevision result) => TryParse(s, out result);

    public static bool TryParse(ReadOnlySpan<char> s, out GitRevision result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Git, out var text);
        result = new(text);
        return valid;
    }

    public static bool TryParse(string? s, out GitRevision result)
    {
        bool valid = IdText.TryParse(s, IdFormat.Git, out var text);
        result = new(text);
        return valid;
    }
}
