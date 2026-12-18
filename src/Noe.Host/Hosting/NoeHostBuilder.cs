using System.Reflection;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Https;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Noe.Host.Config;
using OpenTelemetry.Exporter;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

namespace Noe.Host.Hosting;

/// <summary>
/// Builds the Noe web host: separate private UI and public webhook Kestrel listeners, response compression
/// (never for SSE), OpenTelemetry, <c>/_noe/livez</c> + <c>/_noe/readyz</c>, the single-process data-dir lock and
/// graceful shutdown. Feature modules are added by the composition root through <c>configure</c> and by mapping
/// endpoints on the returned application.
/// </summary>
public static class NoeHostBuilder
{
    /// <summary>Liveness: the process answers. Never <c>/health</c>, which the Agent 37 edge reserves.</summary>
    public const string LivenessPath = "/_noe/livez";

    /// <summary>Readiness: started, not draining, and every check tagged <see cref="ReadyTag"/> healthy.</summary>
    public const string ReadinessPath = "/_noe/readyz";

    /// <summary>Health-check tag that makes a module's check part of readiness.</summary>
    public const string ReadyTag = "ready";

    /// <summary>ActivitySource / Meter name prefix collected by telemetry (<c>Noe</c> and <c>Noe.*</c>).</summary>
    public const string TelemetrySourcePrefix = "Noe";

    /// <summary>MIME types never compressed: SSE must flush each event immediately.</summary>
    public static readonly IReadOnlyList<string> UncompressedMimeTypes = ["text/event-stream"];

    /// <summary>
    /// Creates the configured, built <see cref="WebApplication"/> with host-level middleware and health endpoints mapped.
    /// </summary>
    /// <param name="args">Command-line arguments (standard ASP.NET Core configuration sources still apply).</param>
    /// <param name="config">A configuration from <see cref="NoeConfigLoader"/>; it is validated again here.</param>
    /// <param name="configure">Registers module services (<c>AddNoe*()</c>) before the container is built.</param>
    /// <exception cref="NoeConfigException"><paramref name="config"/> is invalid.</exception>
    public static WebApplication CreateWebApplication(string[] args, NoeConfig config, Action<IServiceCollection>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(args);
        ArgumentNullException.ThrowIfNull(config);

        var errors = NoeConfigValidator.Validate(config);
        if (errors.Count > 0)
        {
            throw new NoeConfigException(errors);
        }

        var paths = NoePaths.FromConfig(config);
        var listeners = NoeListeners.Describe(config);

        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            Args = args,
            ApplicationName = typeof(NoeHostBuilder).Assembly.GetName().Name,
        });

        var services = builder.Services;
        services.AddSingleton(config);
        services.AddSingleton(paths);
        services.AddSingleton<NoeReadiness>();
        services.AddHostedService<NoeLifecycleService>();
        services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(config.Node.ShutdownTimeoutSeconds));

        builder.WebHost.ConfigureKestrel(kestrel => ConfigureKestrel(kestrel, config, listeners));

        services.AddResponseCompression(options =>
        {
            options.EnableForHttps = config.Web.ResponseCompression;
            options.Providers.Add<BrotliCompressionProvider>();
            options.Providers.Add<GzipCompressionProvider>();
            options.MimeTypes = ResponseCompressionDefaults.MimeTypes
                .Concat(["image/svg+xml", "application/manifest+json"])
                .Except(UncompressedMimeTypes, StringComparer.OrdinalIgnoreCase)
                .ToArray();
            options.ExcludedMimeTypes = UncompressedMimeTypes;
        });

        services.AddHealthChecks().AddCheck<NoeLifecycleHealthCheck>("lifecycle", tags: [ReadyTag]);

        AddTelemetry(services, config);

        configure?.Invoke(services);

        var app = builder.Build();

        var scope = NoeListeners.ScopeMiddleware;
        app.Use(next => scope(next, config, listeners));
        if (config.Web.ResponseCompression)
        {
            app.UseResponseCompression();
        }

        MapHealthEndpoints(app);
        return app;
    }

    private static void ConfigureKestrel(KestrelServerOptions kestrel, NoeConfig config, IReadOnlyList<NoeListenerDescriptor> listeners)
    {
        kestrel.AddServerHeader = false;
        kestrel.Limits.MaxRequestBodySize = config.Web.MaxRequestBodyBytes;

        foreach (var listener in listeners)
        {
            void Configure(ListenOptions options)
            {
                options.Protocols = listener.Protocols;
                NoeListeners.TagConnections(options, listener.Kind);
                if (listener.Endpoint.IsHttps)
                {
                    UseHttps(options, config.Web.Certificate, kestrel.ApplicationServices);
                }
            }

            var endpoint = listener.Endpoint;
            switch (endpoint.HostKind)
            {
                case NoeListenHostKind.AnyIp:
                    kestrel.ListenAnyIP(endpoint.Port, Configure);
                    break;
                case NoeListenHostKind.Localhost:
                    kestrel.ListenLocalhost(endpoint.Port, Configure);
                    break;
                default:
                    kestrel.Listen(endpoint.Address!, endpoint.Port, Configure);
                    break;
            }
        }
    }

    private static void UseHttps(ListenOptions options, NoeCertificateConfig certificate, IServiceProvider services)
    {
        switch (certificate.Source)
        {
            case NoeCertificateSource.File:
                options.UseHttps(LoadCertificate(certificate));
                break;
            case NoeCertificateSource.AcmeDns01:
                var provider = services.GetService<INoeServerCertificateProvider>()
                    ?? throw new InvalidOperationException(
                        "web.certificate.source = \"acme-dns01\" needs an INoeServerCertificateProvider; register one in the configure callback.");
                options.UseHttps(new HttpsConnectionAdapterOptions
                {
                    ServerCertificateSelector = (_, hostName) => provider.GetCertificate(hostName),
                });
                break;
            default:
                options.UseHttps();
                break;
        }
    }

    private static X509Certificate2 LoadCertificate(NoeCertificateConfig certificate)
    {
        var path = certificate.Path!;
        var extension = Path.GetExtension(path);
        if (extension.Equals(".pfx", StringComparison.OrdinalIgnoreCase) || extension.Equals(".p12", StringComparison.OrdinalIgnoreCase))
        {
            return X509CertificateLoader.LoadPkcs12FromFile(path, password: null);
        }

        return X509Certificate2.CreateFromPemFile(path, certificate.KeyPath);
    }

    private static void AddTelemetry(IServiceCollection services, NoeConfig config)
    {
        var telemetry = config.Telemetry;
        if (!telemetry.Enabled)
        {
            return;
        }

        var version = typeof(NoeHostBuilder).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        var sources = new[] { TelemetrySourcePrefix, TelemetrySourcePrefix + ".*" };
        var otel = services.AddOpenTelemetry()
            .ConfigureResource(resource => resource
                .AddService(telemetry.ServiceName, serviceVersion: version, serviceInstanceId: config.Node.Name)
                .AddAttributes([
                    new KeyValuePair<string, object>("noe.node.name", config.Node.Name),
                    new KeyValuePair<string, object>("noe.node.role", NoeTomlNames.NodeRole.Name(config.Node.Role)),
                ]));

        otel.WithTracing(tracing =>
        {
            tracing
                .AddSource(sources)
                .SetSampler(new ParentBasedSampler(new TraceIdRatioBasedSampler(telemetry.TraceSampleRatio)))
                .AddAspNetCoreInstrumentation(options =>
                    options.Filter = context => !context.Request.Path.StartsWithSegments("/_noe", StringComparison.OrdinalIgnoreCase))
                .AddHttpClientInstrumentation();
            if (OtlpEndpoint(telemetry, "v1/traces") is { } endpoint)
            {
                tracing.AddOtlpExporter(options => ConfigureOtlp(options, telemetry, endpoint));
            }
        });

        otel.WithMetrics(metrics =>
        {
            metrics
                .AddMeter(sources)
                .AddAspNetCoreInstrumentation()
                .AddHttpClientInstrumentation()
                .AddRuntimeInstrumentation();
            if (OtlpEndpoint(telemetry, "v1/metrics") is { } endpoint)
            {
                metrics.AddOtlpExporter(options => ConfigureOtlp(options, telemetry, endpoint));
            }
        });
    }

    /// <summary>gRPC takes the collector base URI; HTTP/protobuf takes the per-signal path.</summary>
    private static Uri? OtlpEndpoint(NoeTelemetryConfig telemetry, string signalPath)
    {
        if (string.IsNullOrWhiteSpace(telemetry.OtlpEndpoint))
        {
            return null;
        }

        var baseUri = new Uri(telemetry.OtlpEndpoint, UriKind.Absolute);
        if (telemetry.OtlpProtocol == NoeOtlpProtocol.Grpc)
        {
            return baseUri;
        }

        var text = baseUri.ToString();
        return new Uri(text.EndsWith('/') ? text + signalPath : text + "/" + signalPath);
    }

    private static void ConfigureOtlp(OtlpExporterOptions options, NoeTelemetryConfig telemetry, Uri endpoint)
    {
        options.Endpoint = endpoint;
        options.Protocol = telemetry.OtlpProtocol == NoeOtlpProtocol.Grpc ? OtlpExportProtocol.Grpc : OtlpExportProtocol.HttpProtobuf;
    }

    private static void MapHealthEndpoints(WebApplication app)
    {
        app.MapHealthChecks(LivenessPath, new HealthCheckOptions
        {
            Predicate = _ => false,
            ResponseWriter = WriteHealthAsync,
        });

        app.MapHealthChecks(ReadinessPath, new HealthCheckOptions
        {
            Predicate = registration => registration.Tags.Contains(ReadyTag),
            ResponseWriter = WriteHealthAsync,
        });
    }

    private static async Task WriteHealthAsync(HttpContext context, HealthReport report)
    {
        var services = context.RequestServices;
        var config = services.GetRequiredService<NoeConfig>();
        var stage = services.GetRequiredService<NoeReadiness>().Stage;

        context.Response.ContentType = "application/json; charset=utf-8";
        context.Response.Headers.CacheControl = "no-store";
        await using var json = new Utf8JsonWriter(context.Response.Body);
        json.WriteStartObject();
        json.WriteString("status", report.Status == HealthStatus.Healthy ? "ok" : report.Status.ToString().ToLowerInvariant());
        json.WriteString("stage", stage.ToString().ToLowerInvariant());
        json.WriteString("node", config.Node.Name);
        json.WriteString("role", NoeTomlNames.NodeRole.Name(config.Node.Role));
        if (report.Entries.Count > 0)
        {
            json.WriteStartObject("checks");
            foreach (var (name, entry) in report.Entries)
            {
                json.WriteString(name, entry.Status.ToString().ToLowerInvariant());
            }

            json.WriteEndObject();
        }

        json.WriteEndObject();
        await json.FlushAsync(context.RequestAborted);
    }
}
