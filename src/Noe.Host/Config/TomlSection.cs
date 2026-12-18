using System.Globalization;
using Tomlyn;
using Tomlyn.Model;
using Tomlyn.Parsing;
using Tomlyn.Syntax;

namespace Noe.Host.Config;

/// <summary>
/// Strict reader over one TOML table. Every key read is recorded, so <see cref="Complete"/> can report
/// keys nobody asked for (typos never pass silently). Type mismatches become errors and keep the default.
/// </summary>
internal sealed class TomlSection
{
    private readonly TomlTable _table;
    private readonly List<NoeConfigError> _errors;
    private readonly string _source;
    private readonly HashSet<string> _seen = new(StringComparer.Ordinal);

    public TomlSection(TomlTable table, string path, string source, List<NoeConfigError> errors)
    {
        _table = table;
        Path = path;
        _source = source;
        _errors = errors;
    }

    public string Path { get; }

    /// <summary>
    /// Parses TOML text into a root section, or reports the syntax errors and returns <see langword="null"/>.
    /// The document is first checked by the validating syntax parser, which enforces TOML rules the model
    /// deserializer tolerates (duplicate keys, redefined tables).
    /// </summary>
    public static TomlSection? ParseRoot(string toml, string source, List<NoeConfigError> errors)
    {
        var document = SyntaxParser.Parse(toml, source, validate: true);
        var before = errors.Count;
        foreach (var diagnostic in document.Diagnostics)
        {
            if (diagnostic.Kind == DiagnosticMessageKind.Error)
            {
                var position = diagnostic.Span.Start;
                errors.Add(new NoeConfigError(source, string.Empty, diagnostic.Message, position.Line + 1, position.Column + 1));
            }
        }

        if (errors.Count > before)
        {
            return null;
        }

        try
        {
            var options = new TomlSerializerOptions { SourceName = source, DuplicateKeyHandling = TomlDuplicateKeyHandling.Error };
            var table = TomlSerializer.Deserialize<TomlTable>(toml, options) ?? new TomlTable();
            return new TomlSection(table, string.Empty, source, errors);
        }
        catch (TomlException ex)
        {
            errors.Add(new NoeConfigError(source, string.Empty, StripLocation(ex.Message), ex.Line, ex.Column));
            return null;
        }
    }

    public string KeyPath(string key) => Path.Length == 0 ? key : $"{Path}.{key}";

    public void Error(string key, string message) => _errors.Add(new NoeConfigError(_source, KeyPath(key), message));

    public bool Has(string key) => _table.ContainsKey(key);

    public string String(string key, string current) =>
        TryGet(key, out var value) ? AsString(key, value) ?? current : current;

    /// <summary>Reads an optional string; an empty string stays empty (callers decide what empty means).</summary>
    public string? OptionalString(string key, string? current) =>
        TryGet(key, out var value) ? AsString(key, value) ?? current : current;

    public bool Bool(string key, bool current)
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        if (value is bool b)
        {
            return b;
        }

        Mismatch(key, "boolean", value);
        return current;
    }

    public int Int(string key, int current) => OptionalInt(key, current) ?? current;

    public int? OptionalInt(string key, int? current)
    {
        var value = OptionalLong(key, current);
        if (value is null)
        {
            return current;
        }

        if (value is < int.MinValue or > int.MaxValue)
        {
            Error(key, $"{value} is out of range for a 32-bit integer.");
            return current;
        }

        return (int)value.Value;
    }

    public long Long(string key, long current) => OptionalLong(key, current) ?? current;

    public long? OptionalLong(string key, long? current)
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        if (value is long l)
        {
            return l;
        }

        Mismatch(key, "integer", value);
        return current;
    }

    public double Double(string key, double current)
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        switch (value)
        {
            case double d:
                return d;
            case long l:
                return l;
            default:
                Mismatch(key, "number", value);
                return current;
        }
    }

    public decimal Decimal(string key, decimal current)
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        switch (value)
        {
            case long l:
                return l;
            case double d when double.IsFinite(d) && Math.Abs(d) < 7.9e27:
                return decimal.Parse(d.ToString("R", CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture);
            case double:
                Error(key, "must be a finite number.");
                return current;
            default:
                Mismatch(key, "number", value);
                return current;
        }
    }

    public T Enum<T>(string key, T current, NoeNameMap<T> names)
        where T : struct, System.Enum
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        if (AsString(key, value) is not { } text)
        {
            return current;
        }

        if (names.TryParse(text, out var parsed))
        {
            return parsed;
        }

        Error(key, $"'{text}' is not valid; expected {names.Allowed}.");
        return current;
    }

    public List<string> StringList(string key, List<string> current)
    {
        if (!TryGet(key, out var value))
        {
            return current;
        }

        if (value is not TomlArray array)
        {
            Mismatch(key, "array of strings", value);
            return current;
        }

        var result = new List<string>(array.Count);
        for (var i = 0; i < array.Count; i++)
        {
            if (array[i] is string s)
            {
                result.Add(s);
            }
            else
            {
                Error($"{key}[{i}]", $"expected a string, found {Describe(array[i])}.");
            }
        }

        return result;
    }

    public List<T> EnumList<T>(string key, List<T> current, NoeNameMap<T> names)
        where T : struct, System.Enum
    {
        if (!Has(key))
        {
            _seen.Add(key);
            return current;
        }

        var result = new List<T>();
        var raw = StringList(key, []);
        for (var i = 0; i < raw.Count; i++)
        {
            if (names.TryParse(raw[i], out var parsed))
            {
                result.Add(parsed);
            }
            else
            {
                Error($"{key}[{i}]", $"'{raw[i]}' is not valid; expected {names.Allowed}.");
            }
        }

        return result;
    }

    /// <summary>A nested table (standard or inline). Missing → <see langword="null"/>; wrong type → error.</summary>
    public TomlSection? Table(string key)
    {
        if (!TryGet(key, out var value))
        {
            return null;
        }

        if (value is TomlTable table)
        {
            return new TomlSection(table, KeyPath(key), _source, _errors);
        }

        Mismatch(key, "table", value);
        return null;
    }

    /// <summary>An array of tables (<c>[[key]]</c> or an inline array of inline tables).</summary>
    public IReadOnlyList<TomlSection> TableArray(string key)
    {
        if (!TryGet(key, out var value))
        {
            return [];
        }

        var result = new List<TomlSection>();
        switch (value)
        {
            case TomlTableArray tables:
                for (var i = 0; i < tables.Count; i++)
                {
                    result.Add(new TomlSection(tables[i], $"{KeyPath(key)}[{i}]", _source, _errors));
                }

                break;
            case TomlArray array:
                for (var i = 0; i < array.Count; i++)
                {
                    if (array[i] is TomlTable table)
                    {
                        result.Add(new TomlSection(table, $"{KeyPath(key)}[{i}]", _source, _errors));
                    }
                    else
                    {
                        Error($"{key}[{i}]", $"expected a table, found {Describe(array[i])}.");
                    }
                }

                break;
            default:
                Mismatch(key, "array of tables", value);
                break;
        }

        return result;
    }

    /// <summary>Every entry of this table as a named sub-table (for maps such as <c>[providers.accounts.*]</c>).</summary>
    public IReadOnlyList<(string Name, TomlSection Section)> NamedTables()
    {
        var result = new List<(string, TomlSection)>();
        foreach (var (key, value) in _table)
        {
            _seen.Add(key);
            if (value is TomlTable table)
            {
                result.Add((key, new TomlSection(table, KeyPath(key), _source, _errors)));
            }
            else
            {
                Mismatch(key, "table", value);
            }
        }

        return result;
    }

    /// <summary>Every entry of this table as an integer (for maps such as <c>max_returns</c>).</summary>
    public IReadOnlyList<(string Name, long Value)> NamedIntegers()
    {
        var result = new List<(string, long)>();
        foreach (var (key, value) in _table)
        {
            _seen.Add(key);
            if (value is long l)
            {
                result.Add((key, l));
            }
            else
            {
                Mismatch(key, "integer", value);
            }
        }

        return result;
    }

    /// <summary>Marks <paramref name="key"/> as forbidden here: reports <paramref name="message"/> if it is present.</summary>
    public void Forbid(string key, string message)
    {
        _seen.Add(key);
        if (_table.ContainsKey(key))
        {
            Error(key, message);
        }
    }

    /// <summary>Reports every key in this table that was never read.</summary>
    public void Complete()
    {
        foreach (var (key, _) in _table)
        {
            if (!_seen.Contains(key))
            {
                Error(key, "unknown key.");
            }
        }
    }

    private bool TryGet(string key, out object? value)
    {
        _seen.Add(key);
        return _table.TryGetValue(key, out value);
    }

    private string? AsString(string key, object? value)
    {
        if (value is string s)
        {
            return s;
        }

        Mismatch(key, "string", value);
        return null;
    }

    private void Mismatch(string key, string expected, object? actual) =>
        Error(key, $"expected {expected}, found {Describe(actual)}.");

    private static string Describe(object? value) => value switch
    {
        null => "nothing",
        string => "a string",
        long => "an integer",
        double => "a float",
        bool => "a boolean",
        TomlTable => "a table",
        TomlTableArray => "an array of tables",
        TomlArray => "an array",
        TomlDateTime => "a date-time",
        _ => value.GetType().Name,
    };

    private static string StripLocation(string message)
    {
        // Tomlyn prefixes "source(line,col) : error : "; the location is reported separately.
        var marker = message.IndexOf(" : error : ", StringComparison.Ordinal);
        return marker >= 0 ? message[(marker + " : error : ".Length)..] : message;
    }
}
