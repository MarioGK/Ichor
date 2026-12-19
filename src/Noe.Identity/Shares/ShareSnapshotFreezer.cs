using System.Buffers;
using System.Buffers.Binary;
using System.Collections.Immutable;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Masking;

namespace Noe.Identity.Shares;

/// <summary>
/// <see cref="ISecretRedactor"/> over a masker factory, such as the vault's snapshot masker
/// (<c>VaultService.CreateSnapshotMasker</c>), so every vault value and its encoded forms are redacted.
/// One masker per input keeps chunk carry state from leaking across fields.
/// </summary>
public sealed class DelegateSecretRedactor : ISecretRedactor
{
    private readonly Func<StreamingSecretMasker> _createMasker;
    private readonly int _chunkSize;

    public DelegateSecretRedactor(Func<StreamingSecretMasker> createMasker, int chunkSize = 4096)
    {
        _createMasker = createMasker ?? throw new ArgumentNullException(nameof(createMasker));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(chunkSize);
        _chunkSize = chunkSize;
    }

    public ValueTask<string> RedactAsync(string input, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(input))
        {
            return ValueTask.FromResult(input);
        }

        var masker = _createMasker();
        var builder = new StringBuilder(input.Length);
        ReadOnlySpan<char> remaining = input.AsSpan();
        while (!remaining.IsEmpty)
        {
            int take = Math.Min(_chunkSize, remaining.Length);
            builder.Append(masker.ProcessChunk(remaining[..take]));
            remaining = remaining[take..];
        }

        builder.Append(masker.Flush());
        return ValueTask.FromResult(builder.ToString());
    }
}

/// <summary>
/// <see cref="ISecretRedactor"/> adapter backed by <see cref="StreamingSecretMasker"/>.
/// Creates a fresh masker instance per input string so cross-chunk carry state never leaks across fields.
/// </summary>
public sealed class StreamingSecretMaskerRedactor : ISecretRedactor
{
    private readonly Func<CancellationToken, ValueTask<IReadOnlyCollection<string>>> _secretProvider;
    private readonly int _chunkSize;

    public StreamingSecretMaskerRedactor(IEnumerable<string> secrets, int chunkSize = 4096)
    {
        ArgumentNullException.ThrowIfNull(secrets);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(chunkSize);

        string[] snapshot = [.. secrets];
        _secretProvider = _ => ValueTask.FromResult<IReadOnlyCollection<string>>(snapshot);
        _chunkSize = chunkSize;
    }

    public StreamingSecretMaskerRedactor(
        Func<CancellationToken, ValueTask<IReadOnlyCollection<string>>> secretProvider,
        int chunkSize = 4096)
    {
        _secretProvider = secretProvider ?? throw new ArgumentNullException(nameof(secretProvider));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(chunkSize);
        _chunkSize = chunkSize;
    }

    public async ValueTask<string> RedactAsync(string input, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(input))
        {
            return input;
        }

        IReadOnlyCollection<string> secrets = await _secretProvider(ct).ConfigureAwait(false);
        if (secrets.Count == 0)
        {
            return input;
        }

        var masker = new StreamingSecretMasker(secrets);
        var builder = new StringBuilder(input.Length);
        ReadOnlySpan<char> remaining = input.AsSpan();

        while (!remaining.IsEmpty)
        {
            int take = Math.Min(_chunkSize, remaining.Length);
            builder.Append(masker.ProcessChunk(remaining[..take]));
            remaining = remaining[take..];
        }

        builder.Append(masker.Flush());
        return builder.ToString();
    }
}

/// <summary>
/// Freezes live source documents into immutable, sanitized, secret-redacted snapshot payloads
/// before computing <see cref="Sha256Digest"/> content digests.
/// </summary>
public sealed class ShareSnapshotFreezer
{
    public const string RedactorNotConfiguredMessage =
        "Share snapshots cannot be frozen without a configured secret redactor.";

    private static readonly byte[] DigestDomainTag = "Noe.ShareSnapshot.Content.v2"u8.ToArray();
    private readonly ISecretRedactor _redactor;
    private readonly bool _allowUnredactedForTesting;

    /// <param name="redactor">The secret redactor. Without a configured one, freezing fails closed.</param>
    /// <param name="allowUnredactedForTesting">Test-only opt-in that permits an unconfigured redactor. Never set it in production.</param>
    public ShareSnapshotFreezer(ISecretRedactor? redactor = null, bool allowUnredactedForTesting = false)
    {
        _redactor = redactor ?? NoOpSecretRedactor.Instance;
        _allowUnredactedForTesting = allowUnredactedForTesting;
    }

    /// <summary>Whether <see cref="FreezeAsync"/> will run: a configured redactor, or the explicit test opt-in.</summary>
    public bool CanFreeze => _redactor.IsConfigured || _allowUnredactedForTesting;

    public async ValueTask<FrozenShareSnapshotContent> FreezeAsync(
        ShareSnapshotId snapshotId,
        WorkspaceId workspaceId,
        ShareSnapshotKind kind,
        ShareSnapshotSourceDocument source,
        DateTimeOffset frozenAt,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(source);
        if (!CanFreeze)
        {
            throw new InvalidOperationException(RedactorNotConfiguredMessage);
        }

        string title = await _redactor.RedactAsync(source.Title ?? string.Empty, ct).ConfigureAwait(false);
        string sourceRef = await _redactor.RedactAsync(source.SourceRef ?? string.Empty, ct).ConfigureAwait(false);

        // Snapshot live items immediately before awaiting any async hooks.
        ShareSnapshotSourceItem[] rawItems = source.Items is null ? [] : [.. source.Items];
        var frozenItems = ImmutableArray.CreateBuilder<FrozenShareSnapshotItem>(rawItems.Length);

        foreach (ShareSnapshotSourceItem item in rawItems)
        {
            if (item is null || ShouldStrip(item))
            {
                continue;
            }

            string author = await _redactor.RedactAsync(item.Author ?? string.Empty, ct).ConfigureAwait(false);
            string body = await _redactor.RedactAsync(item.Body ?? string.Empty, ct).ConfigureAwait(false);

            var metadataBuilder = ImmutableDictionary.CreateBuilder<string, string>(StringComparer.Ordinal);
            if (item.Metadata is not null)
            {
                KeyValuePair<string, string>[] pairs = [.. item.Metadata];
                foreach (var (key, value) in pairs.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
                {
                    if (key is null)
                    {
                        continue;
                    }

                    string redactedKey = await _redactor.RedactAsync(key, ct).ConfigureAwait(false);
                    string redactedValue = await _redactor.RedactAsync(value ?? string.Empty, ct).ConfigureAwait(false);
                    metadataBuilder[redactedKey] = redactedValue;
                }
            }

            frozenItems.Add(new FrozenShareSnapshotItem(
                item.Kind,
                author,
                body,
                item.CreatedAt,
                metadataBuilder.ToImmutable()));
        }

        ImmutableArray<FrozenShareSnapshotItem> items = frozenItems.ToImmutable();

        // Never trust caller-rendered bodies: they bypass item stripping. Render from the filtered, redacted items,
        // then redact the rendered output once more in case encoding produced a registered form (T15-M2).
        string? frozenJson = source.JsonBody is null
            ? null
            : await _redactor.RedactAsync(RenderReadOnlyJson(title, items), ct).ConfigureAwait(false);

        string frozenHtml = await _redactor.RedactAsync(RenderReadOnlyHtml(title, items), ct).ConfigureAwait(false);

        Sha256Digest contentDigest = ComputeContentDigest(
            snapshotId,
            workspaceId,
            frozenAt,
            kind,
            sourceRef,
            title,
            items,
            frozenHtml,
            frozenJson);

        return new FrozenShareSnapshotContent(
            snapshotId,
            workspaceId,
            kind,
            sourceRef,
            title,
            items,
            frozenHtml,
            frozenJson,
            contentDigest,
            frozenAt);
    }

    private static bool ShouldStrip(ShareSnapshotSourceItem item) =>
        item.IsAside ||
        item.IsPrivate ||
        item.IsSecretRequest ||
        item.Kind is ShareSnapshotItemKind.Aside
            or ShareSnapshotItemKind.PrivateNote
            or ShareSnapshotItemKind.SecretRequest;

    private static string RenderReadOnlyHtml(string title, ImmutableArray<FrozenShareSnapshotItem> items)
    {
        var sb = new StringBuilder(512);
        sb.Append("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">");
        sb.Append("<title>");
        sb.Append(WebUtility.HtmlEncode(title));
        sb.Append("</title>");
        sb.Append("<style>body{font-family:system-ui,sans-serif;background:#000;color:#f5f5f5;margin:1.5rem}");
        sb.Append("article{border:1px solid #1f1f1f;border-radius:8px;padding:0.75rem 1rem;margin-bottom:0.75rem}");
        sb.Append("header{color:#9ca3af;font-size:0.85rem;margin-bottom:0.25rem}pre{white-space:pre-wrap;margin:0}</style>");
        sb.Append("</head><body><h1>");
        sb.Append(WebUtility.HtmlEncode(title));
        sb.Append("</h1>");

        foreach (FrozenShareSnapshotItem item in items)
        {
            sb.Append("<article data-kind=\"");
            sb.Append(WebUtility.HtmlEncode(item.Kind.ToString()));
            sb.Append("\"><header>");
            sb.Append(WebUtility.HtmlEncode(item.Author));
            sb.Append(" · ");
            sb.Append(WebUtility.HtmlEncode(item.CreatedAt.ToUniversalTime().ToString("O")));
            sb.Append("</header><pre>");
            sb.Append(WebUtility.HtmlEncode(item.Body));
            sb.Append("</pre></article>");
        }

        sb.Append("</body></html>");
        return sb.ToString();
    }

    private static string RenderReadOnlyJson(string title, ImmutableArray<FrozenShareSnapshotItem> items)
    {
        var buffer = new ArrayBufferWriter<byte>(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("title", title);
            writer.WriteStartArray("items");
            foreach (FrozenShareSnapshotItem item in items)
            {
                writer.WriteStartObject();
                writer.WriteString("kind", item.Kind.ToString());
                writer.WriteString("author", item.Author);
                writer.WriteString("body", item.Body);
                writer.WriteString("createdAt", item.CreatedAt.ToUniversalTime());
                writer.WriteStartObject("metadata");
                foreach (string key in item.Metadata.Keys.OrderBy(static k => k, StringComparer.Ordinal))
                {
                    writer.WriteString(key, item.Metadata[key]);
                }

                writer.WriteEndObject();
                writer.WriteEndObject();
            }

            writer.WriteEndArray();
            writer.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    internal static Sha256Digest ComputeContentDigest(
        ShareSnapshotId snapshotId,
        WorkspaceId workspaceId,
        DateTimeOffset frozenAt,
        ShareSnapshotKind kind,
        string sourceRef,
        string title,
        ImmutableArray<FrozenShareSnapshotItem> items,
        string frozenHtml,
        string? frozenJson)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        AppendLengthPrefixed(hash, DigestDomainTag);
        // Identical rendered pages can belong to distinct snapshots. Their persisted envelopes
        // must never alias because the serving endpoint verifies both IDs.
        AppendLengthPrefixed(hash, snapshotId.Value);
        AppendLengthPrefixed(hash, workspaceId.Value);
        AppendInt64(hash, frozenAt.UtcTicks);
        AppendInt32(hash, (int)kind);
        AppendLengthPrefixed(hash, sourceRef);
        AppendLengthPrefixed(hash, title);
        AppendInt32(hash, items.Length);

        foreach (FrozenShareSnapshotItem item in items)
        {
            AppendInt32(hash, (int)item.Kind);
            AppendLengthPrefixed(hash, item.Author);
            AppendLengthPrefixed(hash, item.Body);
            AppendInt64(hash, item.CreatedAt.ToUnixTimeMilliseconds());

            string[] keys = [.. item.Metadata.Keys.OrderBy(static k => k, StringComparer.Ordinal)];
            AppendInt32(hash, keys.Length);
            foreach (string key in keys)
            {
                AppendLengthPrefixed(hash, key);
                AppendLengthPrefixed(hash, item.Metadata[key]);
            }
        }

        AppendLengthPrefixed(hash, frozenHtml);
        AppendInt32(hash, frozenJson is null ? 0 : 1);
        if (frozenJson is not null)
        {
            AppendLengthPrefixed(hash, frozenJson);
        }

        Span<byte> digest = stackalloc byte[32];
        hash.GetHashAndReset(digest);
        return new Sha256Digest(Convert.ToHexStringLower(digest));
    }

    private static void AppendInt32(IncrementalHash hash, int value)
    {
        Span<byte> buffer = stackalloc byte[sizeof(int)];
        BinaryPrimitives.WriteInt32BigEndian(buffer, value);
        hash.AppendData(buffer);
    }

    private static void AppendInt64(IncrementalHash hash, long value)
    {
        Span<byte> buffer = stackalloc byte[sizeof(long)];
        BinaryPrimitives.WriteInt64BigEndian(buffer, value);
        hash.AppendData(buffer);
    }

    private static void AppendLengthPrefixed(IncrementalHash hash, ReadOnlySpan<byte> bytes)
    {
        AppendInt32(hash, bytes.Length);
        hash.AppendData(bytes);
    }

    private static void AppendLengthPrefixed(IncrementalHash hash, string text) =>
        AppendLengthPrefixed(hash, Encoding.UTF8.GetBytes(text));
}
