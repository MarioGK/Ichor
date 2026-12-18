using System.Formats.Tar;
using System.IO.Compression;
using System.Text;
using Noe.Git.Transfer;

namespace Noe.UnitTests.Git;

public sealed class HardenedTarArchiveTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-tar-tests-");
    private string Destination => Path.Combine(_temp.FullName, "dest");

    private static MemoryStream BuildArchive(params TarEntry[] entries)
    {
        var stream = new MemoryStream();
        using (var writer = new TarWriter(stream, TarEntryFormat.Pax, leaveOpen: true))
        {
            foreach (var entry in entries)
                writer.WriteEntry(entry);
        }
        stream.Position = 0;
        return stream;
    }

    private static byte[] PatternBytes(int length, byte seed)
    {
        var data = new byte[length];
        for (int i = 0; i < length; i++)
            data[i] = (byte)((seed + i * 31) & 0xff);
        return data;
    }

    private static void WriteChecksum(byte[] header)
    {
        Array.Fill(header, (byte)' ', 148, 8);
        int sum = 0;
        for (int i = 0; i < 512; i++) sum += header[i];
        var checksum = Convert.ToString(sum, 8).PadLeft(6, '0');
        Encoding.ASCII.GetBytes(checksum + "\0 ").CopyTo(header, 148);
    }

    [Fact]
    public void MultiFileArchiveWithUnalignedAndAlignedSizesExtractsExactBytes()
    {
        var empty = Array.Empty<byte>();
        var one = PatternBytes(1, 17);
        var five = PatternBytes(5, 43);
        var exactBlock = PatternBytes(512, 91);
        var thousand = PatternBytes(1000, 127);

        using var archive = BuildArchive(
            new GnuTarEntry(TarEntryType.RegularFile, "empty.bin") { DataStream = new MemoryStream(empty) },
            new GnuTarEntry(TarEntryType.RegularFile, "one.bin") { DataStream = new MemoryStream(one) },
            new GnuTarEntry(TarEntryType.RegularFile, "five.bin") { DataStream = new MemoryStream(five) },
            new GnuTarEntry(TarEntryType.RegularFile, "block.bin") { DataStream = new MemoryStream(exactBlock) },
            new GnuTarEntry(TarEntryType.RegularFile, "thousand.bin") { DataStream = new MemoryStream(thousand) },
            new PaxTarEntry(TarEntryType.RegularFile, "after-short-pax.bin")
            {
                DataStream = new MemoryStream(PatternBytes(7, 201))
            });

        HardenedTarArchive.Extract(archive, Destination);

        Assert.Equal(empty, File.ReadAllBytes(Path.Combine(Destination, "empty.bin")));
        Assert.Equal(one, File.ReadAllBytes(Path.Combine(Destination, "one.bin")));
        Assert.Equal(five, File.ReadAllBytes(Path.Combine(Destination, "five.bin")));
        Assert.Equal(exactBlock, File.ReadAllBytes(Path.Combine(Destination, "block.bin")));
        Assert.Equal(thousand, File.ReadAllBytes(Path.Combine(Destination, "thousand.bin")));
        Assert.Equal(PatternBytes(7, 201), File.ReadAllBytes(Path.Combine(Destination, "after-short-pax.bin")));
    }

    [Fact]
    public void PaxHeaderAfterOneByteFileIsValidatedAndOversizedMetadataIsRejected()
    {
        var limits = new TarLimits(MaxPathLength: 64);
        var stream = new MemoryStream();

        // Entry 1: valid 1-byte file (header at 0, data at 512, padding 513..1024).
        using (var writer = new TarWriter(stream, TarEntryFormat.Ustar, leaveOpen: true))
        {
            writer.WriteEntry(new UstarTarEntry(TarEntryType.RegularFile, "a.txt")
            {
                DataStream = new MemoryStream([(byte)'x']),
                Mode = (UnixFileMode)0x1a4
            });
        }

        // Overwrite the EOF zero block at offset 1024 with an oversized PAX ('x') header.
        const int oversizedLength = 64 + 2048; // exceeds MaxPathLength + 1024
        var paxHeader = new byte[512];
        Encoding.ASCII.GetBytes("PaxHeaders.0/evil").CopyTo(paxHeader, 0);
        Encoding.ASCII.GetBytes("0000644\0").CopyTo(paxHeader, 100);
        Encoding.ASCII.GetBytes("0000000\0").CopyTo(paxHeader, 108);
        Encoding.ASCII.GetBytes("0000000\0").CopyTo(paxHeader, 116);
        Encoding.ASCII.GetBytes(Convert.ToString(oversizedLength, 8).PadLeft(11, '0') + "\0").CopyTo(paxHeader, 124);
        Encoding.ASCII.GetBytes("00000000000\0").CopyTo(paxHeader, 136);
        paxHeader[156] = (byte)'x';
        Encoding.ASCII.GetBytes("ustar\0").CopyTo(paxHeader, 257);
        Encoding.ASCII.GetBytes("00").CopyTo(paxHeader, 263);
        WriteChecksum(paxHeader);

        stream.Position = 1024;
        stream.Write(paxHeader);
        stream.Write(new byte[512 * 8]); // padding/metadata bytes
        stream.Position = 0;

        var ex = Assert.Throws<InvalidDataException>(() => HardenedTarArchive.Extract(stream, Destination, limits));
        Assert.Equal("Unsafe tar metadata length.", ex.Message);
    }

    [Fact]
    public void NonSeekableGzipArchiveExtractsAndCleansUpTempDirectories()
    {
        var one = PatternBytes(1, 5);
        var five = PatternBytes(5, 9);
        using var tar = BuildArchive(
            new UstarTarEntry(TarEntryType.RegularFile, "one.txt") { DataStream = new MemoryStream(one) },
            new PaxTarEntry(TarEntryType.RegularFile, "sub/five.txt") { DataStream = new MemoryStream(five) });

        using var compressed = new MemoryStream();
        using (var gzip = new GZipStream(compressed, CompressionLevel.Fastest, leaveOpen: true))
            tar.CopyTo(gzip);

        var tempRoot = Path.GetTempPath();
        var before = Directory.GetDirectories(tempRoot, "noe-tar-*").ToHashSet(StringComparer.Ordinal);

        using var nonSeekable = new NonSeekableReadStream(compressed.ToArray());
        HardenedTarArchive.Extract(nonSeekable, Destination, gzip: true);

        Assert.Equal(one, File.ReadAllBytes(Path.Combine(Destination, "one.txt")));
        Assert.Equal(five, File.ReadAllBytes(Path.Combine(Destination, "sub", "five.txt")));

        var after = Directory.GetDirectories(tempRoot, "noe-tar-*").ToHashSet(StringComparer.Ordinal);
        Assert.Empty(after.Except(before));
    }

    [Theory]
    [InlineData(0b111_111_111, 0b111_101_101)] // 0777 -> 0755
    [InlineData(0b110_110_110, 0b110_100_100)] // 0666 -> 0644
    [InlineData(0x9ed, 0b111_101_101)]         // 04755 (setuid) -> 0755
    [InlineData(0x5ed, 0b111_101_101)]         // 02755 (setgid) -> 0755
    [InlineData(0x3ff, 0b111_101_101)]         // 01777 (sticky) -> 0755
    [InlineData(0b110_101_101, 0b110_100_100)] // 0655 (no owner exec) -> 0644
    [InlineData(0b100_000_000, 0b110_000_000)] // 0400 -> 0600 (owner rw ensured)
    [InlineData(0b110_000_000, 0b110_000_000)] // 0600 -> 0600
    [InlineData(0b111_000_000, 0b111_000_000)] // 0700 -> 0700
    public void UnixFileModesAreClampedOnExtraction(int rawMode, int expectedMode)
    {
        if (OperatingSystem.IsWindows()) return;

        var entry = new UstarTarEntry(TarEntryType.RegularFile, "sample")
        {
            DataStream = new MemoryStream([1, 2, 3]),
            Mode = (UnixFileMode)rawMode
        };
        using var archive = BuildArchive(entry);
        HardenedTarArchive.Extract(archive, Destination);

        var actual = File.GetUnixFileMode(Path.Combine(Destination, "sample"));
        Assert.Equal((UnixFileMode)expectedMode, actual);
        Assert.Equal(UnixFileMode.None, actual & (UnixFileMode.GroupWrite | UnixFileMode.OtherWrite |
            UnixFileMode.SetUser | UnixFileMode.SetGroup | UnixFileMode.StickyBit));
    }

    public void Dispose() => _temp.Delete(recursive: true);

    private sealed class NonSeekableReadStream(byte[] data) : Stream
    {
        private readonly MemoryStream _inner = new(data);
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, count);
        public override int Read(Span<byte> buffer) => _inner.Read(buffer);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing)
        {
            if (disposing) _inner.Dispose();
            base.Dispose(disposing);
        }
    }
}
