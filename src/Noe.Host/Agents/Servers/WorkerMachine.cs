using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;

namespace Noe.Host.Agents.Servers;

/// <summary>Reads how much room this machine has. Linux and macOS.</summary>
internal sealed partial class WorkerMachine
{
    private (long Total, long Idle)? _cpu;

    public async Task<WorkerStats> ReadAsync(string stateDirectory, CancellationToken ct)
    {
        double diskTotal = 0, diskUsed = 0;
        try
        {
            var drive = new DriveInfo(stateDirectory);
            const double gb = 1024d * 1024 * 1024;
            (diskTotal, diskUsed) = (drive.TotalSize / gb, (drive.TotalSize - drive.TotalFreeSpace) / gb);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) { }

        var (cpu, load, total, available) = OperatingSystem.IsMacOS() ? await MacAsync(ct) : Linux();
        return new(Math.Clamp(cpu, 0, 100), load, total, Math.Clamp(available, 0, total), diskUsed, diskTotal,
            Environment.TickCount64 / 1000);
    }

    private (double Cpu, double Load, long Total, long Available) Linux()
    {
        long total = 0, available = 0;
        double load = 0, cpu = 0;
        try
        {
            foreach (var line in File.ReadLines("/proc/meminfo"))
            {
                if (line.StartsWith("MemTotal:", StringComparison.Ordinal)) total = Kilobytes(line);
                else if (line.StartsWith("MemAvailable:", StringComparison.Ordinal)) { available = Kilobytes(line); break; }
            }
            _ = double.TryParse(File.ReadAllText("/proc/loadavg").Split(' ')[0], CultureInfo.InvariantCulture, out load);
            var ticks = File.ReadLines("/proc/stat").First().Split(' ', StringSplitOptions.RemoveEmptyEntries).Skip(1).Take(8)
                .Select(t => long.Parse(t, CultureInfo.InvariantCulture)).ToArray();
            var now = (Total: ticks.Sum(), Idle: ticks[3] + ticks[4]);
            if (_cpu is { } last && now.Total > last.Total)
                cpu = 100d * (1 - (double)(now.Idle - last.Idle) / (now.Total - last.Total));
            else cpu = Math.Min(100, load / Environment.ProcessorCount * 100);
            _cpu = now;
            // A container can have less memory than its host shows.
            if (Limit("/sys/fs/cgroup/memory.max") is { } max && max / 1024 < total)
            {
                total = max / 1024;
                if (Limit("/sys/fs/cgroup/memory.current") is { } used) available = Math.Min(available, total - used / 1024);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or FormatException or IndexOutOfRangeException) { }
        return (cpu, load, total / 1024, available / 1024);

        static long Kilobytes(string line) =>
            long.Parse(line.Split(' ', StringSplitOptions.RemoveEmptyEntries)[1], CultureInfo.InvariantCulture);
        static long? Limit(string path) =>
            File.Exists(path) && long.TryParse(File.ReadAllText(path).Trim(), CultureInfo.InvariantCulture, out var value) ? value : null;
    }

    private static async Task<(double, double, long, long)> MacAsync(CancellationToken ct)
    {
        var facts = await OutputAsync("/usr/sbin/sysctl", ["-n", "hw.memsize", "vm.loadavg"], ct);
        var pages = await OutputAsync("/usr/bin/vm_stat", [], ct);
        var lines = facts.Split('\n');
        _ = long.TryParse(lines[0], CultureInfo.InvariantCulture, out var bytes);
        var load = lines.Length > 1 && NumberPattern().Match(lines[1]) is { Success: true } m
            ? double.Parse(m.Value, CultureInfo.InvariantCulture) : 0;
        return (Math.Min(100, load / Environment.ProcessorCount * 100), load, bytes / 1024 / 1024, MacAvailableMb(pages));
    }

    /// <summary>Free, inactive, speculative and purgeable pages can all be handed to a new process.</summary>
    internal static long MacAvailableMb(string vmStat)
    {
        var size = PageSizePattern().Match(vmStat) is { Success: true } m ? long.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) : 16384;
        long pages = 0;
        foreach (var name in new[] { "Pages free", "Pages inactive", "Pages speculative", "Pages purgeable" })
            if (Regex.Match(vmStat, Regex.Escape(name) + @":\s+(\d+)") is { Success: true } row)
                pages += long.Parse(row.Groups[1].Value, CultureInfo.InvariantCulture);
        return pages * size / 1024 / 1024;
    }

    private static async Task<string> OutputAsync(string file, string[] arguments, CancellationToken ct)
    {
        try
        {
            using var process = Process.Start(new ProcessStartInfo(file, arguments) { RedirectStandardOutput = true, UseShellExecute = false });
            if (process is null) return "";
            var output = await process.StandardOutput.ReadToEndAsync(ct);
            await process.WaitForExitAsync(ct);
            return output;
        }
        catch (System.ComponentModel.Win32Exception) { return ""; }
    }

    [GeneratedRegex(@"\d+\.\d+")]
    private static partial Regex NumberPattern();

    [GeneratedRegex(@"page size of (\d+)")]
    private static partial Regex PageSizePattern();
}
