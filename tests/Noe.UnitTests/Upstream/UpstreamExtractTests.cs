using System.Text;
using System.Text.Json;
using Noe.Upstream.Extract;

namespace Noe.UnitTests.Upstream;

public sealed class UpstreamExtractTests
{
    [Fact]
    public void Base32_MatchesRfc4648UnpaddedVectors()
    {
        Assert.Equal("", FleetBase32.Encode([]));
        Assert.Equal("MY", FleetBase32.Encode("f"u8));
        Assert.Equal("MZXQ", FleetBase32.Encode("fo"u8));
        Assert.Equal("MZXW6", FleetBase32.Encode("foo"u8));
        Assert.Equal("MZXW6YQ", FleetBase32.Encode("foob"u8));
        Assert.Equal("MZXW6YTB", FleetBase32.Encode("fooba"u8));
        Assert.Equal("MZXW6YTBOI", FleetBase32.Encode("foobar"u8));

        var large = new byte[200];
        Array.Fill(large, (byte)0xAB);
        var encoded = FleetBase32.Encode(large);
        Assert.Equal((large.Length * 8 + 4) / 5, encoded.Length);
        Assert.All(encoded, ch => Assert.Contains(ch, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"));
    }

    [Fact]
    public void AtomicFiles_WriteCreateAndRestrictOnUnix()
    {
        var root = CreateTempDirectory();
        try
        {
            var dir = Path.Combine(root, "private");
            var file = Path.Combine(dir, "state.bin");

            Assert.True(FleetAtomicFiles.TryWriteNew(file, "first"u8));
            Assert.False(FleetAtomicFiles.TryWriteNew(file, "second"u8));
            Assert.Equal("first", File.ReadAllText(file));

            FleetAtomicFiles.WriteAtomically(file, "updated"u8);
            Assert.Equal("updated", File.ReadAllText(file));

            Assert.Empty(Directory.GetFiles(dir, "*.tmp"));

            if (!OperatingSystem.IsWindows())
            {
                var dirMode = File.GetUnixFileMode(dir);
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, dirMode);
                Assert.Equal(FleetAtomicFiles.OwnerOnlyFile, File.GetUnixFileMode(file));

                File.SetUnixFileMode(file, FleetAtomicFiles.OwnerOnlyFile | UnixFileMode.GroupRead);
                FleetAtomicFiles.RestrictToOwner(file);
                Assert.Equal(FleetAtomicFiles.OwnerOnlyFile, File.GetUnixFileMode(file));
            }
        }
        finally
        {
            FleetMoveTransfer.DeleteDirectoryQuietly(root);
        }
    }

    [Fact]
    public void MachineLabels_ValidatesDeduplicatesAndPersists()
    {
        Assert.True(FleetMachineLabels.IsLabel("gpu:a100_v2-prod.1"));
        Assert.False(FleetMachineLabels.IsLabel(""));
        Assert.False(FleetMachineLabels.IsLabel("has space"));
        Assert.False(FleetMachineLabels.IsLabel("bad/label"));
        Assert.False(FleetMachineLabels.IsLabel(new string('a', FleetMachineLabels.MaxLength + 1)));

        var normalized = FleetMachineLabels.Normalize(["  gpu ", "GPU", "always-on", "prod"]);
        Assert.Equal(["gpu", "always-on", "prod"], normalized);

        Assert.Throws<ArgumentException>(() => FleetMachineLabels.Normalize(["bad label"]));
        Assert.Throws<ArgumentException>(() =>
            FleetMachineLabels.Normalize(Enumerable.Range(0, FleetMachineLabels.MaxLabels + 1).Select(i => $"l{i}")));

        var root = CreateTempDirectory();
        try
        {
            Assert.Empty(FleetMachineLabels.Read(Path.Combine(root, "missing")));

            var written = FleetMachineLabels.Write(root, ["fast", "FAST", "linux"]);
            Assert.Equal(["fast", "linux"], written);
            Assert.Equal(["fast", "linux"], FleetMachineLabels.Read(root));

            File.WriteAllText(Path.Combine(root, FleetMachineLabels.FileName), "{not-json");
            Assert.Empty(FleetMachineLabels.Read(root));
        }
        finally
        {
            FleetMoveTransfer.DeleteDirectoryQuietly(root);
        }
    }

    [Fact]
    public void MoveTransfer_ValidatesIdsOffersChunksAndOffsets()
    {
        Assert.True(FleetMoveTransfer.IsValidMoveId("move_01-AZ"));
        Assert.False(FleetMoveTransfer.IsValidMoveId(""));
        Assert.False(FleetMoveTransfer.IsValidMoveId("../bad"));
        Assert.False(FleetMoveTransfer.IsValidMoveId(new string('a', FleetMoveLimits.MaxMoveIdLength + 1)));
        Assert.Throws<ArgumentException>(() => FleetMoveTransfer.ValidateMoveId("bad id"));

        var validHash = FleetMoveTransfer.ComputeSha256Hex("hello"u8);
        Assert.True(FleetMoveTransfer.IsValidSha256Hex(validHash));
        Assert.False(FleetMoveTransfer.IsValidSha256Hex(validHash[..63]));
        Assert.False(FleetMoveTransfer.IsValidSha256Hex(new string('g', 64)));

        var probe = new FleetMoveOffer("m1", "s1", "Title", "src", "github.com/o/r", ".", "main", null, null, 0, "", Probe: true);
        Assert.True(FleetMoveTransfer.TryValidateOffer(probe, out var error));
        Assert.Null(error);

        var full = probe with { Probe = false, ArchiveLength = 100, ArchiveSha256 = validHash };
        Assert.True(FleetMoveTransfer.TryValidateOffer(full, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { ArchiveLength = 0 }, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { ArchiveLength = FleetMoveLimits.MaximumArchiveBytes + 1 }, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { ArchiveSha256 = "nope" }, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { RepositoryKey = "" }, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { RelativeFolder = " " }, out _));
        Assert.False(FleetMoveTransfer.TryValidateOffer(full with { SessionId = "" }, out _));

        var payload = "chunk-bytes"u8.ToArray();
        var chunk = new FleetMoveChunk("m1", 0, Convert.ToBase64String(payload));
        Assert.True(FleetMoveTransfer.TryDecodeChunk(chunk, 100, 0, out var decoded, out error));
        Assert.Null(error);
        Assert.Equal(payload, decoded);

        Assert.False(FleetMoveTransfer.TryDecodeChunk(chunk with { Data = "%%%not-base64%%%" }, 100, 0, out _, out _));
        Assert.False(FleetMoveTransfer.TryDecodeChunk(chunk with { Data = "" }, 100, 0, out _, out _));
        Assert.False(FleetMoveTransfer.TryDecodeChunk(chunk with { Offset = 5 }, 100, 4, out _, out _));
        Assert.False(FleetMoveTransfer.TryDecodeChunk(chunk with { Offset = -1 }, 100, 10, out _, out _));
        Assert.False(FleetMoveTransfer.TryDecodeChunk(chunk with { Offset = 95 }, 100, 95, out _, out _));

        var oversize = new byte[FleetMoveLimits.ChunkBytes + 1];
        Assert.False(FleetMoveTransfer.TryDecodeChunk(
            new FleetMoveChunk("m1", 0, Convert.ToBase64String(oversize)),
            oversize.Length * 2L,
            0,
            out _,
            out _));

        Assert.Equal(0, FleetMoveTransfer.ResolveResumeOffset(-5, 100));
        Assert.Equal(0, FleetMoveTransfer.ResolveResumeOffset(101, 100));
        Assert.Equal(42, FleetMoveTransfer.ResolveResumeOffset(42, 100));
        Assert.True(FleetMoveStates.IsFinal(FleetMoveStates.Finished));
        Assert.True(FleetMoveStates.IsFinal(FleetMoveStates.Aborted));
        Assert.False(FleetMoveStates.IsFinal(FleetMoveStates.Offered));
    }

    [Fact]
    public async Task MoveTransfer_PackStagedAsyncReusesExistingAndCleansUpOnFailure()
    {
        var root = CreateTempDirectory();
        try
        {
            var archivePath = Path.Combine(root, "bundle.zip");
            var calls = 0;

            var first = await FleetMoveTransfer.PackStagedAsync(archivePath, async (stream, ct) =>
            {
                calls++;
                await stream.WriteAsync("payload-v1"u8.ToArray(), ct);
            });
            var second = await FleetMoveTransfer.PackStagedAsync(archivePath, async (stream, ct) =>
            {
                calls++;
                await stream.WriteAsync("payload-v2"u8.ToArray(), ct);
            });

            Assert.Equal(1, calls);
            Assert.Equal(first, second);
            Assert.Equal("payload-v1".Length, first.Length);
            Assert.Equal(FleetMoveTransfer.ComputeSha256Hex("payload-v1"u8), first.Sha256Hex);
            Assert.Equal(first.Sha256Hex, await FleetMoveTransfer.ComputeArchiveSha256Async(archivePath));

            var failingPath = Path.Combine(root, "fail.zip");
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                FleetMoveTransfer.PackStagedAsync(failingPath, async (stream, ct) =>
                {
                    await stream.WriteAsync("partial"u8.ToArray(), ct);
                    throw new InvalidOperationException("boom");
                }));

            Assert.False(File.Exists(failingPath));
            Assert.Empty(Directory.GetFiles(root, "*.tmp"));
        }
        finally
        {
            FleetMoveTransfer.DeleteDirectoryQuietly(root);
        }
    }

    [Fact]
    public void RepositoryPaths_RejectsLocalUrlsAndTraversal()
    {
        var cloneRoot = Path.Combine(Path.GetTempPath(), "noe-clone-test");

        Assert.True(FleetRepositoryPaths.IsNetworkUrl("https://github.com/MarioGK/Noe.git"));
        Assert.True(FleetRepositoryPaths.IsNetworkUrl("http://git.internal/team/app"));
        Assert.True(FleetRepositoryPaths.IsNetworkUrl("ssh://git@github.com/MarioGK/Noe.git"));
        Assert.True(FleetRepositoryPaths.IsNetworkUrl("git://example.com/repo.git"));
        Assert.True(FleetRepositoryPaths.IsNetworkUrl("git@github.com:MarioGK/Noe.git"));

        Assert.False(FleetRepositoryPaths.IsNetworkUrl(null));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl(""));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl("file:///etc/passwd"));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl("/local/repo"));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl(@"git@host:foo\bar"));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl("git@host:foo bar"));
        Assert.False(FleetRepositoryPaths.IsNetworkUrl("https://example.com/" + new string('a', FleetRepositoryPaths.MaxUrlLength)));

        var resolved = FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/MarioGK/Noe.git", "github.com/MarioGK/Noe");
        Assert.Equal(Path.GetFullPath(Path.Combine(cloneRoot, "github.com", "MarioGK", "Noe")), resolved);

        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "file:///tmp/repo", "github.com/MarioGK/Noe"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", "github.com/../escape/r"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", "github.com/./r"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", "onlyone"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", "a//b"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", "a/b\0c"));
        Assert.Null(FleetRepositoryPaths.ResolveClonePath(cloneRoot, "https://github.com/o/r", @"a/b\c"));
    }

    [Fact]
    public void LiveToolPaths_NormalizesAndRejectsTraversal()
    {
        Assert.Null(LiveToolPaths.NormalizeOptionalText(null));
        Assert.Null(LiveToolPaths.NormalizeOptionalText("   \t "));
        Assert.Equal("abc", LiveToolPaths.NormalizeOptionalText("  abc \n"));
        Assert.Equal("a\nb\nc", LiveToolPaths.NormalizeLineEndings("a\r\nb\rc\n\n"));

        Assert.True(LiveToolPaths.LooksLikePath("."));
        Assert.True(LiveToolPaths.LooksLikePath(".."));
        Assert.True(LiveToolPaths.LooksLikePath("./src"));
        Assert.True(LiveToolPaths.LooksLikePath("a/b"));
        Assert.False(LiveToolPaths.LooksLikePath("project-slug"));

        var root = CreateTempDirectory();
        try
        {
            var sibling = root + "-other";
            var child = Path.Combine(root, "sub", "file.txt");

            Assert.True(LiveToolPaths.IsSameOrDescendantPath(root, root));
            Assert.True(LiveToolPaths.IsSameOrDescendantPath(child, root));
            Assert.False(LiveToolPaths.IsSameOrDescendantPath(sibling, root));
            Assert.False(LiveToolPaths.IsSameOrDescendantPath("a\0b", root));

            Assert.True(LiveToolPaths.TryResolveSafeRelativePath(root, "sub/file.txt", out var safe));
            Assert.Equal(LiveToolPaths.NormalizePath(child), safe);

            Assert.True(LiveToolPaths.TryResolveSafeRelativePath(root, ".", out var dot));
            Assert.Equal(LiveToolPaths.NormalizePath(root), dot);

            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, "../escape", out _));
            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, "sub/../../escape", out _));
            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, "/etc/passwd", out _));
            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, @"\Windows\System32", out _));
            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, "sub/a\0b", out _));
            Assert.False(LiveToolPaths.TryResolveSafeRelativePath(root, "   ", out _));

            if (!OperatingSystem.IsWindows())
            {
                Assert.Equal("/", LiveToolPaths.NormalizePath("/"));
                Assert.True(LiveToolPaths.IsSameOrDescendantPath("/tmp", "/"));
            }
        }
        finally
        {
            FleetMoveTransfer.DeleteDirectoryQuietly(root);
        }
    }

    [Fact]
    public void LiveToolText_RespectsUtf8AndSurrogateBoundaries()
    {
        Assert.Equal("", LiveToolText.TruncateUtf8Bytes("", 10, out var truncated));
        Assert.False(truncated);
        Assert.Equal("", LiveToolText.TruncateUtf8Bytes("abc", 0, out truncated));
        Assert.True(truncated);
        Assert.Throws<ArgumentOutOfRangeException>(() => LiveToolText.TruncateUtf8Bytes("abc", -1, out _));

        // 'é' is 2 bytes, '中' is 3 bytes, '🚀' is 4 bytes (UTF-16 surrogate pair).
        var emojiText = "a🚀b"; // 1 + 4 + 1 = 6 bytes
        Assert.Equal("a", LiveToolText.TruncateUtf8Bytes(emojiText, 4, out truncated));
        Assert.True(truncated);
        Assert.Equal("a🚀", LiveToolText.TruncateUtf8Bytes(emojiText, 5, out truncated));
        Assert.True(truncated);
        Assert.Equal(emojiText, LiveToolText.TruncateUtf8Bytes(emojiText, 6, out truncated));
        Assert.False(truncated);

        var cjk = "é中🚀"; // 2 + 3 + 4 = 9 bytes
        Assert.Equal("é", LiveToolText.TruncateUtf8Bytes(cjk, 4, out truncated));
        Assert.True(truncated);
        Assert.Equal("é中", LiveToolText.TruncateUtf8Bytes(cjk, 5, out truncated));
        Assert.True(truncated);
        Assert.Equal(cjk, LiveToolText.TruncateUtf8Bytes(cjk, 9, out truncated));
        Assert.False(truncated);

        var lines = "line1\nline2-🚀-more\nline3";
        var lineCut = LiveToolText.TruncateUtf8OnLineBoundary(lines, 12, out truncated);
        Assert.True(truncated);
        Assert.Equal("line1", lineCut);
        Assert.True(Encoding.UTF8.GetByteCount(lineCut) <= 12);

        Assert.Equal("", LiveToolText.TruncateUtf8OnLineBoundary("hello", 0, out truncated));
        Assert.True(truncated);

        // Head/tail clipping always respects maxBytes and never splits runes.
        var longText = string.Concat(Enumerable.Repeat("αβ🚀", 20)); // 2+2+4 = 8 bytes * 20 = 160 bytes
        var clipped = LiveToolText.ClipHeadTailUtf8(longText, 40, out truncated);
        Assert.True(truncated);
        Assert.True(Encoding.UTF8.GetByteCount(clipped) <= 40);
        Assert.Contains(LiveToolText.DefaultClipMarker, clipped);
        Assert.DoesNotContain('\uFFFD', clipped);

        // When marker does not fit, falls back to pure head truncation within maxBytes.
        var tiny = LiveToolText.ClipHeadTailUtf8(emojiText, 5, out truncated);
        Assert.True(truncated);
        Assert.Equal("a🚀", tiny);

        // TruncateChars never leaves a dangling high surrogate.
        Assert.Equal("a…", LiveToolText.TruncateChars("a🚀b", 3)); // limit=2 would cut inside 🚀 -> backed off to 1
        Assert.Equal("…", LiveToolText.TruncateChars("abcdef", 1));
        Assert.Equal("", LiveToolText.TruncateChars("abcdef", 0));
    }

    [Fact]
    public void LiveToolText_ExtractsSentenceTokenizesAndEscapes()
    {
        Assert.Equal("First sentence.", LiveToolText.FirstSentence("  First sentence. Second sentence.\nMore."));
        Assert.Equal("alpha", LiveToolText.FirstSentence("alpha"));
        var longSingle = new string('x', 50);
        Assert.Equal(20, LiveToolText.FirstSentence(longSingle, maxSentenceLength: 10, hardLimit: 20).Length);

        var tokens = LiveToolText.TokenizeIdentifier("getHTTPResponse2_by-id");
        Assert.Contains("get", tokens);
        Assert.Contains("http", tokens);
        Assert.Contains("response", tokens);
        Assert.Contains("2", tokens);
        Assert.Contains("by", tokens);
        Assert.Contains("id", tokens);
        Assert.Contains("gethttpresponse2byid", tokens);
        Assert.Empty(LiveToolText.TokenizeIdentifier(""));

        Assert.Equal("{{name}}", LiveToolText.EscapeHelpTemplate("{name}"));
    }

    [Fact]
    public void LiveToolJsonlAndFormatter_FlattensAndEnforcesCaps()
    {
        Assert.Equal(0, LiveToolExitCodes.Success);
        Assert.Equal(1, LiveToolExitCodes.Failure);
        Assert.Equal(2, LiveToolExitCodes.Usage);
        Assert.Equal(3, LiveToolExitCodes.NotFound);
        Assert.Equal(4, LiveToolExitCodes.PolicyDenied);
        Assert.Equal(5, LiveToolExitCodes.ServiceUnavailable);
        Assert.Equal(6, LiveToolExitCodes.TimeoutOrCancellation);
        Assert.Equal(7, LiveToolExitCodes.Unsupported);

        using var writer = new StringWriter();
        LiveToolJsonlWriter.WriteError(writer, "cid1", "err.bad", LiveToolExitCodes.Usage, "Oops", "cmd run", "try --help", ["a", "b"]);
        LiveToolJsonlWriter.WriteWarning(writer, "cid1", "warn.old", "Deprecated", "cmd run");
        var diagLines = writer.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(2, diagLines.Length);
        using (var errDoc = JsonDocument.Parse(diagLines[0]))
        {
            Assert.Equal("alta.error", errDoc.RootElement.GetProperty("type").GetString());
            Assert.Equal(2, errDoc.RootElement.GetProperty("suggestions").GetArrayLength());
        }

        var help = new LiveToolCommandResult
        {
            ExitCode = 0,
            Stdout = "Usage text",
            Stderr = "",
            IsHelp = true,
            CorrelationId = "c0",
            Duration = TimeSpan.FromMilliseconds(5),
        };
        Assert.Same(help, LiveToolTranscriptFormatter.FlattenForLiveTool(help));

        var raw = new LiveToolCommandResult
        {
            ExitCode = 0,
            Stdout = "{\"type\":\"item\",\"text\":\"🚀one\"}\n{\"type\":\"item\",\"text\":\"two\"}\n",
            Stderr = diagLines[0] + "\n",
            CorrelationId = "cid1",
            Duration = TimeSpan.FromMilliseconds(12),
        };

        var flat = LiveToolTranscriptFormatter.FlattenForLiveTool(raw);
        Assert.Equal(string.Empty, flat.Stderr);
        Assert.False(flat.Truncated);
        var flatLines = flat.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(4, flatLines.Length);
        using (var headerDoc = JsonDocument.Parse(flatLines[0]))
        {
            Assert.Equal(2, headerDoc.RootElement.GetProperty("recordCount").GetInt32());
            Assert.Equal(1, headerDoc.RootElement.GetProperty("diagnosticCount").GetInt32());
            Assert.False(headerDoc.RootElement.GetProperty("truncated").GetBoolean());
        }

        var cappedRecords = LiveToolTranscriptFormatter.FlattenForLiveTool(raw with { MaxOutputRecords = 2 });
        Assert.True(cappedRecords.Truncated);
        Assert.Equal(3, cappedRecords.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var maxBytes = Encoding.UTF8.GetByteCount(flatLines[0]) + Encoding.UTF8.GetByteCount(flatLines[1]) + 4;
        var cappedBytes = LiveToolTranscriptFormatter.FlattenForLiveTool(raw with { MaxOutputBytes = maxBytes });
        Assert.True(cappedBytes.Truncated);
        Assert.True(Encoding.UTF8.GetByteCount(cappedBytes.Stdout) <= maxBytes);
    }

    [Fact]
    public async Task LiveToolTimeLimit_SupportsNestedPauseAndLinkedCancellation()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new LiveToolTimeLimit(TimeSpan.FromMilliseconds(-1)));

        using (var limit = new LiveToolTimeLimit(TimeSpan.FromMilliseconds(80)))
        {
            var outer = limit.Pause();
            var inner = limit.Pause();
            await Task.Delay(120);
            Assert.False(limit.Token.IsCancellationRequested);

            // Disposing the same handle twice must not resume prematurely.
            inner.Dispose();
            inner.Dispose();
            await Task.Delay(120);
            Assert.False(limit.Token.IsCancellationRequested);

            outer.Dispose();
            var canceled = await WaitForCancellationAsync(limit.Token, TimeSpan.FromSeconds(2));
            Assert.True(canceled);
        }

        using var linked = new CancellationTokenSource();
        using var linkedLimit = new LiveToolTimeLimit(TimeSpan.FromMinutes(1), linked.Token);
        using var pause = linkedLimit.Pause();
        linked.Cancel();
        Assert.True(linkedLimit.Token.IsCancellationRequested);
    }

    private static async Task<bool> WaitForCancellationAsync(CancellationToken token, TimeSpan timeout)
    {
        try
        {
            await Task.Delay(timeout, token);
            return false;
        }
        catch (OperationCanceledException)
        {
            return true;
        }
    }

    private static string CreateTempDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), $"noe-extract-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(path);
        return path;
    }
}
