using System.Reflection;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.HttpOverrides;
using Noe.Identity.Sessions;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Https;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Noe.Host.Config;
using OpenTelemetry.Exporter;
using OpenTelemetry.Instrumentation.AspNetCore;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;
using Noe.Web.Projections.Live;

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

    private static readonly string? HostApplicationName = typeof(NoeHostBuilder).Assembly.GetName().Name;

    private static readonly string? HostAssemblyInformationalVersion =
        typeof(NoeHostBuilder).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;

    private static readonly string[] CompressedMimeTypes = ResponseCompressionDefaults.MimeTypes
        .Concat(["image/svg+xml", "application/manifest+json"])
        .Except(UncompressedMimeTypes, StringComparer.OrdinalIgnoreCase)
        .ToArray();

    private static readonly string[] TelemetrySources = [TelemetrySourcePrefix, TelemetrySourcePrefix + ".*"];

    private static readonly string[] ReadyHealthCheckTags = [ReadyTag];

    private static readonly IConfiguration EmptyConfiguration = new ConfigurationBuilder().Build();

    private static readonly Func<HttpContext, bool> ExcludeNoePathsFromTrace =
        static context => !context.Request.Path.StartsWithSegments("/_noe", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Creates the configured, built <see cref="WebApplication"/> with host-level middleware and health endpoints mapped.
    /// </summary>
    /// <param name="args">Command-line arguments (standard ASP.NET Core configuration sources still apply).</param>
    /// <param name="config">A configuration from <see cref="NoeConfigLoader"/>; it is validated again here.</param>
    /// <param name="configure">Registers module services (<c>AddNoe*()</c>) before the container is built.</param>
    /// <exception cref="NoeConfigException"><paramref name="config"/> is invalid.</exception>
    public static WebApplication CreateWebApplication(string[] args, NoeConfig config, Action<IServiceCollection>? configure = null) =>
        CreateWebApplication(args, config, configure, alreadyValidated: false, listeners: null);

    internal static WebApplication CreateWebApplication(
        string[] args,
        NoeConfig config,
        Action<IServiceCollection>? configure,
        bool alreadyValidated,
        IReadOnlyList<NoeListenerDescriptor>? listeners = null)
    {
        ArgumentNullException.ThrowIfNull(args);
        ArgumentNullException.ThrowIfNull(config);

        if (!alreadyValidated)
        {
            var errors = NoeConfigValidator.Validate(config);
            if (errors.Count > 0)
            {
                throw new NoeConfigException(errors);
            }
        }

        var paths = NoePaths.FromConfig(config);
        listeners ??= NoeListeners.Describe(config);

        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            Args = args,
            ApplicationName = HostApplicationName,
            EnvironmentName = ResolveEnvironmentName(args),
            ContentRootPath = AppContext.BaseDirectory,
            WebRootPath = ResolveWebRootPath(),
        });

        ((IConfigurationBuilder)builder.Configuration).Sources.Insert(0,
            new Microsoft.Extensions.Configuration.Memory.MemoryConfigurationSource { InitialData = NoeLogDefaults.Values });

        // Noe's listeners come only from noe.toml (see ConfigureKestrel). Hosting URLs (ASPNETCORE_URLS, --urls,
        // HTTP_PORTS/HTTPS_PORTS) must never replace them, even with preferHostingUrls set in the environment.
        builder.WebHost.UseSetting(WebHostDefaults.PreferHostingUrlsKey, "false");
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpPortsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpsPortsKey, string.Empty);

        var services = builder.Services;
        services.AddSingleton(config);
        services.PostConfigure<NoeHostGuardOptions>(guards =>
        {
            foreach (var host in config.Web.AllowedHosts)
                guards.AllowedHosts.Add(host);
            if (config.Web.PublicBaseUrl is { } url)
            {
                var uri = new Uri(url);
                guards.AllowedHosts.Add($"{uri.Host}:{uri.Port}");
            }
        });
        services.AddSingleton(paths);
        services.AddSingleton<NoeReadiness>();
        services.AddHostedService<NoeLifecycleService>();
        services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(config.Node.ShutdownTimeoutSeconds));
        services.AddSingleton(new WorkRecoveryOptions(TimeSpan.FromSeconds(config.Node.RecoveryIntervalSeconds)));

        builder.WebHost.ConfigureKestrel((context, kestrel) => ConfigureKestrel(kestrel, context.Configuration, config, listeners));

        if (config.Web.ResponseCompression)
        {
            services.AddResponseCompression(static options =>
            {
                options.EnableForHttps = true;
                options.Providers.Add<BrotliCompressionProvider>();
                options.Providers.Add<GzipCompressionProvider>();
                options.MimeTypes = CompressedMimeTypes;
                options.ExcludedMimeTypes = UncompressedMimeTypes;
            });
        }

        services.AddHealthChecks().AddCheck<NoeLifecycleHealthCheck>("lifecycle", tags: ReadyHealthCheckTags);

        AddTelemetry(services, config);

        configure?.Invoke(services);

        var app = builder.Build();

        var scope = NoeListeners.ScopeMiddleware;
        app.Use(next => scope(next, config, listeners));
        app.UseNoeForwardedHeaders(config);
        if (config.Web.ResponseCompression)
        {
            app.UseResponseCompression();
        }

        MapHealthEndpoints(app);
        return app;
    }

    /// <summary>Apply proxy metadata once, before any middleware checks the peer, Host or scheme.</summary>
    public static IApplicationBuilder UseNoeForwardedHeaders(this IApplicationBuilder app, NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(app);
        ArgumentNullException.ThrowIfNull(config);
        // Empty Known* collections mean "trust everyone" in ASP.NET. Disable forwarding instead.
        if (config.Web.TrustedProxies.Count == 0 || !app.Properties.TryAdd("Noe.ForwardedHeaders", true))
            return app;

        var options = new ForwardedHeadersOptions
        {
            ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto | ForwardedHeaders.XForwardedHost,
            ForwardLimit = 2,
        };
        options.KnownProxies.Clear();
        options.KnownIPNetworks.Clear();
        foreach (var proxy in config.Web.TrustedProxies)
        {
            if (System.Net.IPAddress.TryParse(proxy, out var address))
                options.KnownProxies.Add(address);
            else
                options.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(proxy));
        }
        return app.UseForwardedHeaders(options);
    }

    /// <summary>
    /// The hosting environment: <see cref="Environments.Production"/> unless the caller's own <paramref name="args"/>
    /// name one with <c>--environment</c>. <c>ASPNETCORE_ENVIRONMENT</c> / <c>DOTNET_ENVIRONMENT</c> are ignored, so a
    /// stray variable can never turn on the developer exception page (which echoes headers and cookies) on a node.
    /// <c>noe up</c> never forwards its own command line here, so only an embedding caller can opt in.
    /// </summary>
    public static string ResolveEnvironmentName(IReadOnlyList<string> args)
    {
        ArgumentNullException.ThrowIfNull(args);
        if (args.Count == 0)
        {
            return Environments.Production;
        }

        var key = HostDefaults.EnvironmentKey;
        string? requested = null;
        for (var i = 0; i < args.Count; i++)
        {
            var arg = args[i];
            if (string.IsNullOrEmpty(arg))
            {
                continue;
            }

            var span = arg.AsSpan();
            var hasPrefix = false;
            if (span.StartsWith("--", StringComparison.Ordinal))
            {
                span = span[2..];
                hasPrefix = true;
            }
            else if (span[0] == '/')
            {
                span = span[1..];
                hasPrefix = true;
            }

            var eq = span.IndexOf('=');
            if (eq >= 0)
            {
                if (span[..eq].Equals(key, StringComparison.OrdinalIgnoreCase))
                {
                    requested = arg[(arg.Length - span.Length + eq + 1)..];
                }
            }
            else if (hasPrefix && span.Length > 0 && i + 1 < args.Count)
            {
                if (span.Equals(key, StringComparison.OrdinalIgnoreCase))
                {
                    requested = args[++i];
                }
                else if (!IsSwitchToken(args[i + 1]))
                {
                    i++;
                }
            }
        }

        return string.IsNullOrWhiteSpace(requested) ? Environments.Production : requested.Trim();
    }

    private static bool IsSwitchToken(string? token) =>
        !string.IsNullOrEmpty(token) &&
        (token.StartsWith("--", StringComparison.Ordinal) || token[0] == '/');

    /// <summary>
    /// The published <c>wwwroot</c> next to the executable, or <see langword="null"/> in a build output, where the static
    /// web assets runtime manifest maps the assets instead. The content root is always <see cref="AppContext.BaseDirectory"/>,
    /// so neither depends on the directory <c>noe</c> was started from.
    /// </summary>
    internal static string? ResolveWebRootPath()
    {
        var published = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        return Directory.Exists(published) ? published : null;
    }

    private static void ConfigureKestrel(KestrelServerOptions kestrel, IConfiguration configuration, NoeConfig config,
        IReadOnlyList<NoeListenerDescriptor> listeners)
    {
        // The default builder bound Kestrel's loader to the whole "Kestrel" section (with reload), so Kestrel:Endpoints
        // from appsettings, environment variables or arguments would add listeners Noe never tagged. Keep only
        // Kestrel:Certificates (web.certificate.source = "kestrel-default") and never reload.
        kestrel.Configure(KestrelCertificatesOnly(configuration.GetSection("Kestrel")), reloadOnChange: false);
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

    private static IConfiguration KestrelCertificatesOnly(IConfigurationSection kestrelSection)
    {
        const string certificates = "Certificates";
        List<KeyValuePair<string, string?>>? values = null;
        foreach (var pair in kestrelSection.GetSection(certificates).AsEnumerable(makePathsRelative: true))
        {
            if (pair.Value is not null)
            {
                values ??= [];
                values.Add(new KeyValuePair<string, string?>($"{certificates}:{pair.Key}", pair.Value));
            }
        }

        return values is null
            ? EmptyConfiguration
            : new ConfigurationBuilder().AddInMemoryCollection(values).Build();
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

        // Always configure the /_noe trace filter option when telemetry is enabled so options consumers
        // and caller-registered exporters observe it, even when no OTLP collector endpoint is configured.
        services.Configure<AspNetCoreTraceInstrumentationOptions>(static options =>
            options.Filter = ExcludeNoePathsFromTrace);

        // Skip wiring OTel providers, hosted services and ASP.NET Core / HTTP / Runtime instrumentation
        // when no OTLP exporter endpoint is configured, avoiding startup and per-request overhead.
        if (OtlpEndpoint(telemetry, "v1/traces") is not { } traceEndpoint
            || OtlpEndpoint(telemetry, "v1/metrics") is not { } metricsEndpoint)
        {
            return;
        }

        var otel = services.AddOpenTelemetry()
            .ConfigureResource(resource => resource
                .AddService(telemetry.ServiceName, serviceVersion: HostAssemblyInformationalVersion, serviceInstanceId: config.Node.Name)
                .AddAttributes([
                    new KeyValuePair<string, object>("noe.node.name", config.Node.Name),
                    new KeyValuePair<string, object>("noe.node.role", NoeTomlNames.NodeRole.Name(config.Node.Role)),
                ]));

        otel.WithTracing(tracing =>
        {
            tracing
                .AddSource(TelemetrySources)
                .SetSampler(new ParentBasedSampler(new TraceIdRatioBasedSampler(telemetry.TraceSampleRatio)))
                .AddAspNetCoreInstrumentation()
                .AddHttpClientInstrumentation()
                .AddOtlpExporter(options => ConfigureOtlp(options, telemetry, traceEndpoint));
        });

        otel.WithMetrics(metrics =>
        {
            metrics
                .AddMeter(TelemetrySources)
                .AddAspNetCoreInstrumentation()
                .AddHttpClientInstrumentation()
                .AddRuntimeInstrumentation()
                .AddOtlpExporter(options => ConfigureOtlp(options, telemetry, metricsEndpoint));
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
            Predicate = static _ => false,
            ResponseWriter = WriteHealthAsync,
        });

        app.MapHealthChecks(ReadinessPath, new HealthCheckOptions
        {
            Predicate = static registration => registration.Tags.Contains(ReadyTag),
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
