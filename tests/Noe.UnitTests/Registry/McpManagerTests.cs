using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Registry.Mcp;
using Noe.Secrets.Service;

namespace Noe.UnitTests.Registry;

public sealed class McpManagerTests : IDisposable
{
    private readonly string _tempRoot;

    public McpManagerTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-mcp-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempRoot))
        {
            try
            {
                Directory.Delete(_tempRoot, recursive: true);
            }
            catch
            {
                // Best-effort temp cleanup.
            }
        }
    }

    // -------------------------------------------------------------------------
    // 1. CRUD & Nullable Scope Uniqueness
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Crud_And_NullableScopeUniqueness_GlobalAndProjectsAllowSameName()
    {
        var clock = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-18T12:00:00Z"));
        var store = new InMemoryMcpStore();
        var service = new McpRegistryService(store, timeProvider: clock);

        var global = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Global,
            ScopeId = null,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://api.githubcopilot.com/mcp",
            Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer ${secret:mcp/github-global}" }
        });
        Assert.True(global.IsSuccess);

        var p1 = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Project,
            ScopeId = "p1",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://api.githubcopilot.com/mcp",
            Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer ${secret:mcp/github-p1}" }
        });
        Assert.True(p1.IsSuccess);

        var p2 = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Project,
            ScopeId = "p2",
            Transport = McpTransportKind.Stdio,
            Command = "/usr/local/bin/github-mcp",
            Env = new Dictionary<string, string> { ["GITHUB_TOKEN"] = "${secret:mcp/github-p2}" }
        });
        Assert.True(p2.IsSuccess);

        // Duplicate in Global scope must fail (case-insensitive).
        var dupGlobal = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "GitHub",
            Scope = McpScope.Global,
            ScopeId = null,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://example.com/mcp"
        });
        Assert.False(dupGlobal.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, dupGlobal.Error.Code);

        // Duplicate in Project p1 must fail.
        var dupP1 = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Project,
            ScopeId = "p1",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://example.com/mcp"
        });
        Assert.False(dupP1.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, dupP1.Error.Code);

        Assert.Equal(3, (await service.ListServersAsync()).Count);
        Assert.Single(await service.ListServersAsync(McpScope.Global));
        Assert.Single(await service.ListServersAsync(McpScope.Project, "p1"));
        Assert.Single(await service.ListServersAsync(McpScope.Project, "p2"));

        // Update works and preserves CreatedAt while advancing UpdatedAt.
        clock.Advance(TimeSpan.FromMinutes(5));
        var updated = await service.UpdateServerAsync(p1.Value.ServerId, new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Project,
            ScopeId = "p1",
            Transport = McpTransportKind.Sse,
            Url = "https://sse.example.com/mcp",
            Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer ${secret:mcp/github-p1-v2}" }
        });
        Assert.True(updated.IsSuccess);
        Assert.Equal(McpTransportKind.Sse, updated.Value.Transport);
        Assert.Equal(p1.Value.CreatedAt, updated.Value.CreatedAt);
        Assert.True(updated.Value.UpdatedAt > p1.Value.UpdatedAt);

        // Delete removes the server and frees the scope key.
        var deleted = await service.DeleteServerAsync(p1.Value.ServerId);
        Assert.True(deleted.IsSuccess);
        Assert.Null(await service.GetServerAsync(p1.Value.ServerId));

        var reregistered = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "github",
            Scope = McpScope.Project,
            ScopeId = "p1",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://api.githubcopilot.com/mcp"
        });
        Assert.True(reregistered.IsSuccess);

        // IMcpRegistry contract surface works too.
        IMcpRegistry registry = service;
        var list = await registry.ListAsync(CancellationToken.None);
        Assert.Equal(3, list.Count);
    }

    [Fact]
    public async Task Register_InvalidScopeCombinations_Rejected()
    {
        var service = new McpRegistryService(new InMemoryMcpStore());

        var globalWithScopeId = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "bad-global",
            Scope = McpScope.Global,
            ScopeId = "p1",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://example.com/mcp"
        });
        Assert.False(globalWithScopeId.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, globalWithScopeId.Error.Code);

        var projectWithoutScopeId = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "bad-project",
            Scope = McpScope.Project,
            ScopeId = null,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://example.com/mcp"
        });
        Assert.False(projectWithoutScopeId.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, projectWithoutScopeId.Error.Code);
    }

    // -------------------------------------------------------------------------
    // 2. Secret-Safe Validation & ToString Redaction
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Register_RejectsSecretTemplateInArgsAndCommand()
    {
        var service = new McpRegistryService(new InMemoryMcpStore());

        var inArgs = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "leaky-args",
            Transport = McpTransportKind.Stdio,
            Command = "npx",
            Args = ["-y", "my-mcp", "--token=${secret:mcp/github-token}"]
        });
        Assert.False(inArgs.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, inArgs.Error.Code);
        Assert.Contains("arguments", inArgs.Error.Message, StringComparison.OrdinalIgnoreCase);

        var inCmd = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "leaky-cmd",
            Transport = McpTransportKind.Stdio,
            Command = "${secret:mcp/bin}"
        });
        Assert.False(inCmd.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, inCmd.Error.Code);
    }

    [Theory]
    [InlineData("X-Injected\r\nEvil", "value")]
    [InlineData("X-Injected\nEvil", "value")]
    [InlineData("Bad Header Name", "value")]
    [InlineData("Bad:Header", "value")]
    [InlineData("X-Valid", "line1\r\nX-Smuggled: 1")]
    [InlineData("X-Valid", "line1\nX-Smuggled: 1")]
    public async Task Register_RejectsCrlfAndInvalidRfc7230Headers(string headerName, string headerValue)
    {
        var service = new McpRegistryService(new InMemoryMcpStore());

        var result = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "bad-headers",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { [headerName] = headerValue }
        });

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
    }

    [Theory]
    [InlineData("http://remote.example.com/mcp", false)]
    [InlineData("ftp://remote.example.com/mcp", false)]
    [InlineData("file:///etc/passwd", false)]
    [InlineData("http://127.0.0.1:8080/mcp", true)]
    [InlineData("http://localhost:3000/mcp", true)]
    [InlineData("http://[::1]:9090/mcp", true)]
    [InlineData("https://mcp.example.com/v1", true)]
    public void ValidateEndpointUrl_EnforcesHttpsOrLoopbackHttp(string url, bool expectedValid)
    {
        Assert.Equal(expectedValid, McpSecretValidator.IsValidEndpointUrl(url));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("mcp; rm -rf /")]
    [InlineData("mcp | cat /etc/passwd")]
    [InlineData("mcp && whoami")]
    [InlineData("$(evil)")]
    [InlineData("mcp`id`")]
    public async Task Register_RejectsEmptyOrShellMetaCommands(string command)
    {
        var service = new McpRegistryService(new InMemoryMcpStore());

        var result = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "bad-cmd",
            Transport = McpTransportKind.Stdio,
            Command = command
        });

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
    }

    [Fact]
    public async Task ToString_NeverLeaksHeadersSecretsOrQueryStrings()
    {
        var service = new McpRegistryService(new InMemoryMcpStore());
        const string secretRef = "${secret:mcp/super-secret-ref}";
        const string resolvedToken = "ghp_resolvedPlaintextToken1234567890";
        const string querySecret = "api_key=super_secret_query_token";

        var result = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "diag-check",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/api?region=us#frag",
            Headers = new Dictionary<string, string>
            {
                ["Authorization"] = $"Bearer {secretRef}",
                ["X-Custom"] = "custom-header-value"
            },
            Env = new Dictionary<string, string>
            {
                ["SERVICE_TOKEN"] = secretRef
            },
            OAuth = new McpOAuthConfig
            {
                Enabled = true,
                ClientId = "noe-client",
                ClientSecretRef = "${secret:mcp/oauth-client-secret}"
            }
        });

        Assert.True(result.IsSuccess);
        var text = result.Value.ToString();
        Assert.DoesNotContain(secretRef, text, StringComparison.Ordinal);
        Assert.DoesNotContain("mcp/oauth-client-secret", text, StringComparison.Ordinal);
        Assert.DoesNotContain("custom-header-value", text, StringComparison.Ordinal);
        Assert.DoesNotContain("region=us", text, StringComparison.Ordinal);
        Assert.DoesNotContain("?", text, StringComparison.Ordinal);
        Assert.DoesNotContain("#frag", text, StringComparison.Ordinal);
        Assert.Contains("https://mcp.example.com/api", text, StringComparison.Ordinal);

        // Request and UpstreamMcpServerEntry ToString() must also strip userinfo/query and hide raw values.
        var req = new McpServerRegistrationRequest
        {
            Name = "diag-req",
            Transport = McpTransportKind.StreamableHttp,
            Url = $"https://user:pass@mcp.example.com/api?{querySecret}#frag",
            Args = ["--flag", "arg-secret-val"],
            Headers = new Dictionary<string, string> { ["Authorization"] = $"Bearer {secretRef}", ["X-Custom"] = "hdr-val" },
            Env = new Dictionary<string, string> { ["API_TOKEN"] = secretRef },
            OAuth = result.Value.OAuth
        };
        var reqText = req.ToString();
        Assert.DoesNotContain("user:pass", reqText, StringComparison.Ordinal);
        Assert.DoesNotContain(querySecret, reqText, StringComparison.Ordinal);
        Assert.DoesNotContain("arg-secret-val", reqText, StringComparison.Ordinal);
        Assert.DoesNotContain("hdr-val", reqText, StringComparison.Ordinal);
        Assert.DoesNotContain(secretRef, reqText, StringComparison.Ordinal);
        Assert.DoesNotContain("mcp/oauth-client-secret", reqText, StringComparison.Ordinal);
        Assert.Contains("https://mcp.example.com/api", reqText, StringComparison.Ordinal);
        Assert.Contains("ArgsCount = 2", reqText, StringComparison.Ordinal);
        Assert.Contains("EnvKeys = [API_TOKEN]", reqText, StringComparison.Ordinal);
        Assert.Contains("HeaderNames = [Authorization, X-Custom]", reqText, StringComparison.Ordinal);

        var entry = new UpstreamMcpServerEntry(
            Name: "diag-entry",
            Transport: McpTransportKind.StreamableHttp,
            Command: null,
            Args: ["--flag", "entry-arg-val"],
            Cwd: null,
            Env: new Dictionary<string, string> { ["ENTRY_TOKEN"] = "entry-env-val" },
            Url: $"https://user:pass@mcp.example.com/api?{querySecret}#frag",
            Headers: new Dictionary<string, string> { ["X-Secret"] = "entry-hdr-val" },
            OAuth: result.Value.OAuth,
            HiddenTools: ["tool1"],
            SourcePath: ".mcp.json");
        var entryText = entry.ToString();
        Assert.DoesNotContain("user:pass", entryText, StringComparison.Ordinal);
        Assert.DoesNotContain(querySecret, entryText, StringComparison.Ordinal);
        Assert.DoesNotContain("entry-arg-val", entryText, StringComparison.Ordinal);
        Assert.DoesNotContain("entry-env-val", entryText, StringComparison.Ordinal);
        Assert.DoesNotContain("entry-hdr-val", entryText, StringComparison.Ordinal);
        Assert.Contains("https://mcp.example.com/api", entryText, StringComparison.Ordinal);
        Assert.Contains("ArgsCount = 2", entryText, StringComparison.Ordinal);
        Assert.Contains("HiddenToolsCount = 1", entryText, StringComparison.Ordinal);
        Assert.Contains("EnvKeys = [ENTRY_TOKEN]", entryText, StringComparison.Ordinal);
        Assert.Contains("HeaderNames = [X-Secret]", entryText, StringComparison.Ordinal);

        var config = await service.BuildHarnessMcpConfigAsync(
            HarnessParity.ClaudeCode,
            [result.Value],
            new MapSecretResolver(new Dictionary<string, string>
            {
                [secretRef] = resolvedToken,
                ["mcp/super-secret-ref"] = resolvedToken
            }));

        var configText = config.ToString();
        Assert.DoesNotContain(resolvedToken, configText, StringComparison.Ordinal);
        Assert.DoesNotContain(querySecret, configText, StringComparison.Ordinal);
        // Materialized content itself has the expanded secret only in memory.
        Assert.Contains(resolvedToken, config.Content, StringComparison.Ordinal);
        // Original stored record remains strictly secret-reference only.
        Assert.Equal($"Bearer {secretRef}", result.Value.Headers["Authorization"]);
    }

    // -------------------------------------------------------------------------
    // 3. .mcp.json Importer
    // -------------------------------------------------------------------------

    [Fact]
    public void Importer_ParsesStandardClaudeAndVscodeFlavors()
    {
        const string standardJson = """
        {
          "mcpServers": {
            "docs": {
              "command": "npx",
              "args": ["-y", "@modelcontextprotocol/server-docs"],
              "env": { "DOCS_TOKEN": "${secret:mcp/docs-token}" }
            },
            "remote": {
              "type": "http",
              "url": "https://mcp.example.com/v1",
              "headers": { "Authorization": "Bearer ${secret:mcp/remote-token}" }
            }
          }
        }
        """;

        var stdResult = McpConfigImporter.Default.Import(standardJson, McpScope.Project, "proj-1", ".mcp.json");
        Assert.True(stdResult.IsSuccess);
        Assert.Equal("mcpServers", stdResult.Value.RootKey);
        Assert.Equal(2, stdResult.Value.Servers.Count);
        Assert.Empty(stdResult.Value.Warnings);
        Assert.Empty(stdResult.Value.RejectedEntries);

        const string vscodeJson = """
        {
          "servers": {
            "events": {
              "type": "sse",
              "url": "http://127.0.0.1:4000/sse"
            }
          }
        }
        """;

        var vsResult = McpConfigImporter.Default.Import(vscodeJson, McpScope.Global, null, ".vscode/mcp.json");
        Assert.True(vsResult.IsSuccess);
        Assert.Equal("vscode", vsResult.Value.Flavor);
        Assert.Equal("servers", vsResult.Value.RootKey);
        Assert.Single(vsResult.Value.Servers);
        Assert.Equal(McpTransportKind.Sse, vsResult.Value.Servers[0].Transport);
    }

    [Fact]
    public async Task Importer_RejectsOversizedPayloadOver1MiB()
    {
        var oversized = "{\"mcpServers\":{\"a\":{\"url\":\"https://example.com/" +
                        new string('x', (1024 * 1024) + 128) + "\"}}}";

        var fromString = McpConfigImporter.Default.Import(oversized, McpScope.Global);
        Assert.False(fromString.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, fromString.Error.Code);

        await using var stream = new MemoryStream(Encoding.UTF8.GetBytes(oversized));
        var fromStream = await McpConfigImporter.Default.ImportFromStreamAsync(stream, McpScope.Global);
        Assert.False(fromStream.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, fromStream.Error.Code);
    }

    [Theory]
    [InlineData("ghp_1234567890abcdefghijklmnopqrstuvwxyz")]
    [InlineData("sk-proj-1234567890abcdefghijklmnop")]
    public void Importer_RejectsPlaintextCredentialsAndEmitsRedactedWarning(string rawCredential)
    {
        var json = $$"""
        {
          "mcpServers": {
            "unsafe": {
              "type": "http",
              "url": "https://mcp.example.com/api",
              "headers": {
                "Authorization": "Bearer {{rawCredential}}"
              }
            },
            "safe": {
              "type": "http",
              "url": "https://mcp.example.com/safe",
              "headers": {
                "Authorization": "Bearer ${secret:mcp/safe-token}"
              }
            }
          }
        }
        """;

        var result = McpConfigImporter.Default.Import(json, McpScope.Project, "proj-sec", ".mcp.json");
        Assert.True(result.IsSuccess);
        Assert.True(result.Value.HasWarnings);
        Assert.True(result.Value.HasRejections);

        // Unsafe entry must never be returned for persistence.
        var single = Assert.Single(result.Value.Servers);
        Assert.Equal("safe", single.Name);

        var rejected = Assert.Single(result.Value.RejectedEntries);
        Assert.Equal("unsafe", rejected.ServerName);
        Assert.Equal("plaintext_credential_detected", rejected.ReasonCode);

        // Neither warnings nor rejection messages may echo the raw credential.
        foreach (var w in result.Value.Warnings)
        {
            Assert.DoesNotContain(rawCredential, w.Message, StringComparison.Ordinal);
        }

        Assert.DoesNotContain(rawCredential, rejected.Message, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // 4. 7-Harness Compatibility Matrix
    // -------------------------------------------------------------------------

    [Fact]
    public void CompatibilityMatrix_EvaluatesAll7HarnessParityEntriesDeterministically()
    {
        var matrix = McpCompatibilityMatrix.Default;
        var httpServer = new McpServerRegistration(McpServerId.New(), "http-mcp", McpTransport.Http, "https://mcp.example.com");
        var stdioServer = new McpServerRegistration(McpServerId.New(), "stdio-mcp", McpTransport.Stdio, "npx");
        var sseServer = new McpServerRegistration(McpServerId.New(), "sse-mcp", McpTransport.Sse, "https://sse.example.com");

        var allHttp = matrix.EvaluateAll(httpServer);
        Assert.Equal(7, allHttp.Count);
        Assert.Equal(ProviderGeneration.ParityEntries, allHttp.Select(static e => e.Harness).ToArray());

        // Determinism check.
        Assert.Equal(allHttp, matrix.EvaluateAll(httpServer));

        // DirectApi supports all transports including OAuth.
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(httpServer, HarnessParity.DirectApi).Status);
        Assert.True(matrix.Evaluate(httpServer, HarnessParity.DirectApi).SupportsOAuth);
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(stdioServer, HarnessParity.DirectApi).Status);
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(sseServer, HarnessParity.DirectApi).Status);

        // OpenCode v1 & v2: HTTP Supported, SSE Degraded, Stdio Unsupported.
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(httpServer, HarnessParity.OpenCodeV1).Status);
        Assert.Equal(McpCompatibilityStatus.Degraded, matrix.Evaluate(sseServer, HarnessParity.OpenCodeV1).Status);
        Assert.Equal(McpCompatibilityStatus.Unsupported, matrix.Evaluate(stdioServer, HarnessParity.OpenCodeV1).Status);
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(httpServer, HarnessParity.OpenCodeV2).Status);
        Assert.Equal(McpCompatibilityStatus.Degraded, matrix.Evaluate(sseServer, HarnessParity.OpenCodeV2).Status);
        Assert.Equal(McpCompatibilityStatus.Unsupported, matrix.Evaluate(stdioServer, HarnessParity.OpenCodeV2).Status);

        // Claude Code & Codex: stdio/http Supported, sse Degraded.
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(stdioServer, HarnessParity.ClaudeCode).Status);
        Assert.Equal(McpCompatibilityStatus.Degraded, matrix.Evaluate(sseServer, HarnessParity.ClaudeCode).Status);
        Assert.Equal(McpCompatibilityStatus.Supported, matrix.Evaluate(stdioServer, HarnessParity.Codex).Status);
        Assert.Equal(McpCompatibilityStatus.Degraded, matrix.Evaluate(sseServer, HarnessParity.Codex).Status);

        // Antigravity requires readiness check; unconfirmed readiness degrades.
        var agyReady = matrix.Evaluate(httpServer, HarnessParity.Antigravity, new McpCompatibilityContext(AntigravityReadinessConfirmed: true));
        Assert.Equal(McpCompatibilityStatus.Supported, agyReady.Status);
        Assert.True(agyReady.RequiresReadinessCheck);

        var agyNotReady = matrix.Evaluate(httpServer, HarnessParity.Antigravity, new McpCompatibilityContext(AntigravityReadinessConfirmed: false));
        Assert.Equal(McpCompatibilityStatus.Degraded, agyNotReady.Status);
        Assert.NotNull(agyNotReady.Reason);

        // Pi uses extension wrapper (Degraded when available, Unsupported when missing).
        var piWithExt = matrix.Evaluate(httpServer, HarnessParity.Pi, new McpCompatibilityContext(PiExtensionAvailable: true));
        Assert.Equal(McpCompatibilityStatus.Degraded, piWithExt.Status);
        var piNoExt = matrix.Evaluate(httpServer, HarnessParity.Pi, new McpCompatibilityContext(PiExtensionAvailable: false));
        Assert.Equal(McpCompatibilityStatus.Unsupported, piNoExt.Status);
    }

    // -------------------------------------------------------------------------
    // 5. McpToolExposureService (search, aliasing, hidden filter, <= 8 KiB, traceparent)
    // -------------------------------------------------------------------------

    [Fact]
    public void ToolSearch_StopsAtLastCompleteDescriptorWithinAggregateUtf8Budget()
    {
        var exposure = new McpToolExposureService();
        var schema = JsonElement.Parse("""{"type":"object"}""");
        exposure.SetServerTools("s", Enumerable.Range(0, 10).Select(i =>
            new McpToolDefinition("s", $"find_{i}", "検索", new string('é', 300), schema)));

        var results = exposure.Search("find");
        Assert.Equal(8 * 1024, exposure.MaxToolSearchResponseBytes);
        Assert.InRange(results.Count, 1, 9);
        Assert.True(JsonSerializer.SerializeToUtf8Bytes(results).Length <= 8 * 1024);
        var next = exposure.Resolve($"s.find_{results.Count}");
        Assert.NotNull(next);
        Assert.True(JsonSerializer.SerializeToUtf8Bytes(results.Append(next)).Length > 8 * 1024);

        // An exact fit includes both brackets and the comma between the two descriptors.
        int exact = JsonSerializer.SerializeToUtf8Bytes(results.Take(2)).Length;
        foreach (int budget in new[] { exact, exact - 1 })
        {
            var bounded = new McpToolExposureService(maxToolSearchResponseBytes: budget);
            bounded.SetServerTools("s", results.Take(2).Select(t =>
                new McpToolDefinition(t.ServerKey, t.ToolName, t.Title, t.Description, t.InputSchema)));
            Assert.Equal(budget == exact ? 2 : 1, bounded.Search().Count);
        }
    }

    [Fact]
    public void ToolSearch_CompactsFirstSchemaToLeaveRoomForDescriptor()
    {
        var exposure = new McpToolExposureService();
        var schema = JsonSerializer.SerializeToElement(new { type = "object", description = new string('x', 8100) });
        exposure.SetServerTools("s", [new McpToolDefinition("s", "first", null, null, schema)]);

        var results = exposure.Search();
        var first = Assert.Single(results);
        Assert.True(first.WasCompacted);
        Assert.Equal("object", first.InputSchema.GetProperty("type").GetString());
        Assert.True(JsonSerializer.SerializeToUtf8Bytes(results).Length <= 8 * 1024);
        Assert.False(exposure.Resolve(first.Alias)!.WasCompacted);
    }

    [Fact]
    public void SetServerTools_OwnsSchemasAcrossRebuildsAfterDocumentDisposal()
    {
        var exposure = new McpToolExposureService();
        using (var doc = JsonDocument.Parse("""{"type":"object"}"""))
        {
            exposure.SetServerTools("s", [new McpToolDefinition("s", "find", null, null, doc.RootElement)]);
        }

        exposure.SetHiddenTools(["other"]);
        exposure.SetServerTools("other", [new McpToolDefinition("other", "other", null, null, default)]);
        var tool = Assert.Single(exposure.Search());
        Assert.Equal("object", exposure.Resolve(tool.Alias)!.InputSchema.GetProperty("type").GetString());
    }

    [Theory]
    [InlineData("properties")]
    [InlineData("patternProperties")]
    [InlineData("$defs")]
    [InlineData("definitions")]
    [InlineData("dependentSchemas")]
    public void CompactSchema_PreservesAnnotationNamesAsMapKeysAndLiteralData(string keyword)
    {
        string[] names = ["title", "description", "default", "examples", "$comment"];
        var map = new JsonObject();
        foreach (string name in names)
        {
            map[name] = new JsonObject { ["type"] = "string", ["title"] = new string('x', 1000) };
        }

        var schema = new JsonObject
        {
            ["allOf"] = new JsonArray(new JsonObject { [keyword] = map }),
            ["const"] = new JsonObject { ["title"] = "literal" }
        };
        var compact = StandaloneMcpUpstreamAdapter.Default.CompactSchemaToBudget(JsonElement.Parse(schema.ToJsonString()), 512);
        var children = compact.GetProperty("allOf")[0].GetProperty(keyword);
        foreach (string name in names)
        {
            Assert.Equal("string", children.GetProperty(name).GetProperty("type").GetString());
            Assert.False(children.GetProperty(name).TryGetProperty("title", out _));
        }
        Assert.Equal("literal", compact.GetProperty("const").GetProperty("title").GetString());
    }

    [Fact]
    public void CompactSchema_RejectsOneByteAndBoundsAllFallbacks()
    {
        var adapter = StandaloneMcpUpstreamAdapter.Default;
        Assert.Throws<ArgumentOutOfRangeException>(() => adapter.CompactSchemaToBudget(default, 1));
        Assert.Throws<ArgumentOutOfRangeException>(() => new McpToolExposureService(maxProxySchemaBytes: 1));
        JsonElement[] schemas = [default, JsonElement.Parse("null"), JsonElement.Parse("1"), JsonElement.Parse("[]"),
            JsonElement.Parse("""{"type":"object"}""")];
        foreach (var schema in schemas)
        {
            Assert.Equal("{}", adapter.CompactSchemaToBudget(schema, 2).GetRawText());
        }
    }

    [Fact]
    public async Task ToolExposure_SearchAliasHiddenCompactionAndTracePropagation()
    {
        string? capturedServer = null;
        string? capturedTool = null;
        JsonObject? capturedMeta = null;

        var exposure = new McpToolExposureService(
            invoker: (server, tool, args, meta, ct) =>
            {
                capturedServer = server;
                capturedTool = tool;
                capturedMeta = meta;
                return ValueTask.FromResult<JsonNode?>(new JsonObject { ["ok"] = true });
            });

        // Build an intentionally oversized schema (> 20 KiB).
        var bigProps = new JsonObject();
        for (int i = 0; i < 120; i++)
        {
            bigProps[$"field_{i}"] = new JsonObject
            {
                ["type"] = "string",
                ["description"] = new string('d', 200),
                ["examples"] = new JsonArray("example-value-1", "example-value-2")
            };
        }

        var bigSchemaObj = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = bigProps,
            ["required"] = new JsonArray("field_0")
        };
        using var bigDoc = JsonDocument.Parse(bigSchemaObj.ToJsonString());
        using var smallDoc = JsonDocument.Parse("""{"type":"object","properties":{"q":{"type":"string"}}}""");

        Assert.True(Encoding.UTF8.GetByteCount(bigDoc.RootElement.GetRawText()) > McpToolExposureService.DefaultMaxProxySchemaBytes);

        // Register two servers whose sanitized keys collide ("foo-bar" vs "foo_bar").
        exposure.SetServerTools(
            "foo-bar",
            [
                new McpToolDefinition("foo-bar", "search", "Search Issues", "Find issues with huge schema", bigDoc.RootElement.Clone()),
                new McpToolDefinition("foo-bar", "delete_all", "Danger", "Deletes everything", smallDoc.RootElement.Clone())
            ],
            hiddenTools: ["foo-bar.delete_all"]);

        exposure.SetServerTools(
            "foo_bar",
            [
                new McpToolDefinition("foo_bar", "search", "Search Docs", "Find docs quickly", smallDoc.RootElement.Clone())
            ]);

        // Search returns both colliding "search" tools with distinct deterministic aliases, excludes hidden delete_all.
        var results = exposure.Search("search", limit: 10);
        Assert.Equal(2, results.Count);
        Assert.NotEqual(results[0].Alias, results[1].Alias);
        Assert.All(results, static r => Assert.StartsWith("foo_bar__search__", r.Alias, StringComparison.Ordinal));
        Assert.All(results, static r => Assert.True(r.SchemaByteLength <= McpToolExposureService.DefaultMaxProxySchemaBytes));

        // Oversized schema was compacted to <= 8 KiB while keeping JSON validity.
        var compacted = results.Single(static r => r.ServerKey == "foo-bar");
        Assert.True(compacted.WasCompacted);
        Assert.InRange(compacted.SchemaByteLength, 1, 8 * 1024);
        Assert.Equal(JsonValueKind.Object, compacted.InputSchema.ValueKind);

        // Hidden tool is excluded from search and denied on direct CallAsync.
        Assert.Empty(exposure.Search("delete_all"));
        var hiddenCall = await exposure.CallAsync("foo-bar.delete_all");
        Assert.False(hiddenCall.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, hiddenCall.Error.Code);

        // Propagate W3C traceparent/tracestate via _meta without mutating caller meta.
        using var activitySource = new ActivitySource("Noe.UnitTests.Mcp");
        using var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == activitySource.Name,
            Sample = (ref _) => ActivitySamplingResult.AllDataAndRecorded
        };
        ActivitySource.AddActivityListener(listener);

        using var activity = activitySource.StartActivity("mcp-call-test", ActivityKind.Client);
        Assert.NotNull(activity);
        activity.TraceStateString = "noe=1";
        var originalMeta = new JsonObject { ["caller"] = "test" };

        var callResult = await exposure.CallAsync(
            compacted.Alias,
            arguments: new JsonObject { ["field_0"] = "hello" },
            meta: originalMeta);

        Assert.True(callResult.IsSuccess);
        Assert.Equal("foo-bar", capturedServer);
        Assert.Equal("search", capturedTool);
        Assert.NotNull(capturedMeta);
        Assert.Equal(activity.Id, capturedMeta!["traceparent"]?.GetValue<string>());
        Assert.Equal("noe=1", capturedMeta["tracestate"]?.GetValue<string>());
        Assert.Equal("test", capturedMeta["caller"]?.GetValue<string>());
        Assert.False(originalMeta.ContainsKey("traceparent"));
    }

    // -------------------------------------------------------------------------
    // 6. Single OAuth Refresh Authority via OAuthRefreshCoordinator (D10)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task OAuthRefresh_DelegatesThroughCoordinator_SingleFlightOnAuthorityOnly()
    {
        var coordinator = new OAuthRefreshCoordinator();
        var service = new McpRegistryService(new InMemoryMcpStore(), oauthCoordinator: coordinator);

        var server = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "oauth-mcp",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://oauth.example.com/mcp",
            OAuth = new McpOAuthConfig
            {
                Enabled = true,
                ClientId = "client-1",
                ClientSecretRef = "${secret:mcp/oauth-secret}"
            }
        });
        Assert.True(server.IsSuccess);

        var authorityPeer = PeerId.New();
        var otherPeer = PeerId.New();
        var grant = new McpOAuthGrant(
            ServerId: server.Value.ServerId,
            GrantId: GrantId.New(),
            RefreshAuthorityPeerId: authorityPeer,
            SecretRef: SecretId.New());

        var regGrant = await service.RegisterGrantAsync(grant);
        Assert.True(regGrant.IsSuccess);

        // Non-authority peer never invokes the refresh callback.
        int nonAuthorityCalls = 0;
        var delegated = await service.RefreshGrantAsync(
            grant.GrantId,
            otherPeer,
            _ =>
            {
                Interlocked.Increment(ref nonAuthorityCalls);
                return Task.CompletedTask;
            });

        var delegatedResult = Assert.IsType<DelegatedToAuthority>(delegated);
        Assert.Equal(authorityPeer, delegatedResult.RefreshAuthorityPeerId);
        Assert.Equal(0, nonAuthorityCalls);

        // 5 concurrent refresh requests on the authority peer invoke exchange exactly once.
        int authorityCalls = 0;
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var tasks = Enumerable.Range(0, 5)
            .Select(_ => service.RefreshGrantAsync(
                grant.GrantId,
                authorityPeer,
                async _ =>
                {
                    Interlocked.Increment(ref authorityCalls);
                    started.TrySetResult();
                    await release.Task.ConfigureAwait(false);
                }).AsTask())
            .ToArray();

        await started.Task;
        release.SetResult();
        var results = await Task.WhenAll(tasks);

        Assert.Equal(1, authorityCalls);
        Assert.All(results, static r => Assert.IsType<Refreshed>(r));

        // Authority transfer updates both coordinator and persisted grant.
        Assert.True(await service.TransferGrantAuthorityAsync(grant.GrantId, authorityPeer, otherPeer));
        var updatedGrant = await service.GetGrantAsync(grant.GrantId);
        Assert.Equal(otherPeer, updatedGrant?.RefreshAuthorityPeerId);

        int postTransferCalls = 0;
        var nowDelegated = await service.RefreshGrantAsync(grant.GrantId, authorityPeer, _ =>
        {
            Interlocked.Increment(ref postTransferCalls);
            return Task.CompletedTask;
        });
        Assert.Equal(otherPeer, Assert.IsType<DelegatedToAuthority>(nowDelegated).RefreshAuthorityPeerId);
        Assert.Equal(0, postTransferCalls);
    }

    // -------------------------------------------------------------------------
    // 7. Harness Config Generation, JSON Store Persistence & DI Wiring
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BuildHarnessConfigs_JsonFileStore_And_ServiceCollectionExtensions()
    {
        var storePath = Path.Combine(_tempRoot, "mcp-store.json");
        var services = new ServiceCollection();
        services.AddNoeMcpRegistry(options =>
        {
            options.StoreFilePath = storePath;
            options.MaxConfigBytes = 1024 * 1024;
        });

        await using var sp = services.BuildServiceProvider();
        var registry = sp.GetRequiredService<McpRegistryService>();
        Assert.Same(registry, sp.GetRequiredService<IMcpRegistry>());

        var reg = await registry.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "search",
            Scope = McpScope.Global,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://search.example.com/mcp",
            Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer ${secret:mcp/search-key}" }
        });
        Assert.True(reg.IsSuccess);

        var resolver = new MapSecretResolver(new Dictionary<string, string>
        {
            ["${secret:mcp/search-key}"] = "resolved-ephemeral-token"
        });

        var codex = await registry.BuildHarnessMcpConfigAsync(HarnessParity.Codex, [reg.Value], resolver);
        Assert.Equal("CODEX_HOME/config.toml", codex.TargetPath);
        Assert.Contains("[mcp_servers.search]", codex.Content, StringComparison.Ordinal);
        Assert.Contains("resolved-ephemeral-token", codex.Content, StringComparison.Ordinal);
        Assert.DoesNotContain("resolved-ephemeral-token", codex.ToString(), StringComparison.Ordinal);

        var opencode = await registry.BuildHarnessMcpConfigAsync(HarnessParity.OpenCodeV2, [reg.Value], resolver);
        Assert.Equal("opencode.json", opencode.TargetPath);
        Assert.Contains("\"type\": \"remote\"", opencode.Content, StringComparison.Ordinal);

        // Reload from atomic JSON store confirms persistence with secret ref intact (never plaintext).
        var reloadedStore = new JsonFileMcpStore(storePath);
        var reloaded = await reloadedStore.GetServerAsync(reg.Value.ServerId);
        Assert.NotNull(reloaded);
        Assert.Equal("Bearer ${secret:mcp/search-key}", reloaded!.Headers["Authorization"]);
        var rawFile = await File.ReadAllTextAsync(storePath);
        Assert.DoesNotContain("resolved-ephemeral-token", rawFile, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // 8. Regression Tests (H1-H2, M4-M7, L12-L14)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("Authorization", "Bearer\t${secret:mcp/a} rawtoken", "plaintext_credential_detected")]
    [InlineData("Authorization", "Basic\t${secret:mcp/a} rawtoken", "plaintext_credential_detected")]
    [InlineData("Cookie", "sid=real_session; x=${secret:mcp/a}", "secret_reference_required")]
    [InlineData("X-Api-Key", "${secret:mcp/a}:my_raw_key", "secret_reference_required")]
    public void Validate_RejectsMixedSecretTemplateAndPlaintextInSensitiveHeaders(string header, string value, string expectedCode)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "mixed-hdr",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { [header] = value }
        };

        var diags = McpSecretValidator.Validate(req);
        Assert.Contains(diags, d => d.Code == expectedCode);
        Assert.True(McpSecretValidator.LooksLikeRawCredential("Bearer\t${secret:mcp/a} rawtoken"));
        Assert.True(McpSecretValidator.LooksLikeRawCredential("Basic\trawtoken"));
    }

    [Theory]
    [InlineData("API_KEY", "prefix-${secret:mcp/a}")]
    [InlineData("GITHUB_TOKEN", "${secret:mcp/a}:suffix")]
    public void Validate_RejectsMixedSecretTemplateAndPlaintextInSensitiveEnv(string envKey, string value)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "mixed-env",
            Transport = McpTransportKind.Stdio,
            Command = "node",
            Env = new Dictionary<string, string> { [envKey] = value }
        };

        var diags = McpSecretValidator.Validate(req);
        Assert.Contains(diags, d => d.Code == "secret_reference_required");
    }

    [Theory]
    [InlineData("Authorization", "")]
    [InlineData("Authorization", "${secret:mcp/a}")]
    [InlineData("Authorization", "Bearer ${secret:mcp/a}")]
    [InlineData("Authorization", "Bearer\t${secret:mcp/a}")]
    [InlineData("Authorization", "Basic\t${secret:mcp/a}")]
    public void Validate_AllowsExactSensitiveHeaderShapes(string header, string value)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "ok-hdr",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { [header] = value }
        };

        Assert.Empty(McpSecretValidator.Validate(req));
    }

    [Theory]
    [InlineData("https://mcp.example.com/api?api_key=opaque123456")]
    [InlineData("https://mcp.example.com/api?access%5Ftoken=opaque123456")]
    [InlineData("https://mcp.example.com/api?ok=1&auth=secretvalue")]
    public void Validate_RejectsOpaqueSensitiveQueryParameters(string url)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "query-secret",
            Transport = McpTransportKind.StreamableHttp,
            Url = url
        };

        var diags = McpSecretValidator.Validate(req);
        Assert.Contains(diags, d => d.Code == "plaintext_credential_detected" && d.Field == "url");
    }

    [Fact]
    public void Validate_RejectsCliSecretFlagValues()
    {
        var separate = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "cli-sep",
            Transport = McpTransportKind.Stdio,
            Command = "my-mcp",
            Args = ["--token", "opaque123456"]
        });
        Assert.Contains(separate, d => d.Code == "secret_reference_required" && d.Field == "args[1]");

        var equals = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "cli-eq",
            Transport = McpTransportKind.Stdio,
            Command = "my-mcp",
            Args = ["--api-key=opaque123456"]
        });
        Assert.Contains(equals, d => d.Code == "secret_reference_required" && d.Field == "args[0]");

        var emptyOk = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "cli-empty",
            Transport = McpTransportKind.Stdio,
            Command = "my-mcp",
            Args = ["--token", ""]
        });
        Assert.Empty(emptyOk);

        var tpl = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "cli-tpl",
            Transport = McpTransportKind.Stdio,
            Command = "my-mcp",
            Args = ["--token", "${secret:mcp/a}"]
        });
        Assert.Contains(tpl, d => d.Code == "vault_secret_in_arguments");
    }

    [Fact]
    public async Task JsonFileMcpStore_DoesNotMutateMemoryWhenPersistFails()
    {
        var storePath = Path.Combine(_tempRoot, "atomic-store.json");
        var store = new JsonFileMcpStore(storePath);

        var initial = new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "initial",
            Scope = McpScope.Global,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/a"
        };
        await store.UpsertServerAsync(initial);

        var initialGrant = new McpOAuthGrant(initial.ServerId, GrantId.New(), PeerId.New(), SecretId.New());
        await store.UpsertGrantAsync(initialGrant);

        // Replace target file with a directory so File.Move(temp, _filePath, overwrite: true) fails.
        File.Delete(storePath);
        Directory.CreateDirectory(storePath);

        var second = new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "second",
            Scope = McpScope.Global,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/b"
        };
        await Assert.ThrowsAnyAsync<IOException>(async () => await store.UpsertServerAsync(second));
        Assert.Null(await store.GetServerAsync(second.ServerId));
        Assert.Null(await store.GetServerByScopeAndNameAsync(McpScope.Global, null, "second"));
        Assert.Single(await store.ListServersAsync());

        await Assert.ThrowsAnyAsync<IOException>(async () => await store.DeleteServerAsync(initial.ServerId));
        Assert.NotNull(await store.GetServerAsync(initial.ServerId));
        Assert.NotNull(await store.GetServerByScopeAndNameAsync(McpScope.Global, null, "initial"));

        var secondGrant = new McpOAuthGrant(initial.ServerId, GrantId.New(), PeerId.New(), SecretId.New());
        await Assert.ThrowsAnyAsync<IOException>(async () => await store.UpsertGrantAsync(secondGrant));
        Assert.Null(await store.GetGrantAsync(secondGrant.GrantId));
        Assert.Single(await store.ListGrantsAsync());
    }

    [Fact]
    public async Task RegistryService_OAuthMutationsStayConsistentWhenStoreFails()
    {
        var inner = new InMemoryMcpStore();
        var failing = new FailingGrantStore(inner);
        var coordinator = new OAuthRefreshCoordinator();
        var service = new McpRegistryService(failing, oauthCoordinator: coordinator);

        var server = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "oauth-atomic",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://oauth.example.com/mcp"
        });
        Assert.True(server.IsSuccess);

        var peerA = PeerId.New();
        var peerB = PeerId.New();
        var grant1 = new McpOAuthGrant(server.Value.ServerId, GrantId.New(), peerA, SecretId.New());

        // RegisterGrantAsync failure must not register authority in coordinator.
        failing.FailUpsertGrant = true;
        await Assert.ThrowsAsync<IOException>(async () => await service.RegisterGrantAsync(grant1));
        Assert.False(await coordinator.TransferAuthorityAsync(new OAuthGrantId(grant1.GrantId.Value), peerA, peerB));

        // Succeed once, then fail transfer persistence and verify coordinator reverts to peerA.
        failing.FailUpsertGrant = false;
        Assert.True((await service.RegisterGrantAsync(grant1)).IsSuccess);

        failing.FailUpsertGrant = true;
        await Assert.ThrowsAsync<IOException>(async () =>
            await service.TransferGrantAuthorityAsync(grant1.GrantId, peerA, peerB));

        Assert.Equal(peerA, (await service.GetGrantAsync(grant1.GrantId))?.RefreshAuthorityPeerId);
        int called = 0;
        var refreshResult = await service.RefreshGrantAsync(grant1.GrantId, peerA, _ =>
        {
            called++;
            return Task.CompletedTask;
        });
        Assert.IsType<Refreshed>(refreshResult);
        Assert.Equal(1, called);
    }

    [Fact]
    public async Task CodexToml_EscapesControlCharactersAndNewlines()
    {
        var service = new McpRegistryService(new InMemoryMcpStore());
        var server = new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "toml-esc",
            Scope = McpScope.Global,
            Transport = McpTransportKind.Stdio,
            Command = "cmd",
            Args = ["a\\b\"c\bd\te\nf\fg\rh\u001Bi\u007Fj"]
        };

        var config = await service.BuildHarnessMcpConfigAsync(
            HarnessParity.Codex,
            [server],
            new MapSecretResolver(new Dictionary<string, string>()));

        Assert.Contains(
            """args = ["a\\b\"c\bd\te\nf\fg\rh\u001Bi\u007Fj"]""",
            config.Content,
            StringComparison.Ordinal);
    }

    [Fact]
    public async Task ExpandDictionary_SinglePassNoDoubleExpansion_AndRejectsControlChars()
    {
        var service = new McpRegistryService(new InMemoryMcpStore());
        var server = new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "expand-test",
            Scope = McpScope.Global,
            Transport = McpTransportKind.Stdio,
            Command = "cmd",
            Env = new Dictionary<string, string>
            {
                ["ONCE"] = "${secret:mcp/first}-${secret:mcp/first}",
                ["BAD_TAB"] = "${secret:mcp/tab}",
                ["BAD_ESC"] = "${secret:mcp/esc}",
                ["BAD_DEL"] = "${secret:mcp/del}"
            }
        };

        int firstCalls = 0;
        var resolver = new CountingSecretResolver((reference, _) =>
        {
            if (reference == "${secret:mcp/first}")
            {
                firstCalls++;
                return "val-${secret:mcp/second}";
            }

            return reference switch
            {
                "${secret:mcp/second}" => "SHOULD-NOT-EXPAND",
                "${secret:mcp/tab}" => "abc\tdef",
                "${secret:mcp/esc}" => "abc\u001Bdef",
                "${secret:mcp/del}" => "abc\u007Fdef",
                _ => null
            };
        });

        var config = await service.BuildHarnessMcpConfigAsync(HarnessParity.ClaudeCode, [server], resolver);
        Assert.Equal(1, firstCalls);
        Assert.Contains("val-${secret:mcp/second}-val-${secret:mcp/second}", config.Content, StringComparison.Ordinal);
        Assert.DoesNotContain("SHOULD-NOT-EXPAND", config.Content, StringComparison.Ordinal);
        Assert.Equal(3, config.Warnings.Count(w => w.Code == "invalid_resolved_secret"));
    }

    [Fact]
    public void ServiceCollectionExtensions_ValidatesOptions_AndResolvesDiOptions()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new ServiceCollection().AddNoeMcpRegistry(o => o.MaxConfigBytes = 0));
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new ServiceCollection().AddNoeMcpRegistry(o => o.MaxProxySchemaBytes = 1));

        var preRegistered = new NoeMcpOptions
        {
            StoreFilePath = Path.Combine(_tempRoot, "pre-registered.json"),
            MaxConfigBytes = 64,
            MaxProxySchemaBytes = 256
        };
        var services = new ServiceCollection();
        services.AddSingleton(preRegistered);
        services.AddNoeMcpRegistry(o =>
        {
            o.StoreFilePath = null;
            o.MaxConfigBytes = 1024;
            o.MaxProxySchemaBytes = 4096;
        });

        using var sp = services.BuildServiceProvider();
        Assert.IsType<JsonFileMcpStore>(sp.GetRequiredService<IMcpStore>());

        var importer = sp.GetRequiredService<McpConfigImporter>();
        var tooBig = importer.Import("{\"mcpServers\":{\"a\":{\"url\":\"https://example.com/" + new string('x', 80) + "\"}}}", McpScope.Global);
        Assert.Equal(NoeErrorCode.BudgetExceeded, tooBig.Error?.Code);

        var exposure = sp.GetRequiredService<McpToolExposureService>();
        Assert.Equal(256, exposure.MaxProxySchemaBytes);
    }

    [Fact]
    public void CompactSchema_PreservesSurrogatePairs_AndCompactsManyOptionalProperties()
    {
        var adapter = StandaloneMcpUpstreamAdapter.Default;

        // 119 BMP chars + 1 surrogate pair (chars 119..120) + trailing text.
        var desc = new string('a', 119) + "🚀" + new string('b', 400);
        var surrogateSchema = JsonSerializer.SerializeToElement(new
        {
            type = "object",
            description = desc
        });

        var compactedSurrogate = adapter.CompactSchemaToBudget(surrogateSchema, 200);
        var compactedDesc = compactedSurrogate.GetProperty("description").GetString()!;
        Assert.EndsWith("...", compactedDesc, StringComparison.Ordinal);
        var prefix = compactedDesc[..^3];
        Assert.Equal(119, prefix.Length);
        Assert.False(char.IsHighSurrogate(prefix[^1]));

        // Many optional properties compacted accurately to <= maxBytes while keeping required field.
        var props = new JsonObject { ["req"] = new JsonObject { ["type"] = "string" } };
        for (int i = 0; i < 250; i++)
        {
            props[$"opt_{i:D3}"] = new JsonObject
            {
                ["type"] = "string",
                ["description"] = new string('d', 40)
            };
        }

        var bigObj = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = props,
            ["required"] = new JsonArray("req")
        };
        using var bigDoc = JsonDocument.Parse(bigObj.ToJsonString());
        var compactedMany = adapter.CompactSchemaToBudget(bigDoc.RootElement, 1024);
        Assert.True(Encoding.UTF8.GetByteCount(compactedMany.GetRawText()) <= 1024);
        Assert.True(compactedMany.GetProperty("properties").TryGetProperty("req", out _));
    }

    // -------------------------------------------------------------------------
    // 9. Regression Tests (R-REMCP2: FX-MCP3)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("https://mcp.example.com/api?ok=1;api_key=opaque123456")]
    [InlineData("https://mcp.example.com/api#access_token=opaque123456")]
    [InlineData("https://mcp.example.com/api#ghp_1234567890abcdefghijklmnopqrstuvwxyz")]
    public void Validate_RejectsSemicolonQueryAndFragmentCredentials(string url)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "url-bypass",
            Transport = McpTransportKind.StreamableHttp,
            Url = url
        };

        var diags = McpSecretValidator.Validate(req);
        Assert.Contains(diags, d => d.Code == "plaintext_credential_detected" && d.Field == "url");
    }

    [Theory]
    [InlineData("https://mcp.example.com/api?ok=1;mode=fast")]
    [InlineData("https://mcp.example.com/api#section-1")]
    public void Validate_AllowsBenignSemicolonQueryAndFragment(string url)
    {
        var req = new McpServerRegistrationRequest
        {
            Name = "url-ok",
            Transport = McpTransportKind.StreamableHttp,
            Url = url
        };

        Assert.Empty(McpSecretValidator.Validate(req));
    }

    [Fact]
    public void Validate_HandlesHeaderAndShortSecretCliFlags()
    {
        string[][] rejected =
        [
            ["--header", "Authorization: Bearer opaque123456"],
            ["-H", "Authorization: Bearer opaque123456"],
            ["--header=Authorization: Bearer opaque123456"],
            ["-H=Authorization: Bearer opaque123456"],
            ["-HAuthorization: Bearer opaque123456"],
            ["-t", "opaque123456"],
            ["-t=opaque123456"],
            ["-popaque123456"],
            ["-topaque123456"]
        ];

        foreach (var args in rejected)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-reject",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.NotEmpty(diags);
        }

        string[][] allowed =
        [
            ["--header", "Authorization: Bearer ${secret:mcp/tok}"],
            ["--header=Authorization: Bearer ${secret:mcp/tok}"],
            ["-H", "Accept: application/json"],
            ["-h"]
        ];

        foreach (var args in allowed)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-allow",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.Empty(diags);
        }

        var redacted = StandaloneMcpUpstreamAdapter.Default.RedactArguments(
            ["--header", "Authorization: Bearer opaque123456", "-H", "Accept: application/json", "-t", "tok1", "-psecret1", "-ttok2"]);
        Assert.Equal("Authorization: [redacted]", redacted[1]);
        Assert.Equal("Accept: application/json", redacted[3]);
        Assert.Equal("[redacted]", redacted[5]);
        Assert.Equal("-p[redacted]", redacted[6]);
        Assert.Equal("-t[redacted]", redacted[7]);
    }

    [Fact]
    public void Validate_UsesStrictAnchorsSinglelineAndOAuthControlChecks()
    {
        Assert.False(McpSecretValidator.IsExactSecretReference("${secret:mcp/a}\n"));
        Assert.False(McpSecretValidator.IsExactSecretReference("Bearer ${secret:mcp/a}\n"));
        Assert.True(McpSecretValidator.LooksLikeRawCredential("Bearer opaque123456\nline2"));
        Assert.Equal(McpRedactionHelper.RedactedMarker, McpRedactionHelper.RedactValue("Authorization", "${secret:mcp/a}\n"));

        var badHeader1 = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "nl-hdr-1",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { ["Authorization"] = "${secret:mcp/a}\n" }
        });
        Assert.Contains(badHeader1, d => d.Code == "invalid_header_value");

        var badHeader2 = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "nl-hdr-2",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer ${secret:mcp/a}\n" }
        });
        Assert.Contains(badHeader2, d => d.Code == "invalid_header_value");

        var badOAuth = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "nl-oauth",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            OAuth = new McpOAuthConfig { ClientSecretRef = "${secret:mcp/a}\n" }
        });
        Assert.Contains(badOAuth, d => d.Code == "invalid_secret_ref" && d.Field == "oauth.clientSecretRef");
    }

    [Fact]
    public async Task JsonFileMcpStore_CreatesRestrictedUnixPermissions()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var restrictedDir = Path.Combine(_tempRoot, "private-mcp-dir");
        var storePath = Path.Combine(restrictedDir, "store.json");
        var store = new JsonFileMcpStore(storePath);

        await store.UpsertServerAsync(new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "perm-test",
            Scope = McpScope.Global,
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/api"
        });

        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
            File.GetUnixFileMode(restrictedDir));
        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite,
            File.GetUnixFileMode(storePath));
    }

    [Fact]
    public async Task TransferGrantAuthority_PersistsFirstAndGuardsRevert()
    {
        var inner = new InMemoryMcpStore();
        var intercept = new InterceptingGrantStore(inner);
        var coordinator = new OAuthRefreshCoordinator();
        var service = new McpRegistryService(intercept, oauthCoordinator: coordinator);

        var server = await service.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = "oauth-order",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://oauth.example.com/mcp"
        });
        Assert.True(server.IsSuccess);

        var peerA = PeerId.New();
        var peerB = PeerId.New();
        var grant = new McpOAuthGrant(server.Value.ServerId, GrantId.New(), peerA, SecretId.New());
        Assert.True((await service.RegisterGrantAsync(grant)).IsSuccess);

        // During UpsertGrantAsync for transfer, peerB must still be delegated to peerA.
        int peerBCalls = 0;
        intercept.OnUpsertGrant = async () =>
        {
            var r = await service.RefreshGrantAsync(grant.GrantId, peerB, _ =>
            {
                Interlocked.Increment(ref peerBCalls);
                return Task.CompletedTask;
            });
            Assert.Equal(peerA, Assert.IsType<DelegatedToAuthority>(r).RefreshAuthorityPeerId);
        };

        Assert.True(await service.TransferGrantAuthorityAsync(grant.GrantId, peerA, peerB));
        Assert.Equal(0, peerBCalls);
        Assert.Equal(peerB, (await service.GetGrantAsync(grant.GrantId))?.RefreshAuthorityPeerId);

        // When TransferAuthorityAsync is canceled AND store revert throws, original exception is preserved.
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var inFlight = service.RefreshGrantAsync(grant.GrantId, peerB, async _ =>
        {
            started.TrySetResult();
            await release.Task.ConfigureAwait(false);
        });
        await started.Task;

        intercept.OnUpsertGrant = null;
        int upsertCount = 0;
        intercept.OnUpsertGrant = () =>
        {
            upsertCount++;
            if (upsertCount == 2)
            {
                throw new IOException("simulated revert failure");
            }

            return Task.CompletedTask;
        };

        using var cts = new CancellationTokenSource();
        var transferTask = service.TransferGrantAuthorityAsync(grant.GrantId, peerB, peerA, cts.Token).AsTask();
        await cts.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await transferTask);
        release.SetResult();
        await inFlight;
    }

    [Fact]
    public void StripQueryAndUserInfo_And_ToString_RedactMalformedUrlsAndCommands()
    {
        Assert.Equal(
            "https://bad host:99999/api",
            McpRedactionHelper.StripQueryAndUserInfo("https://user:pass@bad host:99999/api?token=secret#frag"));
        Assert.Equal("https://", McpRedactionHelper.StripQueryAndUserInfo("https://"));

        const string secretCmd = "ghp_commandSecretToken1234567890";
        var record = new McpServerRecord
        {
            ServerId = McpServerId.New(),
            Name = "cmd-rec",
            Scope = McpScope.Global,
            Transport = McpTransportKind.Stdio,
            Command = secretCmd
        };
        Assert.DoesNotContain(secretCmd, record.ToString(), StringComparison.Ordinal);
        Assert.Contains(McpRedactionHelper.RedactedMarker, record.ToString(), StringComparison.Ordinal);

        var req = new McpServerRegistrationRequest
        {
            Name = "cmd-req",
            Transport = McpTransportKind.Stdio,
            Command = secretCmd
        };
        Assert.DoesNotContain(secretCmd, req.ToString(), StringComparison.Ordinal);
        Assert.Contains(McpRedactionHelper.RedactedMarker, req.ToString(), StringComparison.Ordinal);

        var entry = new UpstreamMcpServerEntry("cmd-entry", McpTransportKind.Stdio, secretCmd, [], null, new Dictionary<string, string>(), null, new Dictionary<string, string>(), null, [], ".mcp.json");
        Assert.DoesNotContain(secretCmd, entry.ToString(), StringComparison.Ordinal);
        Assert.Contains(McpRedactionHelper.RedactedMarker, entry.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void CompactSchema_Pass4SkipsSimplificationWhenAlreadyWithinBudget()
    {
        var adapter = StandaloneMcpUpstreamAdapter.Default;
        var props = new JsonObject
        {
            ["req"] = new JsonObject
            {
                ["type"] = "string",
                ["minLength"] = 1
            }
        };
        for (int i = 0; i < 60; i++)
        {
            props[$"o_{i:D2}"] = new JsonObject { ["type"] = "string" };
        }

        var schemaObj = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = props,
            ["required"] = new JsonArray("req")
        };

        var afterPass3 = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["req"] = new JsonObject { ["type"] = "string", ["minLength"] = 1 }
            },
            ["required"] = new JsonArray("req"),
            ["x-noe-truncated"] = true
        };
        int exactBudget = Encoding.UTF8.GetByteCount(afterPass3.ToJsonString());

        using var doc = JsonDocument.Parse(schemaObj.ToJsonString());
        var compacted = adapter.CompactSchemaToBudget(doc.RootElement, exactBudget);
        Assert.True(Encoding.UTF8.GetByteCount(compacted.GetRawText()) <= exactBudget);
        Assert.Equal(1, compacted.GetProperty("properties").GetProperty("req").GetProperty("minLength").GetInt32());
    }

    [Theory]
    [InlineData("Bearer\f${secret:mcp/a}")]
    [InlineData("Bearer\v${secret:mcp/a}")]
    [InlineData("val\u007Fend")]
    public void Validate_RejectsC0AndDelControlCharsInHeadersAndArgs(string value)
    {
        var hdrDiags = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "ctrl-hdr",
            Transport = McpTransportKind.StreamableHttp,
            Url = "https://mcp.example.com/rpc",
            Headers = new Dictionary<string, string> { ["Authorization"] = value }
        });
        Assert.Contains(hdrDiags, d => d.Code == "invalid_header_value");

        var argDiags = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "ctrl-arg",
            Transport = McpTransportKind.Stdio,
            Command = "my-mcp",
            Args = [value]
        });
        Assert.Contains(argDiags, d => d.Code == "invalid_arg");

        Assert.True(McpSecretValidator.ContainsControlOrCrlf("\t"));
        Assert.False(McpSecretValidator.ContainsControlOrCrlf("\t", allowTab: true));
        Assert.True(McpSecretValidator.ContainsControlOrCrlf("\f", allowTab: true));
        Assert.True(McpSecretValidator.ContainsControlOrCrlf("\v", allowTab: true));
    }

    [Fact]
    public async Task Importer_MaxValueConfigBytes_DoesNotOverflow()
    {
        var importer = new McpConfigImporter(maxConfigBytes: int.MaxValue);
        const string json = """{"mcpServers":{"ok":{"type":"http","url":"https://mcp.example.com/v1"}}}""";
        await using var stream = new MemoryStream(Encoding.UTF8.GetBytes(json));

        var result = await importer.ImportFromStreamAsync(stream, McpScope.Global);
        Assert.True(result.IsSuccess);
        Assert.Single(result.Value.Servers);
    }

    // -------------------------------------------------------------------------
    // 10. Regression Tests (R-REMCP3: FX-MCP4)
    // -------------------------------------------------------------------------

    [Fact]
    public void Validate_And_Redact_HandlesColonDelimitedHeaderFlags()
    {
        string[][] rejected =
        [
            ["-H:Authorization: Bearer opaque123456"],
            ["--header:Authorization: Bearer opaque123456"],
            ["--HEADER:Authorization: Bearer opaque123456"],
            ["-H:X-Api-Key: opaque123456"],
            ["--header:Cookie: session=opaque123456"]
        ];

        foreach (var args in rejected)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-colon-reject",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.NotEmpty(diags);
        }

        string[][] allowed =
        [
            ["-H:Authorization: Bearer ${secret:mcp/tok}"],
            ["--header:Authorization: Bearer ${secret:mcp/tok}"],
            ["-H:Accept: application/json"],
            ["--header:Accept: application/json"]
        ];

        foreach (var args in allowed)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-colon-allow",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.Empty(diags);
        }

        var redacted = StandaloneMcpUpstreamAdapter.Default.RedactArguments(
        [
            "-H:Authorization: Bearer opaque123456",
            "--header:Authorization: Bearer opaque123456",
            "--HEADER:Cookie: session=opaque123456",
            "-H:Accept: application/json",
            "--header:Accept: application/json"
        ]);
        Assert.Equal("-H:Authorization: [redacted]", redacted[0]);
        Assert.Equal("--header:Authorization: [redacted]", redacted[1]);
        Assert.Equal("--HEADER:Cookie: [redacted]", redacted[2]);
        Assert.Equal("-H:Accept: application/json", redacted[3]);
        Assert.Equal("--header:Accept: application/json", redacted[4]);
    }

    [Fact]
    public void Validate_And_Redact_ShortSecretFlagsAreCaseSensitive()
    {
        string[][] allowed =
        [
            ["-P", "8080"],
            ["-T", "30"],
            ["-P=8080"],
            ["-T=30"],
            ["-P8080"],
            ["-T30"]
        ];

        foreach (var args in allowed)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-upper-short-ok",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.Empty(diags);
        }

        string[][] rejected =
        [
            ["-p", "opaque123456"],
            ["-t", "opaque123456"],
            ["--TOKEN", "opaque123456"],
            ["--Api-Key=opaque123456"]
        ];

        foreach (var args in rejected)
        {
            var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
            {
                Name = "cli-secret-flag-reject",
                Transport = McpTransportKind.Stdio,
                Command = "my-mcp",
                Args = args
            });
            Assert.NotEmpty(diags);
        }

        var redacted = StandaloneMcpUpstreamAdapter.Default.RedactArguments(
            ["-P", "8080", "-T", "30", "-P=8080", "-T=30", "-p", "secret1", "--TOKEN", "tok1"]);
        Assert.Equal(["-P", "8080", "-T", "30", "-P=8080", "-T=30", "-p", "[redacted]", "--TOKEN", "[redacted]"], redacted);
    }

    [Theory]
    [InlineData("https://mcp.example.com/api?v=Bearer%20opaque123")]
    [InlineData("https://mcp.example.com/api?v=ghp%5F1234567890")]
    [InlineData("https://mcp.example.com/api?v=Bearer+opaque123")]
    [InlineData("https://mcp.example.com/api?Bearer%20opaque123")]
    [InlineData("https://mcp.example.com/api#Bearer%20opaque123")]
    [InlineData("https://mcp.example.com/api#ghp%5F1234567890")]
    [InlineData("https://mcp.example.com/api?v=Bearer%20opaque123%ZZ")]
    public void Validate_RejectsPercentEncodedCredentialsInQueryAndFragment(string url)
    {
        var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "encoded-url-cred",
            Transport = McpTransportKind.StreamableHttp,
            Url = url
        });

        Assert.Contains(diags, d => d.Code == "plaintext_credential_detected" && d.Field == "url");
    }

    [Theory]
    [InlineData("https://mcp.example.com/api?v=100%ZZ")]
    [InlineData("https://mcp.example.com/api?pct=50%")]
    [InlineData("https://mcp.example.com/api#100%ZZ")]
    [InlineData("https://mcp.example.com/api#50%")]
    public void Validate_HandlesInvalidPercentEscapesWithoutThrowing(string url)
    {
        var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "invalid-pct-ok",
            Transport = McpTransportKind.StreamableHttp,
            Url = url
        });

        Assert.Empty(diags);
    }

    [Theory]
    [InlineData("my-mcp\targ")]
    [InlineData("my-mcp\u001Barg")]
    [InlineData("my-mcp\farg")]
    [InlineData("my-mcp\varg")]
    [InlineData("my-mcp\u007Farg")]
    public void Validate_RejectsControlCharactersInStdioCommand(string command)
    {
        var diags = McpSecretValidator.Validate(new McpServerRegistrationRequest
        {
            Name = "ctrl-cmd",
            Transport = McpTransportKind.Stdio,
            Command = command
        });

        Assert.Contains(diags, d => d.Code == "invalid_command" && d.Field == "command");
    }

    private sealed class InterceptingGrantStore(IMcpStore inner) : IMcpStore
    {
        public Func<Task>? OnUpsertGrant { get; set; }

        public ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default) => inner.GetServerAsync(serverId, ct);
        public ValueTask<McpServerRecord?> GetServerByScopeAndNameAsync(McpScope scope, string? scopeId, string name, CancellationToken ct = default) => inner.GetServerByScopeAndNameAsync(scope, scopeId, name, ct);
        public ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(CancellationToken ct = default) => inner.ListServersAsync(ct);
        public ValueTask UpsertServerAsync(McpServerRecord record, CancellationToken ct = default) => inner.UpsertServerAsync(record, ct);
        public ValueTask<bool> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default) => inner.DeleteServerAsync(serverId, ct);
        public ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default) => inner.GetGrantAsync(grantId, ct);
        public ValueTask<IReadOnlyList<McpOAuthGrant>> ListGrantsAsync(CancellationToken ct = default) => inner.ListGrantsAsync(ct);

        public async ValueTask UpsertGrantAsync(McpOAuthGrant grant, CancellationToken ct = default)
        {
            if (OnUpsertGrant is not null)
            {
                await OnUpsertGrant().ConfigureAwait(false);
            }

            await inner.UpsertGrantAsync(grant, ct).ConfigureAwait(false);
        }
    }

    private sealed class MapSecretResolver(IReadOnlyDictionary<string, string> secrets) : ISecretGrantResolver
    {
        public ValueTask<string?> ResolveSecretAsync(string secretReference, McpServerRecord server, CancellationToken ct = default)
            => ValueTask.FromResult(secrets.GetValueOrDefault(secretReference));
    }

    private sealed class CountingSecretResolver(Func<string, McpServerRecord, string?> resolve) : ISecretGrantResolver
    {
        public ValueTask<string?> ResolveSecretAsync(string secretReference, McpServerRecord server, CancellationToken ct = default)
            => ValueTask.FromResult(resolve(secretReference, server));
    }

    private sealed class FailingGrantStore(IMcpStore inner) : IMcpStore
    {
        public bool FailUpsertGrant { get; set; }

        public ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default) => inner.GetServerAsync(serverId, ct);
        public ValueTask<McpServerRecord?> GetServerByScopeAndNameAsync(McpScope scope, string? scopeId, string name, CancellationToken ct = default) => inner.GetServerByScopeAndNameAsync(scope, scopeId, name, ct);
        public ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(CancellationToken ct = default) => inner.ListServersAsync(ct);
        public ValueTask UpsertServerAsync(McpServerRecord record, CancellationToken ct = default) => inner.UpsertServerAsync(record, ct);
        public ValueTask<bool> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default) => inner.DeleteServerAsync(serverId, ct);
        public ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default) => inner.GetGrantAsync(grantId, ct);
        public ValueTask<IReadOnlyList<McpOAuthGrant>> ListGrantsAsync(CancellationToken ct = default) => inner.ListGrantsAsync(ct);
        public ValueTask UpsertGrantAsync(McpOAuthGrant grant, CancellationToken ct = default)
            => FailUpsertGrant ? throw new IOException("simulated persist failure") : inner.UpsertGrantAsync(grant, ct);
    }
}
