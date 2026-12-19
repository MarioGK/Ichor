using BenchmarkDotNet.Attributes;
using Noe.Host.Config;
using Noe.Host.Hosting;

namespace Noe.Benchmarks;

/// <summary>
/// O19 startup benchmarks: host DI/middleware construction via <see cref="NoeHostBuilder.CreateWebApplication"/>
/// and full demo host composition via <see cref="NoeServerRunner.BuildDemoApplication"/>.
/// </summary>
[MemoryDiagnoser]
public class O19StartupBenchmarks
{
    private string _tempRoot = string.Empty;
    private NoeConfig _defaultConfig = null!;
    private NoeConfig _minimalConfig = null!;
    private NoeConfig _demoConfig = null!;

    [GlobalSetup]
    public void Setup()
    {
        _tempRoot = Directory.CreateTempSubdirectory("noe-o19-bench-").FullName;

        _defaultConfig = new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Name = "bench-default",
                Role = NoeNodeRole.Desktop,
                DataDir = Path.Combine(_tempRoot, "default"),
            },
            Web = new NoeWebConfig
            {
                PrivateListen = "http://127.0.0.1:0",
                PublicListen = null,
                LoopbackPort = null,
                ResponseCompression = true,
            },
            Telemetry = new NoeTelemetryConfig
            {
                Enabled = true,
                OtlpEndpoint = null,
            },
        };

        _minimalConfig = new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Name = "bench-minimal",
                Role = NoeNodeRole.Desktop,
                DataDir = Path.Combine(_tempRoot, "minimal"),
            },
            Web = new NoeWebConfig
            {
                PrivateListen = "http://127.0.0.1:0",
                PublicListen = null,
                LoopbackPort = null,
                ResponseCompression = false,
            },
            Telemetry = new NoeTelemetryConfig
            {
                Enabled = false,
            },
        };

        _demoConfig = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_tempRoot, "demo"));
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        if (!string.IsNullOrEmpty(_tempRoot) && Directory.Exists(_tempRoot))
        {
            try
            {
                Directory.Delete(_tempRoot, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }

    [Benchmark(Baseline = true)]
    public async Task CreateWebApplication_DefaultConfig()
    {
        await using var app = NoeHostBuilder.CreateWebApplication([], _defaultConfig);
    }

    [Benchmark]
    public async Task CreateWebApplication_CompressionOff_TelemetryOff()
    {
        await using var app = NoeHostBuilder.CreateWebApplication([], _minimalConfig);
    }

    [Benchmark]
    public async Task BuildDemoApplication()
    {
        await using var app = NoeServerRunner.BuildDemoApplication(_demoConfig);
    }
}
