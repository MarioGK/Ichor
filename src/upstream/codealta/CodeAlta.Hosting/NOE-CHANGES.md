# Noe Changes to `CodeAlta.Hosting`

Upstream pin: CodeAlta `089bd4349363410d23dc886624dfab7a3f7d6ff5` (see `../UPSTREAM.json`).

## Packet C08c — Remove Copilot Provider, Account, and Policy Integration

GitHub Copilot is excluded from Noe's adopted CodeAlta slice (plan §2.1, §2.3).

### Removed Files
- `ConfiguredCopilotAccount.cs` — Copilot SDK provider description and policy/environment token resolution.
- `ConfiguredCopilotAuthentication.cs` — Copilot device-flow login, credential deletion, and cached status wrapper.
- `CopilotManagedPolicySource.cs` — Copilot enterprise managed policy background reader and cache.
- `CopilotPolicySnapshot.cs` — Copilot managed policy snapshot and entry records.

### Modified Files
- `CodeAlta.Hosting.csproj` — Removed the upstream Copilot agent `<ProjectReference>`.
- `ConfiguredModelProviderRegistryBuilder.cs` — Removed `TryCreateCopilotDirectProvider`, `CreateCopilotDirectProfile`, and the `copilot` models.dev provider-id alias. Passing a `copilot` or `copilot-sdk` provider type now throws `NotSupportedException` instead of silently skipping registration.
- `ConfiguredProviderLogin.cs` — Removed Copilot login mode, `FromCopilot`, and Copilot device-flow login/status/sign-out branches. `SupportsLogin` returns `false` and `GetLoginModes` returns empty for `copilot`; calling `LoginAsync`, `GetStatusAsync`, or `SignOutAsync` with `copilot` or `copilot-sdk` throws `NotSupportedException`.
- `ConfiguredProviderUsage.cs` — Removed `copilot` and `copilot-sdk` from `Supports`, removed `copilot-sdk` from `DescribePluginProvider`, and replaced Copilot usage reading in `ReadWithSourceAsync` with `NotSupportedException`.
