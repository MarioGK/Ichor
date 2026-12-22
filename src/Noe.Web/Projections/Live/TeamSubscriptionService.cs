using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Secrets.Service;
using static Noe.Web.Projections.Live.LiveTeamSubscriptionStore;

namespace Noe.Web.Projections.Live;

public interface ICodexModelDiscovery
{
    Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, CancellationToken ct);
    Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, string? accountId, CancellationToken ct) =>
        DiscoverAsync(workspace, ct);
}

public interface IOpenCodeModelDiscovery
{
    Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, CancellationToken ct);
    Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, string? accountId, CancellationToken ct) =>
        DiscoverAsync(workspace, ct);
}

public sealed class TeamSubscriptionService(
    LiveTeamSubscriptionStore store, IIdentityStore identity, IIdentitySessionService sessions,
    IVaultService? vault = null, Func<WorkspaceId, Task>? invalidateTeam = null,
    Func<WorkspaceId, string, string, bool?>? audioSupport = null, ICodexModelDiscovery? discovery = null,
    IOpenCodeModelDiscovery? openCodeDiscovery = null,
    Action<WorkspaceId, TeamSubscriptionKind, string>? deleteCliHome = null) : INoeTeamSubscriptionService
{
    private readonly ConcurrentDictionary<WorkspaceId, SemaphoreSlim> _gates = new();
    private readonly ConcurrentDictionary<(WorkspaceId, TeamSubscriptionKind), SemaphoreSlim> _discoveryGates = new();
    private static readonly Principal SystemActor = new(PrincipalKind.System);
    private static string Scope(WorkspaceId team) => $"team:{team.Value}";
    private static string Name(string id) => $"team.sub.{id}.secret";
    private static LiveCommandException VaultFailure() => new("team_credential_vault_unavailable", 503);

    private static void RequireUser(IIdentityTransaction tx, UserId user)
    {
        if (tx.FindUser(user) is not { Account.DisabledAt: null })
            throw new UnauthorizedAccessException();
    }

    private ValueTask<WorkspaceDescriptor> Authorize(ViewerContext viewer, bool write, CancellationToken ct) =>
        identity.ExecuteAsync(tx =>
        {
            RequireUser(tx, viewer.UserId);
            if (tx.FindMember(viewer.WorkspaceId, viewer.UserId) is not { RemovedAt: null } member ||
                write && (member.Role != WorkspaceRole.Owner || viewer.Role != WorkspaceRole.Owner))
                throw new UnauthorizedAccessException();
            return tx.FindWorkspace(viewer.WorkspaceId) ?? throw new UnauthorizedAccessException();
        }, ct);

    public async Task<IReadOnlyList<TeamSummaryDto>> ListMyTeamsAsync(ViewerContext viewer, CancellationToken ct = default)
    {
        var teams = await identity.ExecuteAsync(tx =>
        {
            RequireUser(tx, viewer.UserId);
            return (from m in tx.ListMemberships(viewer.UserId)
                    where m.RemovedAt is null
                    let team = tx.FindWorkspace(m.WorkspaceId)
                    where team is not null
                    orderby team.Name, team.WorkspaceId
                    select (Team: team, m.Role, Count: tx.ListMembers(m.WorkspaceId).Count(x => x.RemovedAt is null)))
                .ToArray();
        }, ct);
        return teams.Select(t => store.Summary(t.Team.WorkspaceId, t.Team.Name, t.Role, t.Count,
            viewer.WorkspaceId == t.Team.WorkspaceId)).ToArray();
    }

    public async Task<TeamSummaryDto> CreateTeamAsync(ViewerContext viewer, CreateTeamRequest request, CancellationToken ct = default)
    {
        var defaults = new UpdateTeamModelDefaultsRequest(Optional(request.DefaultProviderKey)?.ToLowerInvariant(),
            Optional(request.DefaultModelId));
        // IdentitySessionService verifies this trusted actor's user is active and creates the owner in the same unit.
        var created = await sessions.CreateWorkspaceAsync(new(PrincipalKind.System, viewer.UserId),
            Required(request.Name), "#6366f1", ct);
        if (!created.IsSuccess) throw new LiveCommandException("team_creation_failed");
        var team = created.Value;
        store.Save(team.WorkspaceId, new(new(), 0, []), defaults);
        return store.Summary(team.WorkspaceId, team.Name, WorkspaceRole.Owner, 1, false);
    }

    public async Task<TeamModelCatalogSnapshot> GetTeamCatalogAsync(ViewerContext viewer, CancellationToken ct = default)
    {
        var team = await Authorize(viewer, false, ct);
        return Catalog(team, store.Read(team.WorkspaceId));
    }

    public async Task<bool> DiscoverModelsAsync(ViewerContext viewer, bool force, CancellationToken ct = default)
    {
        var codex = discovery is null ? Task.FromResult(false) :
            DiscoverModelsAsync(viewer, force, TeamSubscriptionKind.CodexCli,
                (ws, acc, token) => acc is null ? discovery.DiscoverAsync(ws, token) : discovery.DiscoverAsync(ws, acc, token), ct);
        var openCode = openCodeDiscovery is null ? Task.FromResult(false) :
            DiscoverModelsAsync(viewer, force, TeamSubscriptionKind.OpenCodeCli,
                (ws, acc, token) => acc is null ? openCodeDiscovery.DiscoverAsync(ws, token) : openCodeDiscovery.DiscoverAsync(ws, acc, token), ct);
        var results = await Task.WhenAll(codex, openCode);
        return results.Any(result => result);
    }

    private async Task<bool> DiscoverModelsAsync(ViewerContext viewer, bool force, TeamSubscriptionKind kind,
        Func<WorkspaceId, string?, CancellationToken, Task<IReadOnlyList<string>>> discover, CancellationToken ct)
    {
        var team = viewer.WorkspaceId;
        await Authorize(viewer, false, ct);
        var gate = _discoveryGates.GetOrAdd((team, kind), _ => new(1));
        bool first = await gate.WaitAsync(0, ct);
        if (!first) await gate.WaitAsync(ct);
        try
        {
            if ((!force || !first) && store.DiscoveryFresh(team, kind)) return true;
            var before = store.Read(team);
            var accounts = before.Providers.Where(p => p.UsesWorkspaceDiscovery(kind)).ToArray();
            if (accounts.Length == 0) return false;
            var discovered = new List<string>();
            foreach (var account in accounts)
            {
                try
                {
                    var found = await discover(team, account.AccountId, ct);
                    if (found.Count > 0)
                    {
                        discovered.AddRange(found);
                        break;
                    }
                }
                catch (InvalidOperationException) { }
            }
            var ids = discovered.Where(id => !string.IsNullOrWhiteSpace(id) && id.Length <= 256 &&
                !id.Any(char.IsControl) && (kind != TeamSubscriptionKind.OpenCodeCli || IsOpenCodeModel(id))).Distinct(StringComparer.Ordinal).ToArray();
            if (ids.Length == 0) return false;
            await Authorize(viewer, false, ct);
            var saved = await WithTeamAsync(team, current => Task.FromResult(
                current.Providers.Where(p => p.UsesWorkspaceDiscovery(kind)).Select(p => (p.Id, p.Revision))
                    .SequenceEqual(before.Providers.Where(p => p.UsesWorkspaceDiscovery(kind)).Select(p => (p.Id, p.Revision))) &&
                store.SaveDiscovery(team, current, ids, kind)), ct);
            if (saved && invalidateTeam is not null) await invalidateTeam(team);
            return saved;
        }
        finally { gate.Release(); }
    }

    private TeamModelCatalogSnapshot Catalog(WorkspaceDescriptor team, Snapshot snapshot)
    {
        var d = snapshot.Defaults;
        var preferred = snapshot.Providers.FirstOrDefault(p => p.Enabled && p.Key == d.DefaultProviderKey);
        var effective = preferred is null ? d.DefaultModelId : ResolveModel(preferred, d.DefaultModelId);
        var subscriptions = snapshot.Providers.Select(p => new TeamSubscriptionSummaryDto(
            p.Id, team.WorkspaceId, p.Key, p.Type, p.Name, p.Kind, p.Url, ResolveModel(p, p.DefaultModel),
            p.VaultId is not null, p.Hint, p.Enabled,
            p.AllModels.Select(id => new TeamModelOptionDto(p.Key, id,
                ModelDisplayName(id), p.Enabled && !p.Hidden.Contains(id, StringComparer.Ordinal),
                p.Enabled && d.DefaultProviderKey == p.Key && effective == id,
                audioSupport?.Invoke(team.WorkspaceId, p.Key, id) ?? KnownAudio(id),
                p.Enabled && d.DefaultCodingModelId == id, p.Enabled && d.DefaultCompactionModelId == id,
                p.Hidden.Contains(id, StringComparer.Ordinal))).ToArray(),
            p.Revision, p.Created, p.Updated, p.AccountId, p.Priority, p.Weight)).ToArray();
        return new(team.WorkspaceId, team.Name, d.DefaultProviderKey, effective, d.DefaultCodingModelId,
            d.DefaultCompactionModelId, subscriptions, subscriptions.SelectMany(p => p.Models).Where(m => m.Enabled).ToArray(),
            snapshot.Revision, snapshot.Strategy);
    }

    private static string? ResolveModel(Subscription subscription, string? model)
    {
        if (model != "auto" || subscription.Kind is not (TeamSubscriptionKind.CodexCli or
                TeamSubscriptionKind.ClaudeCodeCli or TeamSubscriptionKind.AntigravityCli))
            return model;

        return subscription.AvailableModels.FirstOrDefault(id => id != "auto")
            ?? model;
    }

    private static string ModelDisplayName(string id) => id switch
    {
        "auto" => "Automatic",
        "haiku" => "Claude Haiku",
        "sonnet" => "Claude Sonnet",
        "opus" => "Claude Opus",
        "gpt-6-luna" => "GPT-6 Luna",
        "gpt-5.4-mini" => "GPT-5.4 Mini",
        "gpt-5.3-codex-spark" => "GPT-5.3 Codex Spark",
        _ => id
    };

    private static readonly string[] AudioPrefixes =
    [
        "gemini-2.5-", "gemini-3", "gpt-4o-audio", "gpt-4o-mini-audio", "gpt-4o-realtime",
        "gpt-4o-mini-realtime", "gpt-realtime", "gpt-audio"
    ];

    private static bool KnownAudio(string id)
    {
        var model = id[(id.LastIndexOf('/') + 1)..];
        return AudioPrefixes.Any(prefix => model.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsOpenCodeModel(string id)
    {
        var slash = id.IndexOf('/');
        return slash > 0 && slash < id.Length - 1 && id.Length <= 200 && id[0] != '-' &&
            id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' or ':' or '/' or '[' or ']' or '@');
    }

    private static string? Optional(string? value) => string.IsNullOrWhiteSpace(value) ? null : Required(value);
    private static string Required(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= 512 && !value.Any(char.IsControl)
            ? value.Trim() : throw new LiveCommandException("invalid_team_setting");

    private static Subscription Prepare(Snapshot snapshot, UpsertTeamSubscriptionRequest request, string? id, DateTimeOffset now)
    {
        var old = id is null ? null : snapshot.Providers.SingleOrDefault(p => p.Id == id)
            ?? throw new LiveCommandException("subscription_not_found", 404);
        var key = Required(request.ProviderKey).ToLowerInvariant();
        if (key.Length > 100 || !char.IsAsciiLetterOrDigit(key[0]) ||
            key.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or '.')))
            throw new LiveCommandException("invalid_provider_key");
        if (snapshot.Providers.Any(p => p.Id != id && p.Key == key))
            throw new LiveCommandException("duplicate_provider_key", 409);
        var kind = request.Kind;
        var providerType = Required(request.ProviderType).ToLowerInvariant();
        var type = kind switch
        {
            TeamSubscriptionKind.CodexCli => "codex-cli",
            TeamSubscriptionKind.ClaudeCodeCli => "claude-code",
            TeamSubscriptionKind.AntigravityCli => "antigravity-acp",
            TeamSubscriptionKind.OpenCodeCli => "opencode-cli",
            TeamSubscriptionKind.OpenAiCompatibleEndpoint => providerType == "openai-responses" ? "openai-responses" : "openai-chat",
            TeamSubscriptionKind.ApiKey => providerType switch
            {
                "openai" => "openai-responses",
                "gemini" or "google" => "google-genai",
                "openai-chat" or "openai-responses" or "anthropic" or "google-genai" or "mistral" or "xai" => providerType,
                _ => throw new LiveCommandException("invalid_provider_type")
            },
            _ => throw new LiveCommandException("invalid_subscription_kind")
        };
        var url = Optional(request.ApiBaseUrl);
        if (url is not null && (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("https" or "http") || uri.UserInfo != "" || uri.Query != "" || uri.Fragment != ""))
            throw new LiveCommandException("invalid_provider_url");
        if (kind == TeamSubscriptionKind.OpenAiCompatibleEndpoint && url is null)
            throw new LiveCommandException("provider_url_required");

        var secret = request.SecretCredential;
        if (kind is (TeamSubscriptionKind.AntigravityCli or TeamSubscriptionKind.OpenCodeCli) && (url is not null || !string.IsNullOrWhiteSpace(secret)))
            throw new LiveCommandException("invalid_provider_credential");
        if (!string.IsNullOrWhiteSpace(secret))
        {
            if (secret.Contains("${", StringComparison.Ordinal) || secret.Any(char.IsControl))
                throw new LiveCommandException("invalid_provider_credential");
        }
        else if (old?.VaultId is not null && (type != old.Type || kind != old.Kind || url != old.Url))
            throw new LiveCommandException("new_credential_required");
        else if (old?.VaultId is null && request.Enabled && kind == TeamSubscriptionKind.ApiKey)
            throw new LiveCommandException("provider_credential_required");

        var model = Optional(request.DefaultModelId);
        var models = request.EnabledModelIds?.Select(Required).Distinct(StringComparer.Ordinal).ToArray()
            ?? old?.Models ?? (model is null ? [] : [model]);
        if (kind == TeamSubscriptionKind.OpenCodeCli &&
            (models.Any(id => !IsOpenCodeModel(id)) || model is not null && !IsOpenCodeModel(model)))
            throw new LiveCommandException("invalid_opencode_model");
        if (model is null && old?.DefaultModel is { } previous && models.Contains(previous)) model = previous;
        if (model is not null && !models.Contains(model)) throw new LiveCommandException("default_model_not_enabled");
        var name = Required(request.DisplayName);
        var accountId = Optional(request.AccountId) ?? old?.AccountId;
        if (accountId is not null)
        {
            if (accountId.Length > 64 || !char.IsAsciiLetterOrDigit(accountId[0]) ||
                accountId.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_')))
                throw new LiveCommandException("invalid_account_id");
            if (snapshot.Providers.Any(p => p.Id != id && p.Kind == kind &&
                string.Equals(p.AccountId, accountId, StringComparison.OrdinalIgnoreCase)))
                throw new LiveCommandException("duplicate_account_id", 409);
        }
        var priority = Math.Clamp(request.Priority, -100, 1000);
        var weight = Math.Clamp(request.Weight <= 0 ? 1 : request.Weight, 1, 100);
        if (!string.IsNullOrWhiteSpace(secret) && models.Concat([request.ProviderKey, request.ProviderType, name, url ?? ""])
            .Any(field => field.Contains(secret.Trim(), StringComparison.Ordinal)))
            throw new LiveCommandException("credential_in_metadata");
        return new(id ?? Guid.NewGuid().ToString("N"), key, type, name, kind, url, model ?? models.FirstOrDefault(),
            models, request.Enabled, old?.VaultId, old?.Hint, (old?.Revision ?? 0) + 1, old?.Created ?? now, now,
            accountId, priority, weight)
        {
            // A new account starts with what is already hidden for its provider. Naming a default shows that model.
            Hidden = (old?.Hidden ?? snapshot.Providers.FirstOrDefault(p => Pool(p) == AccountPoolKey.From(kind, type, url))?.Hidden ?? [])
                .Where(id => id != (model ?? models.FirstOrDefault())).ToArray()
        };
    }

    private static AccountPoolKey Pool(Subscription p) => AccountPoolKey.From(p.Kind, p.Type, p.Url);

    // Serialize vault access with metadata changes. Release before invalidating since pool startup resolves providers.
    private async Task<T> WithTeamAsync<T>(WorkspaceId team, Func<Snapshot, Task<T>> action, CancellationToken ct)
    {
        var gate = _gates.GetOrAdd(team, _ => new(1));
        await gate.WaitAsync(ct);
        try { return await action(store.Read(team)); }
        finally { gate.Release(); }
    }

    public async Task<TeamSubscriptionSummaryDto> UpsertSubscriptionAsync(ViewerContext viewer,
        UpsertTeamSubscriptionRequest request, string? subscriptionId = null, CancellationToken ct = default)
    {
        var team = viewer.WorkspaceId;
        var workspace = await Authorize(viewer, true, ct);
        bool changed = false;
        try
        {
            var (snapshot, id) = await WithTeamAsync(team, async current =>
            {
                var row = Prepare(current, request, subscriptionId, store.Now);
                if (!string.IsNullOrWhiteSpace(request.SecretCredential))
                {
                    if (vault is null) throw VaultFailure();
                    var bytes = Encoding.UTF8.GetBytes(request.SecretCredential.Trim());
                    try
                    {
                        var saved = await vault.WriteAsync(SystemActor, SecretScope.Provider, Scope(team), Name(row.Id), bytes, ct);
                        if (!saved.IsSuccess) throw VaultFailure();
                        changed = true;
                        if (!Matches(saved.Value, team, row.Id)) throw VaultFailure();
                        row = row with { VaultId = saved.Value.SecretId.Value, Hint = "configured" };
                    }
                    finally { CryptographicOperations.ZeroMemory(bytes); }
                }
                var defaults = Reconcile(current, row.Id, row);
                if (request.UseAsFirstDefault && subscriptionId is null && row.Enabled && row.DefaultModel is not null &&
                    defaults.DefaultProviderKey is null && defaults.DefaultModelId is null && !current.Providers.Any(p => p.Enabled))
                    defaults = defaults with { DefaultProviderKey = row.Key, DefaultModelId = row.DefaultModel };
                var result = store.Save(team, current, defaults, [row]);
                changed = true;
                return (result, row.Id);
            }, ct);
            return Catalog(workspace, snapshot).Subscriptions.Single(p => p.SubscriptionId == id);
        }
        finally
        {
            if (changed && invalidateTeam is not null) await invalidateTeam(team);
        }
    }

    private static UpdateTeamModelDefaultsRequest Reconcile(Snapshot current, string id, Subscription? replacement)
    {
        var d = current.Defaults;
        if (current.Providers.SingleOrDefault(p => p.Id == id) is not { } old) return d;
        var enabled = current.Providers.Where(p => p.Id != id && p.Enabled).ToList();
        if (replacement is { Enabled: true }) enabled.Add(replacement);
        string? Keep(string? model) => model is not null && old.AvailableModels.Contains(model) &&
            !enabled.Any(p => p.AvailableModels.Contains(model)) ? null : model;
        if (old.Key == d.DefaultProviderKey)
        {
            var pool = Pool(old);
            var selected = enabled.SingleOrDefault(p => p.Key == old.Key)
                ?? enabled.FirstOrDefault(p => Pool(p) == pool &&
                    (d.DefaultModelId is null || p.AvailableModels.Contains(d.DefaultModelId)))
                ?? enabled.FirstOrDefault(p => Pool(p) == pool);
            d = d with { DefaultProviderKey = selected?.Key,
                DefaultModelId = selected is not null && selected.AvailableModels.Contains(d.DefaultModelId)
                    ? d.DefaultModelId : selected?.DefaultModel };
        }
        return d with { DefaultCodingModelId = Keep(d.DefaultCodingModelId), DefaultCompactionModelId = Keep(d.DefaultCompactionModelId) };
    }

    public async Task<TeamModelCatalogSnapshot> SetModelsHiddenAsync(ViewerContext viewer, string subscriptionId,
        SetModelsHiddenRequest request, CancellationToken ct = default)
    {
        var team = viewer.WorkspaceId;
        var workspace = await Authorize(viewer, true, ct);
        var ids = (request.ModelIds ?? []).Select(Required).ToHashSet(StringComparer.Ordinal);
        var updated = await WithTeamAsync(team, current =>
        {
            var chosen = current.Providers.SingleOrDefault(p => p.Id == subscriptionId)
                ?? throw new LiveCommandException("subscription_not_found", 404);
            if (!ids.IsSubsetOf(chosen.AllModels)) throw new LiveCommandException("model_not_found", 404);

            var rows = new List<Subscription>();
            var next = current;
            foreach (var p in current.Providers.Where(p => Pool(p) == Pool(chosen)))
            {
                var row = p with
                {
                    Hidden = (request.Hidden ? p.Hidden.Union(ids, StringComparer.Ordinal) : p.Hidden.Except(ids, StringComparer.Ordinal)).ToArray(),
                    Revision = p.Revision + 1, Updated = store.Now
                };
                if (request.Hidden && p.AvailableModels.Length > 0 && row.AvailableModels.Length == 0)
                    throw new LiveCommandException("last_visible_model", 409);
                if (row.DefaultModel is { } model && !row.AvailableModels.Contains(model))
                    row = row with { DefaultModel = row.AvailableModels.FirstOrDefault() };
                rows.Add(row);
                next = next with
                {
                    Defaults = Reconcile(next, row.Id, row),
                    Providers = next.Providers.Select(x => x.Id == row.Id ? row : x).ToList()
                };
            }
            return Task.FromResult(store.Save(team, current, next.Defaults, rows));
        }, ct);
        if (invalidateTeam is not null) await invalidateTeam(team);
        return Catalog(workspace, updated);
    }

    public async Task<bool> DeleteSubscriptionAsync(ViewerContext viewer, string subscriptionId, CancellationToken ct = default)
    {
        var team = viewer.WorkspaceId;
        await Authorize(viewer, true, ct);
        bool deleted = false;
        Subscription? removed = null;
        try
        {
            return await WithTeamAsync(team, async current =>
            {
                if (current.Providers.SingleOrDefault(p => p.Id == subscriptionId) is not { } row) return false;
                store.Save(team, current, Reconcile(current, row.Id, null), delete: row.Id);
                deleted = true;
                removed = row;
                // IVaultService has no deletion method. The production implementation also supports revocation.
                if (row.VaultId is { } secret && vault is VaultService concrete)
                {
                    var result = await concrete.DeleteAsync(SystemActor, SecretScope.Provider, Scope(team),
                        new(secret), CancellationToken.None);
                    if (!result.IsSuccess) throw VaultFailure();
                }
                return true;
            }, ct);
        }
        finally
        {
            if (deleted && invalidateTeam is not null) await invalidateTeam(team);
            if (removed is { AccountId: { Length: > 0 } accId } &&
                removed.Kind is TeamSubscriptionKind.CodexCli or TeamSubscriptionKind.ClaudeCodeCli or
                    TeamSubscriptionKind.AntigravityCli or TeamSubscriptionKind.OpenCodeCli)
            {
                try { deleteCliHome?.Invoke(team, removed.Kind, accId); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException) { }
            }
        }
    }

    public async Task<TeamModelCatalogSnapshot> UpdateModelDefaultsAsync(ViewerContext viewer,
        UpdateTeamModelDefaultsRequest request, CancellationToken ct = default)
    {
        var team = viewer.WorkspaceId;
        var workspace = await Authorize(viewer, true, ct);
        var updated = await WithTeamAsync(team, current =>
        {
            var enabled = current.Providers.Where(p => p.Enabled).ToArray();
            var provider = Optional(request.DefaultProviderKey)?.ToLowerInvariant();
            var model = Optional(request.DefaultModelId);
            var coding = Optional(request.DefaultCodingModelId);
            var compaction = Optional(request.DefaultCompactionModelId);
            if (provider is null && model is not null) provider = enabled.FirstOrDefault(p => p.AvailableModels.Contains(model))?.Key;
            var selected = enabled.SingleOrDefault(p => p.Key == provider);
            if (provider is not null && selected is null || model is not null && selected?.AvailableModels.Contains(model) != true ||
                coding is not null && !enabled.Any(p => p.AvailableModels.Contains(coding)) ||
                compaction is not null && !enabled.Any(p => p.AvailableModels.Contains(compaction)))
                throw new LiveCommandException("default_model_not_enabled");
            var strategy = request.LoadBalanceStrategy ?? current.Strategy;
            return Task.FromResult(store.Save(team, current, new(provider, model ?? selected?.DefaultModel, coding, compaction, strategy)));
        }, ct);
        if (invalidateTeam is not null) await invalidateTeam(team);
        return Catalog(workspace, updated);
    }

    private static bool Matches(SecretMetadata metadata, WorkspaceId team, string id) =>
        metadata.Scope == SecretScope.Provider && metadata.ScopeId == Scope(team) && metadata.Name == Name(id);

    public Task<IReadOnlyList<ResolvedTeamProviderConfig>> ResolveTeamProvidersAsync(WorkspaceId teamId, CancellationToken ct = default) =>
        WithTeamAsync<IReadOnlyList<ResolvedTeamProviderConfig>>(teamId, async current =>
        {
            var result = new List<ResolvedTeamProviderConfig>();
            // The contract carries provider defaults. Put the team's preferred provider first for runtime selection.
            var d = current.Defaults;
            var strategy = current.Strategy;
            foreach (var row in current.Providers.Where(p => p.Enabled)
                .OrderByDescending(p => p.Key == d.DefaultProviderKey)
                .ThenBy(p => p.Priority)
                .ThenBy(p => p.Key, StringComparer.Ordinal))
            {
                string? secret = null;
                if (row.VaultId is { } vaultId)
                {
                    if (vault is null) throw VaultFailure();
                    var read = await vault.ReadAsync(SystemActor, SecretScope.Provider, Scope(teamId), new(vaultId),
                        bytes => secret = Encoding.UTF8.GetString(bytes), ct);
                    if (!read.IsSuccess || !Matches(read.Value, teamId, row.Id) || read.Value.SecretId.Value != vaultId ||
                        string.IsNullOrWhiteSpace(secret)) throw VaultFailure();
                }
                var model = row.Key == d.DefaultProviderKey && row.AvailableModels.Contains(d.DefaultModelId)
                    ? d.DefaultModelId : row.DefaultModel;
                result.Add(new(row.Id, teamId, row.Key, row.Type, row.Kind, secret, row.Url, ResolveModel(row, model),
                    row.AvailableModels, row.AccountId, row.Priority, row.Weight, strategy, row.Name));
            }
            return result;
        }, ct);
}
