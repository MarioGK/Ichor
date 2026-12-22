using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Journals;

/// <summary>
/// Input payload for appending a single journal frame.
/// </summary>
public sealed record JournalFrameInput(string BodyJson, string? FrameId = null)
{
    public static JournalFrameInput FromNode(JsonNode? body, string? frameId = null)
        => new(NoeJsonConventions.Canonicalize(body), frameId);
}

/// <summary>
/// A single hash-chained JSONL journal frame matching the §5.9 schema:
/// <c>{ "v": 1, "frameId", "seq", "epoch", "gen", "prevSha256", "len", "sha256", "body" }</c>.
/// </summary>
public sealed record JournalFrame(
    int Version,
    string FrameId,
    long Seq,
    OwnerEpoch Epoch,
    JournalGeneration Generation,
    Sha256Digest PrevSha256,
    int BodyLength,
    Sha256Digest BodySha256,
    string CanonicalBodyJson)
{
    public const int CurrentVersion = 1;

    /// <summary>
    /// All-zero SHA-256 digest used as <c>prevSha256</c> for the genesis frame (<c>seq == 1</c>).
    /// </summary>
    public static readonly Sha256Digest GenesisPrevSha256 = new(new string('0', 64));
}

/// <summary>
/// A durable journal frame together with its byte offsets in the JSONL file and its chain line digest.
/// </summary>
public sealed record StoredJournalFrame(
    JournalFrame Frame,
    long ByteStart,
    long ByteEnd,
    Sha256Digest LineDigest);

/// <summary>
/// Reason a journal frame or trailing bytes failed verification during recovery or replication.
/// </summary>
public enum JournalQuarantineReason
{
    None,
    TruncatedLine,
    InvalidUtf8,
    InvalidJson,
    InvalidSchema,
    UnsupportedVersion,
    GenerationMismatch,
    EpochMismatch,
    SequenceMismatch,
    PrevSha256Mismatch,
    BodyLengthMismatch,
    BodySha256Mismatch,
    NonCanonicalBody
}

/// <summary>
/// Raised when journal frames or chunk bytes fail structural or cryptographic verification.
/// </summary>
public sealed class JournalVerificationException : IOException
{
    public JournalVerificationException(JournalQuarantineReason reason, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Reason = reason;
    }

    public JournalQuarantineReason Reason { get; }
}

internal readonly record struct EncodedJournalFrame(
    JournalFrame Frame,
    byte[] LineBytesWithNewline,
    Sha256Digest LineDigest);

internal readonly record struct ParsedJournalFrameResult(
    bool IsValid,
    JournalFrame? Frame,
    Sha256Digest LineDigest,
    JournalQuarantineReason FailureReason,
    string? FailureDetail);

internal static class JournalFrameCodec
{
    internal static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static EncodedJournalFrame Encode(
        string bodyJson,
        string? frameId,
        long seq,
        OwnerEpoch epoch,
        JournalGeneration generation,
        Sha256Digest prevSha256,
        int maxFrameLineBytes)
    {
        if (seq <= 0)
            throw new ArgumentOutOfRangeException(nameof(seq), seq, "Frame sequence number must be positive.");
        if (epoch.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(epoch), epoch.Value, "Owner epoch must be positive.");
        if (generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(generation), generation.Value, "Journal generation must be positive.");
        if (string.IsNullOrWhiteSpace(bodyJson))
            throw new ArgumentException("Frame body JSON must not be empty.", nameof(bodyJson));

        var resolvedFrameId = string.IsNullOrWhiteSpace(frameId)
            ? Guid.CreateVersion7().ToString("D")
            : ValidateFrameId(frameId);

        var validatedPrev = JournalPathGuard.ValidateDigest(prevSha256, nameof(prevSha256));
        if (seq == 1 && validatedPrev != JournalFrame.GenesisPrevSha256)
            throw new ArgumentException("Genesis frame (seq == 1) must use the all-zero prevSha256 digest.", nameof(prevSha256));

        var canonicalBody = NoeJsonConventions.Canonicalize(bodyJson);
        var canonicalBodyBytes = StrictUtf8.GetBytes(canonicalBody);
        var bodyDigest = Sha256Digest.Compute(canonicalBodyBytes);

        var buffer = new ArrayBufferWriter<byte>(canonicalBodyBytes.Length + 256);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("v", JournalFrame.CurrentVersion);
            writer.WriteString("frameId", resolvedFrameId);
            writer.WriteNumber("seq", seq);
            writer.WriteNumber("epoch", epoch.Value);
            writer.WriteNumber("gen", generation.Value);
            writer.WriteString("prevSha256", validatedPrev.Value);
            writer.WriteNumber("len", canonicalBodyBytes.Length);
            writer.WriteString("sha256", bodyDigest.Value);
            writer.WritePropertyName("body");
            writer.WriteRawValue(canonicalBodyBytes, skipInputValidation: true);
            writer.WriteEndObject();
        }

        var lineSpan = buffer.WrittenSpan;
        if (lineSpan.IndexOfAny((byte)'\n', (byte)'\r') >= 0)
            throw new InvalidOperationException("Encoded journal frame unexpectedly contained a line break.");

        if (lineSpan.Length + 1 > maxFrameLineBytes)
            throw new InvalidOperationException($"Encoded journal frame ({lineSpan.Length + 1} bytes) exceeds limit ({maxFrameLineBytes} bytes).");

        var lineDigest = Sha256Digest.Compute(lineSpan);
        var lineWithNewline = new byte[lineSpan.Length + 1];
        lineSpan.CopyTo(lineWithNewline);
        lineWithNewline[^1] = (byte)'\n';

        var frame = new JournalFrame(
            JournalFrame.CurrentVersion,
            resolvedFrameId,
            seq,
            epoch,
            generation,
            validatedPrev,
            canonicalBodyBytes.Length,
            bodyDigest,
            canonicalBody);

        return new EncodedJournalFrame(frame, lineWithNewline, lineDigest);
    }

    public static ParsedJournalFrameResult TryParseAndVerifyLine(
        ReadOnlySpan<byte> lineBytesWithoutNewline,
        JournalGeneration expectedGeneration,
        long expectedSeq,
        Sha256Digest expectedPrevSha256,
        OwnerEpoch? expectedEpoch = null,
        OwnerEpoch? maxAllowedEpoch = null) =>
        TryParseAndVerifyLine(
            lineBytesWithoutNewline.ToArray().AsMemory(),
            expectedGeneration,
            expectedSeq,
            expectedPrevSha256,
            expectedEpoch,
            maxAllowedEpoch);

    public static ParsedJournalFrameResult TryParseAndVerifyLine(
        ReadOnlyMemory<byte> lineBytesWithoutNewline,
        JournalGeneration expectedGeneration,
        long expectedSeq,
        Sha256Digest expectedPrevSha256,
        OwnerEpoch? expectedEpoch = null,
        OwnerEpoch? maxAllowedEpoch = null)
    {
        ReadOnlySpan<byte> lineSpan = lineBytesWithoutNewline.Span;
        if (lineSpan.IsEmpty)
            return Fail(JournalQuarantineReason.InvalidJson, "Empty journal frame line.");

        if (lineSpan.IndexOfAny((byte)'\r', (byte)'\n') >= 0)
            return Fail(JournalQuarantineReason.InvalidSchema, "Journal frame line contains CR or LF control bytes.");

        try
        {
            _ = StrictUtf8.GetCharCount(lineSpan);
        }
        catch (DecoderFallbackException ex)
        {
            return Fail(JournalQuarantineReason.InvalidUtf8, $"Invalid UTF-8 bytes in journal frame: {ex.Message}");
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(
                lineBytesWithoutNewline,
                new JsonDocumentOptions { AllowDuplicateProperties = false, CommentHandling = JsonCommentHandling.Disallow });
        }
        catch (JsonException ex)
        {
            return Fail(JournalQuarantineReason.InvalidJson, $"Malformed JSON in journal frame: {ex.Message}");
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return Fail(JournalQuarantineReason.InvalidSchema, "Journal frame root must be a JSON object.");

            int propertyCount = 0;
            bool hasV = false, hasFrameId = false, hasSeq = false, hasEpoch = false, hasGen = false;
            bool hasPrevSha256 = false, hasLen = false, hasSha256 = false, hasBody = false;

            int version = 0;
            string? frameId = null;
            long seq = 0;
            long epochValue = 0;
            long genValue = 0;
            string? prevSha256Raw = null;
            int bodyLen = -1;
            string? bodySha256Raw = null;
            JsonElement bodyElement = default;

            foreach (var prop in root.EnumerateObject())
            {
                propertyCount++;
                switch (prop.Name)
                {
                    case "v":
                        if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt32(out version))
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'v' must be an integer.");
                        hasV = true;
                        break;
                    case "frameId":
                        if (prop.Value.ValueKind != JsonValueKind.String)
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'frameId' must be a string.");
                        frameId = prop.Value.GetString();
                        hasFrameId = true;
                        break;
                    case "seq":
                        if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt64(out seq))
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'seq' must be an integer.");
                        hasSeq = true;
                        break;
                    case "epoch":
                        if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt64(out epochValue))
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'epoch' must be an integer.");
                        hasEpoch = true;
                        break;
                    case "gen":
                        if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt64(out genValue))
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'gen' must be an integer.");
                        hasGen = true;
                        break;
                    case "prevSha256":
                        if (prop.Value.ValueKind != JsonValueKind.String)
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'prevSha256' must be a string.");
                        prevSha256Raw = prop.Value.GetString();
                        hasPrevSha256 = true;
                        break;
                    case "len":
                        if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt32(out bodyLen))
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'len' must be a non-negative integer.");
                        hasLen = true;
                        break;
                    case "sha256":
                        if (prop.Value.ValueKind != JsonValueKind.String)
                            return Fail(JournalQuarantineReason.InvalidSchema, "Field 'sha256' must be a string.");
                        bodySha256Raw = prop.Value.GetString();
                        hasSha256 = true;
                        break;
                    case "body":
                        bodyElement = prop.Value;
                        hasBody = true;
                        break;
                    default:
                        return Fail(JournalQuarantineReason.InvalidSchema, $"Unexpected property '{prop.Name}' in journal frame.");
                }
            }

            if (propertyCount != 9 || !hasV || !hasFrameId || !hasSeq || !hasEpoch || !hasGen || !hasPrevSha256 || !hasLen || !hasSha256 || !hasBody)
                return Fail(JournalQuarantineReason.InvalidSchema, "Journal frame is missing one or more required §5.9 properties.");

            if (version != JournalFrame.CurrentVersion)
                return Fail(JournalQuarantineReason.UnsupportedVersion, $"Unsupported journal frame version '{version}'.");

            if (string.IsNullOrWhiteSpace(frameId) || HasForbiddenFrameIdChars(frameId))
                return Fail(JournalQuarantineReason.InvalidSchema, "Field 'frameId' is empty or contains invalid characters.");

            if (genValue != expectedGeneration.Value)
                return Fail(JournalQuarantineReason.GenerationMismatch, $"Expected generation {expectedGeneration.Value}, got {genValue}.");

            if (seq <= 0 || seq != expectedSeq)
                return Fail(JournalQuarantineReason.SequenceMismatch, $"Expected sequence {expectedSeq}, got {seq}.");

            if (epochValue <= 0)
                return Fail(JournalQuarantineReason.InvalidSchema, $"Field 'epoch' must be positive, got {epochValue}.");

            var epoch = new OwnerEpoch(epochValue);
            if (expectedEpoch is { } reqEpoch && epoch != reqEpoch)
                return Fail(JournalQuarantineReason.EpochMismatch, $"Expected epoch {reqEpoch.Value}, got {epoch.Value}.");
            if (maxAllowedEpoch is { } maxEpoch && epoch > maxEpoch)
                return Fail(JournalQuarantineReason.EpochMismatch, $"Frame epoch {epoch.Value} exceeds ownership epoch {maxEpoch.Value}.");

            if (!Sha256Digest.TryParse(prevSha256Raw, out var prevSha256) || !string.Equals(prevSha256Raw, prevSha256.Value, StringComparison.Ordinal))
                return Fail(JournalQuarantineReason.PrevSha256Mismatch, "Field 'prevSha256' is not a canonical lowercase SHA-256 hex digest.");

            if (prevSha256 != expectedPrevSha256)
                return Fail(JournalQuarantineReason.PrevSha256Mismatch, $"Hash chain broken at seq {seq}: expected prevSha256 '{expectedPrevSha256.Value}', got '{prevSha256.Value}'.");

            if (bodyLen < 0)
                return Fail(JournalQuarantineReason.BodyLengthMismatch, $"Field 'len' must be non-negative, got {bodyLen}.");

            if (!Sha256Digest.TryParse(bodySha256Raw, out var declaredBodySha256) || !string.Equals(bodySha256Raw, declaredBodySha256.Value, StringComparison.Ordinal))
                return Fail(JournalQuarantineReason.BodySha256Mismatch, "Field 'sha256' is not a canonical lowercase SHA-256 hex digest.");

            string rawBodyText = bodyElement.GetRawText();
            string canonicalBodyText;
            try
            {
                canonicalBodyText = NoeJsonConventions.Canonicalize(rawBodyText);
            }
            catch (JsonException ex)
            {
                return Fail(JournalQuarantineReason.InvalidJson, $"Unable to canonicalize frame body: {ex.Message}");
            }

            if (!string.Equals(rawBodyText, canonicalBodyText, StringComparison.Ordinal))
                return Fail(JournalQuarantineReason.NonCanonicalBody, "Frame body is not in canonical JSON form.");

            var canonicalBodyBytes = StrictUtf8.GetBytes(canonicalBodyText);
            if (canonicalBodyBytes.Length != bodyLen)
                return Fail(JournalQuarantineReason.BodyLengthMismatch, $"Declared body length {bodyLen} does not match actual byte length {canonicalBodyBytes.Length}.");

            var actualBodySha256 = Sha256Digest.Compute(canonicalBodyBytes);
            if (actualBodySha256 != declaredBodySha256)
                return Fail(JournalQuarantineReason.BodySha256Mismatch, $"Body SHA-256 mismatch at seq {seq}: expected '{declaredBodySha256.Value}', computed '{actualBodySha256.Value}'.");

            var lineDigest = Sha256Digest.Compute(lineSpan);
            var frame = new JournalFrame(
                version,
                frameId,
                seq,
                epoch,
                expectedGeneration,
                prevSha256,
                bodyLen,
                declaredBodySha256,
                canonicalBodyText);

            return new ParsedJournalFrameResult(true, frame, lineDigest, JournalQuarantineReason.None, null);
        }
    }

    private static string ValidateFrameId(string frameId)
    {
        if (HasForbiddenFrameIdChars(frameId))
            throw new ArgumentException("FrameId contains control or whitespace characters.", nameof(frameId));
        return frameId;
    }

    private static bool HasForbiddenFrameIdChars(string frameId)
    {
        foreach (char ch in frameId)
        {
            if (char.IsControl(ch) || char.IsWhiteSpace(ch))
                return true;
        }
        return false;
    }

    private static ParsedJournalFrameResult Fail(JournalQuarantineReason reason, string detail)
        => new(false, null, default, reason, detail);
}
