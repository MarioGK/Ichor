using System.Globalization;
using System.Text.Json;
using Noe.Host.Cli.Core;
using Noe.Web.Voice;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

public static partial class TeamsAndWorkboardCommands
{
    // -----------------------------------------------------------------------
    // 5. voice: test-proxy
    // -----------------------------------------------------------------------

    public static Command BuildVoiceCommand(
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken ct = default)
    {
        var group = Group("voice", "Inspect and test voice input and HomeLab STT proxy connectivity.");
        group.Add(BuildVoiceTestProxySubcommand(context, httpClientFactory, ct));
        return group;
    }

    private static Command BuildVoiceTestProxySubcommand(
        NoeCliContext? explicitContext,
        Func<HttpClient>? httpClientFactory,
        CancellationToken ct)
    {
        string? timeoutRaw = null;
        var json = false;
        // SECURITY: NEVER accept --token on argv; credentials are read exclusively from NOE_STT_PROXY_TOKEN env var.
        var cmd = Leaf("test-proxy", "Check NOE_STT_PROXY_URL /health via HomeLabSttProxyClient without exposing NOE_STT_PROXY_TOKEN.");
        cmd.Add("timeout=", "Health check timeout in seconds (1-120, default 15).", v => timeoutRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            string? token = null;
            try
            {
                var timeoutSeconds = 15;
                if (timeoutRaw is not null)
                {
                    if (!int.TryParse(timeoutRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out timeoutSeconds) || timeoutSeconds is < 1 or > 120)
                    {
                        return WriteError(stderr, "voice.invalid_timeout", $"Invalid --timeout value '{timeoutRaw}'. Must be between 1 and 120 seconds.", NoeCliExitCodes.UsageOrValidation, json);
                    }
                }

                var baseUrl = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_URL")?.Trim();
                token = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_TOKEN")?.Trim();
                var modelEnv = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_MODEL")?.Trim();
                var model = string.IsNullOrEmpty(modelEnv) ? "whisper-large-v3-turbo" : modelEnv;

                var options = new VoiceOptions
                {
                    BaseUrl = baseUrl,
                    Token = token,
                    Model = model,
                    RequestTimeout = TimeSpan.FromSeconds(timeoutSeconds),
                };

                using var http = httpClientFactory?.Invoke() ?? new HttpClient();
                var client = new HomeLabSttProxyClient(http, options);
                var status = await client.CheckHealthAsync(ct).ConfigureAwait(false);

                var dto = new VoiceProxyStatusCliOutput(
                    status.Configured,
                    status.Healthy,
                    ScrubSecret(status.EndpointDisplay, token),
                    ScrubSecret(status.Model, token),
                    status.LatencyMs,
                    ScrubSecret(status.Error, token));

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, TeamsAndWorkboardCliJsonContext.Default.VoiceProxyStatusCliOutput));
                    return dto.Healthy ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
                }

                if (!dto.Configured)
                {
                    stdout.WriteLine($"Voice STT proxy: UNCONFIGURED ({dto.Error ?? "proxy_unconfigured"})");
                    stdout.WriteLine("  Set NOE_STT_PROXY_URL and NOE_STT_PROXY_TOKEN to enable the HomeLab STT proxy.");
                    return NoeCliExitCodes.Error;
                }

                if (dto.Healthy)
                {
                    stdout.WriteLine("Voice STT proxy: HEALTHY");
                    stdout.WriteLine($"  endpoint: {dto.EndpointDisplay}");
                    stdout.WriteLine($"  model:    {dto.Model}");
                    stdout.WriteLine($"  latency:  {dto.LatencyMs} ms");
                    return NoeCliExitCodes.Success;
                }

                stdout.WriteLine($"Voice STT proxy: UNHEALTHY ({dto.Error ?? "proxy_unhealthy"})");
                stdout.WriteLine($"  endpoint: {dto.EndpointDisplay}");
                stdout.WriteLine($"  model:    {dto.Model}");
                if (dto.LatencyMs.HasValue)
                    stdout.WriteLine($"  latency:  {dto.LatencyMs.Value} ms");
                return NoeCliExitCodes.Error;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json, token);
            }
            finally
            {
                timeoutRaw = null;
                json = false;
            }
        });
        return cmd;
    }
}
