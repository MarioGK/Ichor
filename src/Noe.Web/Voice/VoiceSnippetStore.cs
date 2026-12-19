using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Voice;

public sealed class VoiceSnippetStore(string dataDir, VoiceOptions options)
{
    private readonly string _root = Path.Combine(Path.GetFullPath(dataDir), "voice-snippets");
    private static readonly Dictionary<string, string> Types = new()
    {
        ["audio/wav"] = ".wav", ["audio/webm"] = ".webm", ["audio/ogg"] = ".ogg",
        ["audio/mp4"] = ".m4a", ["audio/mpeg"] = ".mp3"
    };
    public static IReadOnlyList<string> SupportedMediaTypes { get; } = Types.Keys.ToArray();

    public async Task<VoiceSnippetDto> SaveAsync(WorkspaceId workspaceId, Stream audio, string? fileName,
        string mediaType, CancellationToken ct = default)
    {
        var clip = await ReadAudioAsync(audio, fileName, mediaType, options.MaxAudioBytes, ct);
        var directory = DirectoryFor(workspaceId);
        Directory.CreateDirectory(directory);
        if (IsLink(directory)) throw new InvalidDataException();
        var id = Guid.NewGuid().ToString("N");
        var name = id + clip.Extension;
        var path = Path.Combine(directory, name);
        var temp = path + ".tmp";
        try
        {
            await File.WriteAllBytesAsync(temp, clip.Bytes, ct);
            File.Move(temp, path);
        }
        finally { File.Delete(temp); }
        return Describe(id, new FileInfo(path), clip.Type);
    }

    public bool TryResolvePath(WorkspaceId workspaceId, string snippetId, out string fullPath, out VoiceSnippetDto metadata)
    {
        fullPath = "";
        metadata = null!;
        if (workspaceId == default || snippetId is not { Length: 32 } ||
            snippetId.AsSpan().ContainsAnyExcept("0123456789abcdef")) return false;
        var directory = DirectoryFor(workspaceId);
        if (!Directory.Exists(directory) || IsLink(directory)) return false;
        foreach (var (mediaType, extension) in Types)
        {
            var file = new FileInfo(Path.Combine(directory, snippetId + extension));
            if (!file.Exists || file.LinkTarget is not null || file.Length <= 0 || file.Length > options.MaxAudioBytes) continue;
            fullPath = file.FullName;
            metadata = Describe(snippetId, file, mediaType);
            return true;
        }
        return false;
    }

    private string DirectoryFor(WorkspaceId workspace)
    {
        // WorkspaceId is opaque and may contain separators. Reserve '~' for encoded identifiers.
        var id = workspace.Value;
        ArgumentException.ThrowIfNullOrEmpty(id);
        if (id.Length > 128 || id.AsSpan().ContainsAnyExcept("abcdefghijklmnopqrstuvwxyz0123456789-_"))
            id = "~" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
        return Path.Combine(_root, id);
    }

    private bool IsLink(string directory) => new DirectoryInfo(_root).LinkTarget is not null ||
        new DirectoryInfo(directory).LinkTarget is not null;

    private static VoiceSnippetDto Describe(string id, FileInfo file, string type) =>
        new(id, file.Name, type, file.Length, null, "/api/voice/snippets/" + id, file.CreationTimeUtc);

    internal static async Task<(ReadOnlyMemory<byte> Bytes, string Type, string Extension)> ReadAudioAsync(
        Stream stream, string? fileName, string mediaType, long limit, CancellationToken ct)
    {
        var type = mediaType.Split(';', 2)[0].Trim().ToLowerInvariant() switch
        {
            "audio/x-wav" or "audio/wave" or "audio/vnd.wave" => "audio/wav",
            "audio/x-m4a" or "audio/m4a" => "audio/mp4",
            "audio/mp3" => "audio/mpeg",
            var value => value
        };
        if (!Types.TryGetValue(type, out var extension) || (fileName != null &&
            !string.Equals(Path.GetExtension(fileName), extension, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidDataException("Unsupported voice format.");
        if (stream.CanSeek && stream.Length - stream.Position > limit) throw new VoiceTooLargeException();
        using var content = new MemoryStream(stream.CanSeek ? (int)(stream.Length - stream.Position) : 0);
        var buffer = new byte[65536];
        while (await stream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, limit + 1 - content.Length)), ct) is > 0 and var n)
        {
            if (content.Length + n > limit) throw new VoiceTooLargeException();
            content.Write(buffer, 0, n);
        }
        var bytes = content.GetBuffer().AsMemory(0, (int)content.Length);
        if (!Matches(bytes.Span, type)) throw new InvalidDataException("Invalid audio recording.");
        return (bytes, type, extension);
    }

    private static bool Matches(ReadOnlySpan<byte> bytes, string type)
    {
        switch (type)
        {
            case "audio/wav":
                return bytes.Length >= 12 && bytes.StartsWith("RIFF"u8) && bytes[8..12].SequenceEqual("WAVE"u8);
            case "audio/ogg":
                var prefix = bytes[..Math.Min(512, bytes.Length)];
                return prefix.StartsWith("OggS"u8) && (prefix.IndexOf("OpusHead"u8) >= 0 || prefix.IndexOf("\u0001vorbis"u8) >= 0)
                    && bytes.IndexOf("theora"u8) < 0 && bytes.IndexOf("OVP80"u8) < 0 && bytes.IndexOf("video"u8) < 0;
            case "audio/webm":
                if (!bytes.StartsWith((ReadOnlySpan<byte>)[0x1a, 0x45, 0xdf, 0xa3])) return false;
                var header = bytes;
                var cluster = header.IndexOf((ReadOnlySpan<byte>)[0x1f, 0x43, 0xb6, 0x75]);
                if (cluster >= 0) header = header[..cluster];
                if (header.Length > 65536) return false;
                return header.IndexOf("V_"u8) < 0 && header.IndexOf((ReadOnlySpan<byte>)[0x83, 0x81, 1]) < 0 &&
                    (header.IndexOf("A_OPUS"u8) >= 0 || header.IndexOf("A_VORBIS"u8) >= 0);
            case "audio/mp4":
                if (bytes.Length < 12 || !bytes[4..8].SequenceEqual("ftyp"u8)) return false;
                return HasOnlyAudioTracks(bytes, 0);
            case "audio/mpeg":
                if (bytes.StartsWith("ID3"u8))
                {
                    if (bytes.Length < 10 || bytes[3] is < 2 or > 4 || bytes[4] == 255 ||
                        (bytes[5] & (255 >> bytes[3])) != 0 || bytes[6..10].ContainsAnyInRange((byte)128, byte.MaxValue)) return false;
                    var size = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
                    var start = 10 + size + ((bytes[5] & 16) == 0 ? 0 : 10);
                    if (start > bytes.Length) return false;
                    bytes = bytes[start..];
                }
                return bytes.Length >= 4 && (BinaryPrimitives.ReadUInt16BigEndian(bytes) & 0xffe6) == 0xffe2 &&
                    (bytes[1] & 24) != 8 && (bytes[2] >> 4) is > 0 and < 15 && (bytes[2] & 12) != 12 && (bytes[3] & 3) != 2;
            default: return false;
        }
    }
    // Walk the ISO BMFF boxes instead of searching compressed media for handler names.
    // A track must identify itself as audio in moov/trak/mdia/hdlr.
    private static bool HasOnlyAudioTracks(ReadOnlySpan<byte> boxes, int depth)
    {
        ReadOnlySpan<byte> expected = depth switch { 0 => "moov"u8, 1 => "trak"u8, 2 => "mdia"u8, _ => "hdlr"u8 };
        var found = false;
        while (!boxes.IsEmpty)
        {
            if (boxes.Length < 8) return false;
            var header = 8;
            ulong size = BinaryPrimitives.ReadUInt32BigEndian(boxes);
            if (size == 0) size = (ulong)boxes.Length;
            else if (size == 1)
            {
                if (boxes.Length < 16) return false;
                header = 16;
                size = BinaryPrimitives.ReadUInt64BigEndian(boxes[8..]);
            }
            if (size < (ulong)header || size > (ulong)boxes.Length) return false;
            if (boxes[4..8].SequenceEqual(expected))
            {
                var payload = boxes[header..(int)size];
                if (depth < 3)
                {
                    if (!HasOnlyAudioTracks(payload, depth + 1)) return false;
                }
                else if (payload.Length < 12 || !payload[8..12].SequenceEqual("soun"u8)) return false;
                found = true;
            }
            boxes = boxes[(int)size..];
        }
        return found;
    }
}

internal sealed class VoiceTooLargeException : IOException;
