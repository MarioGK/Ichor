using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Acornima;
using Acornima.Ast;
using Cocoar.JsEval.TypeScript;
using Jint;
using Noe.Events.Catalog;
using Noe.Events.Replay;

namespace Noe.Events.Runtime;

/// <summary>Whether a handler's types were checked (plan §16.4: type validation is never claimed from transpiling).</summary>
public enum TypeCheckStatus
{
    /// <summary>Transpiled with <c>TsTranspiler</c> only (syntactic checks).</summary>
    TranspiledNotTypeChecked,

    /// <summary>A separate <c>tsc --noEmit</c> pass against <c>noe-events.d.ts</c> succeeded.</summary>
    TypeChecked,
}

/// <summary>The statically read <c>export const meta = { … }</c> of a handler script.</summary>
public sealed record HandlerMeta(string Name, int Version, IReadOnlyList<string> Capabilities, JsonObject Raw);

/// <summary>A handler script ready to run: transpiled, import-rewritten and parsed once.</summary>
public sealed class CompiledEventScript
{
    internal CompiledEventScript(string source, string javaScript, string scriptSha256, HandlerMeta meta, IReadOnlyList<string> imports, Prepared<Script> prepared)
    {
        Source = source;
        JavaScript = javaScript;
        ScriptSha256 = scriptSha256;
        ManifestDigest = Hashing.CanonicalSha256Hex(meta.Raw);
        Meta = meta;
        Imports = imports;
        Prepared = prepared;
    }

    /// <summary>The original TypeScript (or ES2022) source.</summary>
    public string Source { get; }

    /// <summary>The executable script: transpiled, with the <c>@noe/events</c> import rewritten to the facade.</summary>
    public string JavaScript { get; }

    /// <summary>sha256 (lowercase hex) of <see cref="Source"/>: the immutable <c>ScriptDigest</c> of the handler version.</summary>
    public string ScriptSha256 { get; }

    /// <summary>sha256 (lowercase hex) of the canonical <c>meta</c> object captured at compile time.</summary>
    public string ManifestDigest { get; }

    public HandlerMeta Meta { get; }

    /// <summary>The facade exports the script imports.</summary>
    public IReadOnlyList<string> Imports { get; }

    public TypeCheckStatus TypeCheck { get; init; } = TypeCheckStatus.TranspiledNotTypeChecked;

    internal Prepared<Script> Prepared { get; }
}

/// <summary>
/// Compiles an <c>@noe/events</c> handler (plan §16.4): transpiles TypeScript with the pinned
/// <c>Cocoar.JsEval.TypeScript</c> 5.0.1 <see cref="TsTranspiler"/>, rewrites <b>only</b>
/// <c>import { … } from "@noe/events"</c> into a destructuring of the frozen <c>__noe_facade__</c> global, rejects every
/// other import, re-export, <c>require</c> or <c>import()</c>, and reads <c>meta</c> statically without executing anything.
/// </summary>
public static class EventScriptCompiler
{
    private const int MaxSourceLength = 256 * 1024;
    private const int MaxTranspileCacheEntries = 512;
    private static readonly Lock TranspilerGate = new();
    private static readonly ConcurrentDictionary<string, string> TranspileCache = new(StringComparer.Ordinal);
    private static TsTranspiler? _transpiler;

    /// <summary>Compile a handler script.</summary>
    /// <exception cref="EventScriptCompileException">The script is invalid or uses a disallowed construct.</exception>
    public static CompiledEventScript Compile(string source)
    {
        ArgumentNullException.ThrowIfNull(source);
        if (source.Length > MaxSourceLength)
        {
            throw new EventScriptCompileException($"Handler scripts are limited to {MaxSourceLength} characters.");
        }

        // TypeScript elides imports that are unused (or used only as types), so the source itself is scanned first:
        // every import in the source must be allowed, not only the ones that survive transpiling.
        ScanSourceModuleSyntax(source);
        var sha = Hashing.Sha256Hex(source);
        if (!TranspileCache.TryGetValue(sha, out var js))
        {
            js = Transpile(source);
            if (TranspileCache.Count >= MaxTranspileCacheEntries)
            {
                TranspileCache.Clear();
            }

            js = TranspileCache.GetOrAdd(sha, js);
        }

        Acornima.Ast.Module module;
        try
        {
            module = new Parser(new ParserOptions { EcmaVersion = EcmaVersion.ES2022 }).ParseModule(js, "handler.js");
        }
        catch (ParseErrorException ex)
        {
            throw new EventScriptCompileException("SyntaxError: " + ex.Message, ex);
        }

        var edits = new List<(int Start, int End, string Text)>();
        var imports = new List<string>();
        var importSeen = false;
        JsonObject? metaJson = null;
        foreach (var statement in module.Body)
        {
            switch (statement)
            {
                case ImportDeclaration import:
                    if (importSeen)
                    {
                        throw Error(import, "only one import from \"@noe/events\" is allowed");
                    }

                    importSeen = true;
                    edits.Add((import.Start, import.End, RewriteImport(import, imports)));
                    break;
                case ExportAllDeclaration all:
                    throw Error(all, "'export * from' is not allowed");
                case ExportDefaultDeclaration exportDefault:
                    throw Error(exportDefault, "'export default' is not allowed");
                case ExportNamedDeclaration named when named.Source is not null:
                    throw Error(named, "'export … from' is not allowed");
                case ExportNamedDeclaration { Declaration: null } named when named.Specifiers.Count == 0:
                    edits.Add((named.Start, named.End, string.Empty)); // TypeScript's `export {};`
                    break;
                case ExportNamedDeclaration { Declaration: null } named:
                    throw Error(named, "'export { … }' lists are not allowed; export declarations directly");
                case ExportNamedDeclaration named:
                    edits.Add((named.Start, named.Declaration!.Start, string.Empty));
                    metaJson ??= TryReadMeta(named.Declaration);
                    break;
                case VariableDeclaration declaration:
                    metaJson ??= TryReadMeta(declaration);
                    break;
            }
        }

        new ForbiddenSyntaxWalker().Visit(module);

        var meta = ParseMeta(metaJson ?? throw new EventScriptCompileException("The script must declare `export const meta = { name, version, capabilities }` as an object literal."));
        var rewritten = ApplyEdits(js, edits);
        Prepared<Script> prepared;
        try
        {
            prepared = Engine.PrepareScript(rewritten, "handler.js", strict: true);
        }
        catch (Exception ex) when (ex is ParseErrorException or Jint.Runtime.JavaScriptException)
        {
            throw new EventScriptCompileException("SyntaxError: " + ex.Message, ex);
        }

        return new CompiledEventScript(source, rewritten, sha, meta, imports, prepared);
    }

    /// <summary>
    /// Token-level scan of the untranspiled source for import/re-export forms (TypeScript syntax tokenizes as JavaScript).
    /// It enforces the module specifier, the named-only form and the single-import rule before elision can hide them.
    /// </summary>
    private static void ScanSourceModuleSyntax(string source)
    {
        var tokens = new List<Token>();
        try
        {
            var tokenizer = new Tokenizer(source, new TokenizerOptions { EcmaVersion = EcmaVersion.Latest });
            for (var token = tokenizer.GetToken(); token.Kind != TokenKind.EOF; token = tokenizer.GetToken())
            {
                tokens.Add(token);
            }
        }
        catch (ParseErrorException)
        {
            return; // The transpiler reports the syntax error; the transpiled AST is still checked.
        }

        var facadeImports = 0;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            var afterDot = i > 0 && IsPunctuator(tokens[i - 1], ".", "?.");
            if (afterDot || token.Kind != TokenKind.Keyword)
            {
                continue;
            }

            if (token.Value is "import")
            {
                var next = i + 1 < tokens.Count ? tokens[i + 1] : default;
                if (IsPunctuator(next, "(") || IsPunctuator(next, "."))
                {
                    continue; // import() and import.meta are rejected on the transpiled AST.
                }

                var first = i + 1;
                if (first < tokens.Count && tokens[first] is { Kind: TokenKind.Identifier, Value: "type" } && first + 1 < tokens.Count && !IsIdentifier(tokens[first + 1], "from"))
                {
                    first++;
                }

                var specifier = FindSpecifier(tokens, i + 1, out _);
                if (!string.Equals(specifier, NoeEventsFacade.ModuleSpecifier, StringComparison.Ordinal))
                {
                    throw TokenError(token, $"import from '{specifier ?? "?"}' is not allowed; only named imports from \"{NoeEventsFacade.ModuleSpecifier}\" are");
                }

                if (first >= tokens.Count || !IsPunctuator(tokens[first], "{"))
                {
                    throw TokenError(token, "only named specifiers ({ on, emit, … }) may be imported");
                }

                if (++facadeImports > 1)
                {
                    throw TokenError(token, "only one import from \"@noe/events\" is allowed");
                }

                CheckImportedNames(tokens, first + 1);
            }
            else if (token.Value is "export" && i + 1 < tokens.Count && (IsPunctuator(tokens[i + 1], "{", "*") || IsIdentifier(tokens[i + 1], "type")))
            {
                if (FindSpecifier(tokens, i + 1, out var from) is not null && from)
                {
                    throw TokenError(token, IsPunctuator(tokens[i + 1], "*") ? "'export * from' is not allowed" : "'export … from' is not allowed");
                }
            }
        }
    }

    // `{ a, b as c, type T }`: every name must be a facade export or a declared type of noe-events.d.ts (TypeScript
    // elides type-only names, so the transpiled AST cannot see them).
    private static void CheckImportedNames(List<Token> tokens, int start)
    {
        var expectName = true;
        var typeOnly = false;
        for (var j = start; j < tokens.Count && !IsPunctuator(tokens[j], "}"); j++)
        {
            var token = tokens[j];
            if (IsPunctuator(token, ","))
            {
                expectName = true;
                typeOnly = false;
                continue;
            }

            if (!expectName || token.Kind is not (TokenKind.Identifier or TokenKind.Keyword))
            {
                continue;
            }

            var name = (string)token.Value!;
            if (name == "type" && j + 1 < tokens.Count && tokens[j + 1].Kind == TokenKind.Identifier && !IsIdentifier(tokens[j + 1], "as"))
            {
                typeOnly = true;
                continue;
            }

            if (!NoeEventsFacade.Exports.Contains(name) && !(typeOnly || NoeEventsDtsGenerator.TypeNames.Contains(name)))
            {
                throw TokenError(token, $"\"{NoeEventsFacade.ModuleSpecifier}\" has no export '{name}'");
            }

            expectName = false;
        }
    }

    private static string? FindSpecifier(List<Token> tokens, int start, out bool viaFrom)
    {
        viaFrom = false;
        if (start < tokens.Count && tokens[start].Kind == TokenKind.StringLiteral)
        {
            return tokens[start].StringValue; // import "x";
        }

        for (var j = start; j < tokens.Count && !IsPunctuator(tokens[j], ";"); j++)
        {
            if (IsIdentifier(tokens[j], "from") && j + 1 < tokens.Count && tokens[j + 1].Kind == TokenKind.StringLiteral)
            {
                viaFrom = true;
                return tokens[j + 1].StringValue;
            }

            if (tokens[j].Kind == TokenKind.Keyword && tokens[j].Value is "import" or "export" or "const" or "let" or "var" or "function" or "class")
            {
                break;
            }
        }

        return null;
    }

    private static bool IsPunctuator(Token token, params ReadOnlySpan<string> values)
    {
        if (token.Kind != TokenKind.Punctuator || token.Value is not string text)
        {
            return false;
        }

        foreach (var value in values)
        {
            if (string.Equals(text, value, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsIdentifier(Token token, string name) =>
        token.Kind == TokenKind.Identifier && string.Equals(token.Value as string, name, StringComparison.Ordinal);

    private static EventScriptCompileException TokenError(Token token, string message)
    {
        var (line, column) = (token.Location.Start.Line, token.Location.Start.Column + 1);
        return new EventScriptCompileException(string.Create(CultureInfo.InvariantCulture, $"SyntaxError ({line}:{column}): {message}."));
    }

    private static string Transpile(string source)
    {
        lock (TranspilerGate)
        {
            _transpiler ??= new TsTranspiler();
            try
            {
                return _transpiler.Transpile(source);
            }
            catch (TsTranspileException ex)
            {
                throw new EventScriptCompileException("TypeScript transpile failed: " + ex.Message, ex);
            }
        }
    }

    private static string RewriteImport(ImportDeclaration import, List<string> imports)
    {
        if (!string.Equals(import.Source.Value, NoeEventsFacade.ModuleSpecifier, StringComparison.Ordinal))
        {
            throw Error(import, $"import from '{import.Source.Value}' is not allowed; only named imports from \"{NoeEventsFacade.ModuleSpecifier}\" are");
        }

        if (import.Phase != ImportPhase.None || import.Attributes.Count > 0)
        {
            throw Error(import, "import phases and attributes are not allowed");
        }

        if (import.Specifiers.Count == 0)
        {
            throw Error(import, $"import from \"{NoeEventsFacade.ModuleSpecifier}\" must name what it uses");
        }

        var bindings = new List<string>(import.Specifiers.Count);
        foreach (var specifier in import.Specifiers)
        {
            if (specifier is not ImportSpecifier { Imported: Identifier imported } named)
            {
                throw Error(import, "only named specifiers ({ on, emit, … }) may be imported");
            }

            if (!NoeEventsFacade.Exports.Contains(imported.Name))
            {
                throw Error(import, $"\"{NoeEventsFacade.ModuleSpecifier}\" has no export '{imported.Name}'");
            }

            imports.Add(imported.Name);
            var local = named.Local.Name;
            bindings.Add(string.Equals(local, imported.Name, StringComparison.Ordinal) ? local : imported.Name + ": " + local);
        }

        return "const { " + string.Join(", ", bindings) + " } = " + NoeEventsFacade.GlobalName + ";";
    }

    private static string ApplyEdits(string js, List<(int Start, int End, string Text)> edits)
    {
        var sb = new StringBuilder(js.Length);
        var position = 0;
        foreach (var (start, end, text) in edits.OrderBy(static e => e.Start))
        {
            sb.Append(js, position, start - position).Append(text);
            position = end;
        }

        return sb.Append(js, position, js.Length - position).ToString();
    }

    private static JsonObject? TryReadMeta(Declaration declaration)
    {
        if (declaration is not VariableDeclaration variables)
        {
            return null;
        }

        foreach (var declarator in variables.Declarations)
        {
            if (declarator.Id is Identifier { Name: "meta" })
            {
                if (variables.Kind != VariableDeclarationKind.Const)
                {
                    throw Error(declarator, "meta must be declared with const");
                }

                return declarator.Init is ObjectExpression literal
                    ? (JsonObject)StaticValue(literal)!
                    : throw Error(declarator, "meta must be an object literal");
            }
        }

        return null;
    }

    private static JsonNode? StaticValue(Node node) => node switch
    {
        StringLiteral s => JsonValue.Create(s.Value),
        NumericLiteral n => JsonValue.Create(n.Value),
        BooleanLiteral b => JsonValue.Create(b.Value),
        NullLiteral => null,
        UnaryExpression { Operator: Operator.UnaryNegation, Argument: NumericLiteral n } => JsonValue.Create(-n.Value),
        TemplateLiteral { Expressions.Count: 0 } t => JsonValue.Create(t.Quasis[0].Value.Cooked),
        ArrayExpression array => new JsonArray([.. array.Elements.Select(e => e is null or SpreadElement ? throw Error(array, "meta arrays must be static") : StaticValue(e))]),
        ObjectExpression obj => StaticObject(obj),
        _ => throw Error(node, "meta must be a static literal (strings, numbers, booleans, arrays and objects only)"),
    };

    private static JsonObject StaticObject(ObjectExpression obj)
    {
        var result = new JsonObject();
        foreach (var member in obj.Properties)
        {
            if (member is not Property { Computed: false, Method: false, Shorthand: false, Kind: PropertyKind.Init } property)
            {
                throw Error(member, "meta must be a static literal (no spreads, methods, getters or shorthand)");
            }

            var key = property.Key switch
            {
                Identifier id => id.Name,
                StringLiteral s => s.Value,
                _ => throw Error(property, "meta keys must be identifiers or strings"),
            };
            result[key] = StaticValue(property.Value);
        }

        return result;
    }

    private static HandlerMeta ParseMeta(JsonObject raw)
    {
        var name = raw["name"] is JsonValue n && n.TryGetValue<string>(out var s) && s.Length is > 0 and <= 100 ? s
            : throw new EventScriptCompileException("meta.name must be a non-empty string.");
        var version = raw["version"] is JsonValue v && v.TryGetValue<double>(out var d) && d >= 1 && d <= int.MaxValue && d == Math.Floor(d) ? (int)d
            : throw new EventScriptCompileException("meta.version must be a positive integer.");
        var capabilities = new List<string>();
        switch (raw["capabilities"])
        {
            case null:
                break;
            case JsonArray array:
                foreach (var item in array)
                {
                    capabilities.Add(item is JsonValue c && c.TryGetValue<string>(out var cap) && cap.Length > 0 ? cap
                        : throw new EventScriptCompileException("meta.capabilities must be an array of non-empty strings."));
                }

                break;
            default:
                throw new EventScriptCompileException("meta.capabilities must be an array of strings.");
        }

        return new HandlerMeta(name, version, capabilities, raw);
    }

    private static EventScriptCompileException Error(Node node, string message)
    {
        var (line, column) = (node.Location.Start.Line, node.Location.Start.Column + 1);
        return new EventScriptCompileException(string.Create(CultureInfo.InvariantCulture, $"SyntaxError ({line}:{column}): {message}."));
    }

    /// <summary>Rejects dynamic imports, <c>import.meta</c>, <c>require(…)</c> and references to reserved <c>__noe_</c> names.</summary>
    private sealed class ForbiddenSyntaxWalker
    {
        public void Visit(Node root)
        {
            var stack = new Stack<Node>();
            stack.Push(root);
            while (stack.Count > 0)
            {
                var node = stack.Pop();
                switch (node)
                {
                    case ImportExpression:
                        throw Error(node, "dynamic import() is not allowed");
                    case MetaProperty { Meta.Name: "import" }:
                        throw Error(node, "import.meta is not allowed");
                    case CallExpression { Callee: Identifier { Name: "require" } }:
                        throw Error(node, "require() is not allowed");
                    case Identifier { Name: var name } when name.StartsWith("__noe_", StringComparison.Ordinal):
                        throw Error(node, $"'{name}' is reserved");
                }

                foreach (var child in node.ChildNodes)
                {
                    stack.Push(child);
                }
            }
        }
    }
}
