# Noe Changes — `CodeAlta.Plugin.Mcp` (Packet `C08e`)

This document tracks the additive, backwards-compatible changes made in `CodeAlta.Plugin.Mcp` for Noe (`Noe.Registry` / packet `N08`) so downstream Noe assemblies can reuse CodeAlta's MCP parsers, template expansion, OAuth forwarding, redaction, and tool-forwarding helpers without `InternalsVisibleTo` or reflection.

## Upstream Edits (`// NOE:`)

- [`McpRuntimeService.cs`](McpRuntimeService.cs)
  - `CallResolvedToolAsync`: attaches W3C `traceparent` (and `tracestate` when present) to MCP request `_meta` via `NoeAdapters.McpTraceContextAdapter.CreateRequestOptions()` when `Activity.Current` uses `ActivityIdFormat.W3C`. When no W3C activity is active, `RequestOptions` remains `null` (preserving upstream behavior).
  - Visibility widened from `private static` to `internal static` (no behavioral changes) for:
    - `ValidateRuntimeDefinition`
    - `ValidateOAuthOptions`
    - `ExpandDictionary`
    - `TryExpandEnvironmentVariables`
    - `IsValidHttpHeaderName`
    - `ConvertToolResult`
    - `RedactJsonElement`
    - `CreateAlias`
    - `IsRuntimeException`
    - `RedactRuntimeMessage`
  - Added `internal static CreateAliasPartMap(IReadOnlyList<string>)` sharing the same sanitization + SHA-256 collision-suffix algorithm as `CreateServerAliasPartMap` and `CreateToolAliasPartMap`.

## Added Public Adapters (`CodeAlta.Plugin.Mcp.NoeAdapters`)

| Adapter File | Public Types | Internal Helpers Wrapped |
|---|---|---|
| [`NoeAdapters/McpAdapterModels.cs`](NoeAdapters/McpAdapterModels.cs) | `NoeMcpConfigScope`, `NoeMcpConfigFlavor`, `NoeMcpConfigOrigin`, `NoeMcpTransportKind`, `NoeMcpSkipReason`, `NoeMcpOAuthConfig`, `NoeMcpOAuthTokenStatus`, `NoeMcpServerDefinition`, `NoeMcpSkippedServer`, `NoeMcpConfigSource`, `NoeMcpEffectiveServer`, `NoeMcpShadowedServer`, `NoeMcpConfigSnapshot`, `NoeMcpConfigParseResult`, `NoeMcpDiagnostic`, `NoeMcpExternalContext`, `NoeMcpConfigDiscoveryOptions`, `NoeMcpPolicySnapshot`, `NoeMcpServerPolicySnapshot` | `McpConfigModels.cs`, `McpOAuthOptions`, `McpOAuthTokenStatus`, `McpPolicyOptions`, `McpServerPolicyOptions`, `McpRuntimeDiagnostic`, `McpExternalContext` |
| [`NoeAdapters/McpConfigParserAdapter.cs`](NoeAdapters/McpConfigParserAdapter.cs) | `McpConfigParserAdapter` | `McpConfigFormatAdapter` (`CreateEmptyDocument`, `ParseDocument`, `ParseExternalDocument`, `ReadServers`, `ReadExternalServers`, `AddOrUpdateServer`, `RemoveServer`, `Serialize`), `McpConfigDiscovery` (`Discover`, `GetGlobalConfigPath`, `GetProjectConfigPath`, `GetUserHome`, `SessionServersPath`), `McpBoundedTextReader.Read`, `McpPolicyLoader` (`Load`, `LoadBoundedForInventory`), `McpBuiltInServers` (`ForThisComputer`, `SourcePath`) |
| [`NoeAdapters/McpTemplateExpansionAdapter.cs`](NoeAdapters/McpTemplateExpansionAdapter.cs) | `McpTemplateExpansionAdapter`, `NoeMcpVariableNormalizationResult`, `NoeMcpTemplateExpansionResult`, `NoeMcpServerExpansionResult` | `McpExternalVariables` (`TryNormalize`, `ResolveProjectFolders`), `McpRuntimeService` (`TryExpandEnvironmentVariables`, `ExpandDictionary`, `ValidateRuntimeDefinition`, `IsValidHttpHeaderName`), `McpConfigDiscovery.GetUserHome` |
| [`NoeAdapters/McpRedactionAdapter.cs`](NoeAdapters/McpRedactionAdapter.cs) | `McpRedactionAdapter` | `McpRedactor` (`RedactValue`, `RedactDictionary`, `RedactArguments`, `RedactUrl`, `RestoreReferences`), `McpRuntimeService.RedactRuntimeMessage` |
| [`NoeAdapters/McpOAuthAdapter.cs`](NoeAdapters/McpOAuthAdapter.cs) | `McpOAuthAdapter` | `McpOAuthForwarding.AuthorizeAsync`, `McpOAuthBrowserAuthorization` (`DefaultTimeout`, `AuthorizeAsync`, `FormatPrompt`, `FormatDuration`), `McpOAuthTokenCache` (`GetTokenPath`, `GetStatusAsync`, `GetStatus`, `Delete`), `McpRuntimeService.ValidateOAuthOptions` |
| [`NoeAdapters/McpTraceContextAdapter.cs`](NoeAdapters/McpTraceContextAdapter.cs) | `McpTraceContextAdapter` | W3C `traceparent` / `tracestate` extraction, validation, non-mutating MCP `_meta` injection, and `ModelContextProtocol.RequestOptions` construction |
| [`NoeAdapters/McpToolForwardingAdapter.cs`](NoeAdapters/McpToolForwardingAdapter.cs) | `McpToolForwardingAdapter`, `NoeMcpToolDescriptor`, `NoeMcpToolAppMeta`, `NoeMcpToolForwardOptions`, `NoeMcpContentBlock`, `NoeMcpAppResult`, `NoeMcpToolCallResult`, `NoeMcpToolForwardOutcome` | `McpToolReference` (`Prefix`, `OfServer`, `OfTool`, `TryParse`), `McpRuntimeService` (`SanitizeAliasPart`, `CreateAlias`, `CreateAliasPartMap`, `FilterByQuery`, `MatchesQuery`, `ConvertToolResult`, `RedactJsonElement`, `IsRuntimeException`), `McpApps` (`ExtensionId`, `HtmlMimeType`, `ResourceScheme`, `ModelVisibility`, `AppVisibility`, `CreateCapability`, `ReadToolMeta`, `IsVisibleToModel`, `IsVisibleToApp`, `IsResourceUri`, `IsHtmlMimeType`, `ReadResourceMeta`), `McpServerInstructions` (`MaximumChars`, `MaximumPromptChars`, `MaximumRecordBytes`, `Provenance`, `Normalize`, `FormatPrompt`, `ForRecord`), plus ≤ 8 KiB proxy schema budgeting and `McpClient.CallToolAsync` forwarding with `_meta` traceparent propagation |

## Secret-Safety Invariants

- `NoeMcpOAuthConfig.ToString()` never prints `ClientSecret` (emits `HasClientSecret = true/false`).
- `NoeMcpServerDefinition.ToString()` redacts `Url` query parameters and `Args` via `McpRedactor`, emits only key names for `Env` and `Headers` (never raw values), and delegates `OAuth` formatting to `NoeMcpOAuthConfig.ToString()`.
- `NoeMcpTemplateExpansionResult.ToString()` never emits `ExpandedValue`.
- `NoeMcpToolCallResult.ToString()`, `NoeMcpContentBlock.ToString()`, and `NoeMcpAppResult.ToString()` emit only structural metadata (counts/lengths/URIs), never raw tool outputs, base64 payloads, or JSON content.
- Diagnostics returned by `TryParseExternalConfig`, `NormalizeExternalVariables`, `ExpandAndValidateServer`, `ValidateDefinition`, `ValidateOAuthConfig`, and `ForwardToolCallAsync` pass through `McpRedactor` so raw secrets are never exposed.
