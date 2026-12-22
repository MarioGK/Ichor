using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using SameSiteMode = Microsoft.AspNetCore.Http.SameSiteMode;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxClientCommandIdLength = 128;

    private delegate ValueTask<CommandReply> CommandHandler(CommandContext command);

    private sealed record CommandReply(
        int StatusCode,
        string? BodyJson = null,
        string? ThemeCookie = null)
    {
        public static CommandReply Accepted(string? bodyJson = null) => new(StatusCodes.Status202Accepted, bodyJson);

        public static CommandReply Error(int statusCode, string code) => new(statusCode, Json(w => w.WriteString("error", code)));

        public static CommandReply NotFound => Error(StatusCodes.Status404NotFound, "not_found");

        public static CommandReply Unavailable => Error(StatusCodes.Status503ServiceUnavailable, "unavailable");

        public bool IsSuccess => StatusCode is >= 200 and < 300;

        public NoeDemoState.CommandOutcome ToOutcome() => new(StatusCode, BodyJson) { ThemeCookie = ThemeCookie };

        public static CommandReply FromOutcome(NoeDemoState.CommandOutcome outcome) =>
            new(outcome.StatusCode, outcome.BodyJson, ThemeCookie: outcome.ThemeCookie);
    }

    private sealed class CommandContext(HttpContext http, ViewerContext viewer, RequestAccess access, CommandInput input, string? clientCommandId)
    {
        private Action<CommandReply>? _onCommit;

        /// <summary>The reply recorded by <see cref="Commit"/> once the command's state change was applied.</summary>
        public CommandReply? Committed { get; private set; }

        public HttpContext Http => http;
        public ViewerContext Viewer => viewer;
        public Principal Actor => access.Actor;
        public bool IsDemo => access.Demo;
        public CommandInput Input => input;
        public string? ClientCommandId => clientCommandId;
        public WorkspaceId WorkspaceId => viewer.WorkspaceId;
        public UserId UserId => viewer.UserId;
        public CancellationToken Ct => http.RequestAborted;
        public IServiceProvider Services => http.RequestServices;
        public INoeProjectionReader Reader => Services.GetRequiredService<INoeProjectionReader>();
        public LiveWorkspaceMutator? Live => IsDemo ? null : Services.GetService<LiveWorkspaceMutator>();
        public SqliteLiveWorkspaceStore Store => Services.GetRequiredService<SqliteLiveWorkspaceStore>();
        public ISeededDemoMutator? Mutator => Services.GetService<ISeededDemoMutator>();
        public NoeStreamPublisher Publisher => Services.GetRequiredService<NoeStreamPublisher>();
        public NoeDemoState Demo => Services.GetRequiredService<NoeDemoState>();

        public string? Route(string name) => http.Request.RouteValues[name] as string;

        public string? Query(string name)
        {
            string? value = http.Request.Query[name];
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }

        public ValueTask<long> PublishAsync(string kind, string json, ProjectId? projectId = null, ThreadId? threadId = null) =>
            Publisher.PublishJsonAsync(kind, json, WorkspaceId, projectId, threadId, ct: Ct);

        public void OnCommit(Action<CommandReply> callback) => _onCommit = callback;

        /// <summary>
        /// Records the reply of a state change that has been applied, before anything that may fail or be cancelled runs:
        /// from here on a retry with the same idempotency key replays this reply instead of applying the change again.
        /// </summary>
        public CommandReply Commit(CommandReply reply)
        {
            if (Committed is null)
            {
                Committed = reply;
                _onCommit?.Invoke(reply);
            }

            return Committed;
        }

        /// <summary>
        /// <see cref="Commit"/>s <paramref name="reply"/>, then publishes on the host's lifetime token (a disconnecting
        /// client cannot cancel it). A failed publication is logged; it never un-commits the applied change.
        /// </summary>
        public async ValueTask<CommandReply> PublishCommittedAsync(CommandReply reply, Func<CancellationToken, ValueTask> publish)
        {
            CommandReply committed = Commit(reply);
            try
            {
                await publish(Publisher.ShutdownToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!)
                    .LogWarning(ex, "A committed command's stream publication failed; viewers converge on their next re-render.");
            }

            return committed;
        }

        /// <summary>Publishes JSON on <paramref name="ct"/> (use inside <see cref="PublishCommittedAsync"/>).</summary>
        public ValueTask<long> PublishAsync(string kind, string json, CancellationToken ct, ProjectId? projectId = null, ThreadId? threadId = null) =>
            Publisher.PublishJsonAsync(kind, json, WorkspaceId, projectId, threadId, ct: ct);
    }

    // These commands already have UI controls, but no handler on this host.
    private static bool IsUnconfiguredCommand(string? path) =>
        (path ?? string.Empty).TrimEnd('/').ToLowerInvariant().Split('/') switch
        {
            ["workspace", "members", _, "role" or "remove"] or ["workspace", "invites", _, "revoke"]
                or ["workspace", "settings", "drive-approval"] or ["policy", "auto-merge", "toggle"]
                or ["share", _, "public-route"] or ["sandboxes", "create"] => true,
            ["mesh", "peers", "enroll"] or ["mesh", "peers", _, "revoke"] or ["mesh", "enroll" or "revoke"]
                or ["skills", "add" or "sync"] or ["skills", _, "approve" or "remove"]
                or ["mcp", "add" or "import"] or ["mcp", _, "auth" or "remove" or "sync"] => true,
            ["drive", _, "proposals", _, "approve" or "reject"] or ["library", _, _, "pin" or "share"]
                or ["threads", _, "swarm", "pause" or "cancel"] or ["sessions", _, "revoke"]
                or ["prs", _, "merge" or "update-branch" or "revert"] or ["events", "handlers", _, "approve" or "enable" or "disable"]
                or ["pty", "tickets" or "new" or "attach"] or ["push", "subscribe"] => true,
            _ => false,
        };

    // The demo acknowledges controls that exist in the UI (simulated); any other route is unknown, demo or not.
    private static ValueTask<CommandReply> FallbackAsync(CommandContext c) =>
        ValueTask.FromResult(!IsUnconfiguredCommand(c.Route("path")) ? CommandReply.NotFound
            : c.IsDemo ? CommandReply.Accepted(bodyJson: Json(static w => w.WriteString("status", "simulated")))
            : CommandReply.Unavailable);

    private static void Command(IEndpointRouteBuilder endpoints, string pattern, CommandHandler handler,
        WorkspaceRole minimum = WorkspaceRole.Owner, bool stepUp = false) =>
        endpoints.MapPost(pattern, context => RunCommandAsync(context, handler, minimum, stepUp))
            .WithDisplayName("Noe command " + pattern);

    private static async Task RunCommandAsync(HttpContext context, CommandHandler handler, WorkspaceRole minimum, bool stepUp)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access)
            return;

        ViewerContext viewer = access.Viewer;
        if (services.GetService<LiveWorkspaceMutator>() is not null && handler == SecretDeleteAsync)
            stepUp = true;
        if (handler == FallbackAsync && IsUnconfiguredCommand(request.RouteValues["path"] as string))
            minimum = WorkspaceRole.Owner;
        bool allowed = minimum switch
        {
            WorkspaceRole.Viewer => true,
            WorkspaceRole.Collaborator => viewer.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator,
            _ => viewer.Role == WorkspaceRole.Owner,
        };
        if (!allowed || (stepUp && !access.Demo && !viewer.StepUpActive))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden,
                Json(w => w.WriteString("error", allowed ? "step_up_required" : "forbidden"))).ConfigureAwait(false);
            return;
        }

        NoeWebStreamingOptions options = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value;
        (CommandInput? input, int failure) = await CommandInput.ReadAsync(request, options.MaxCommandBodyBytes, ct).ConfigureAwait(false);
        if (input is null)
        {
            string code = failure == StatusCodes.Status413PayloadTooLarge ? "too_large" : "bad_request";
            await WriteJsonAsync(context, failure, Json(w => w.WriteString("error", code))).ConfigureAwait(false);
            return;
        }

        using (input)
        {
            string? commandId = input.Get("clientCommandId");
            if (string.IsNullOrWhiteSpace(commandId))
                commandId = request.Headers["Idempotency-Key"].ToString();
            if (string.IsNullOrWhiteSpace(commandId))
                commandId = null;

            if (commandId is { Length: > MaxClientCommandIdLength })
            {
                await WriteJsonAsync(context, StatusCodes.Status400BadRequest, Json(static w => w.WriteString("error", "bad_command_id"))).ConfigureAwait(false);
                return;
            }

            var command = new CommandContext(context, viewer, access, input, commandId);
            if ((input.Get("workspaceId") is { } workspace && workspace != viewer.WorkspaceId.Value)
                || (command.Query("workspaceId") is { } target && target != viewer.WorkspaceId.Value)
                || (handler == ShareCreateAsync && IsPublicShare(command) && viewer.Role != WorkspaceRole.Owner))
            {
                await WriteJsonAsync(context, 403, Json(static w => w.WriteString("error", "forbidden"))).ConfigureAwait(false);
                return;
            }

            string? key = null;
            TaskCompletionSource<NoeDemoState.CommandOutcome>? entry = null;
            if (commandId is not null)
            {
                // Enqueue and send are distinct operations even when a client promotes using the original id.
                // Resource ids are case-sensitive, so the path keeps its casing.
                string path = request.Path.Value!.TrimEnd('/');
                if (handler == PostMessageAsync && IsQueued(input))
                    path += "/queue";
                if (handler == ShareCreateAsync && IsPublicShare(command))
                    path += "/public";
                if (access.Demo)
                    path = "/demo" + path;
                string tuple = string.Join('\n', viewer.WorkspaceId.Value, viewer.UserId.Value, request.Method, path, commandId);
                key = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(tuple)));
                switch (command.Demo.Reserve(key, RequestFingerprint(request, input), out entry))
                {
                    case NoeDemoState.ReserveStatus.Conflict:
                        await WriteJsonAsync(context, StatusCodes.Status409Conflict, Json(static w => w.WriteString("error", "idempotency_key_reused"))).ConfigureAwait(false);
                        return;
                    case NoeDemoState.ReserveStatus.Full:
                        await WriteJsonAsync(context, StatusCodes.Status503ServiceUnavailable, Json(static w => w.WriteString("error", "busy"))).ConfigureAwait(false);
                        return;
                    case NoeDemoState.ReserveStatus.Existing:
                        var prior = await entry!.Task.WaitAsync(ct).ConfigureAwait(false);
                        await WriteReplyAsync(command, CommandReply.FromOutcome(prior)).ConfigureAwait(false);
                        return;
                }

                string reserved = key;
                TaskCompletionSource<NoeDemoState.CommandOutcome> pending = entry!;
                command.OnCommit(committed => command.Demo.Complete(reserved, pending, committed.ToOutcome()));
            }

            CommandReply reply = CommandReply.Unavailable;
            try
            {
                reply = await handler(command).ConfigureAwait(false);
            }
            catch (LiveCommandException ex)
            {
                reply = command.Committed ?? CommandReply.Error(ex.Status, ex.Message);
            }
            catch (Microsoft.Data.Sqlite.SqliteException ex) when (ex.SqliteErrorCode is 5 or 6)
            {
                reply = command.Committed ?? CommandReply.Error(503, "busy");
            }
            catch (KeyNotFoundException)
            {
                reply = command.Committed ?? CommandReply.NotFound;
            }
            finally
            {
                // A committed change keeps its reservation whatever happened afterwards (publication failure or
                // cancellation); only a command that changed nothing releases the key for a retry.
                if (entry is not null)
                    command.Demo.Complete(key!, entry, (command.Committed ?? reply).ToOutcome());
            }

            await WriteReplyAsync(command, reply).ConfigureAwait(false);
        }
    }

    private static async Task WriteReplyAsync(CommandContext command, CommandReply reply)
    {
        HttpContext context = command.Http;
        if (reply.IsSuccess && reply.ThemeCookie is { } theme)
            context.Response.Cookies.Append(NoeCircuitContext.ThemeCookieName, theme, ThemeCookieOptions(context.Request));

        await WriteJsonAsync(context, reply.StatusCode, reply.BodyJson).ConfigureAwait(false);
    }

    /// <summary>
    /// What an idempotency key promises to repeat: method, exact path, canonical query and canonical body. Reusing a key
    /// for anything else is a conflict, never a replay of an unrelated outcome.
    /// </summary>
    private static string RequestFingerprint(HttpRequest request, CommandInput input)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Append(string value)
        {
            hash.AppendData(Encoding.UTF8.GetBytes(value));
            hash.AppendData("\n"u8);
        }

        Append(request.Method);
        Append(request.Path.Value ?? string.Empty);
        foreach (KeyValuePair<string, StringValues> pair in request.Query.OrderBy(static q => q.Key, StringComparer.Ordinal))
        {
            foreach (string? value in pair.Value)
                Append(Uri.EscapeDataString(pair.Key) + "=" + Uri.EscapeDataString(value ?? string.Empty));
        }

        Append("--");
        hash.AppendData(input.CanonicalBody());
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    // Older JSON clients can identify the project through the same-origin page they posted from.
    private sealed record CommandReferer(string? ProjectSlug, string Query)
    {
        public string? Get(string key) =>
            Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(Query).TryGetValue(key, out var value)
                ? value.FirstOrDefault() : null;
    }

    private static CommandReferer? RouteFromReferer(HttpRequest request)
    {
        if (!Uri.TryCreate(request.Headers.Referer.ToString(), UriKind.Absolute, out var uri)
            || !string.Equals(uri.Scheme, request.Scheme, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(uri.Authority, request.Host.Value, StringComparison.OrdinalIgnoreCase))
            return null;

        var parts = uri.AbsolutePath.Split('/');
        string? slug = parts is ["", "p", { Length: > 0 } project, ..] ? Uri.UnescapeDataString(project) : null;
        return new CommandReferer(slug, uri.Query);
    }

    private static CommandReply ServiceFailure(NoeError error) => error.Code switch
    {
        NoeErrorCode.NotFound => CommandReply.NotFound,
        NoeErrorCode.ValidationFailed => CommandReply.Error(400, "invalid_request"),
        NoeErrorCode.PolicyDenied => CommandReply.Error(403, "forbidden"),
        NoeErrorCode.Conflict or NoeErrorCode.IdempotencyConflict => CommandReply.Error(409, "conflict"),
        NoeErrorCode.RateLimited => CommandReply.Error(429, "rate_limited"),
        _ => CommandReply.Unavailable,
    };

    private static ValueTask<ProjectBotSummary?> FindThreadProjectAsync(CommandContext c, ThreadId thread) =>
        FindThreadProjectAsync(c.Services, c.Reader, c.WorkspaceId, thread, c.Ct);

    private static async ValueTask<ProjectBotSummary?> FindThreadProjectAsync(
        IServiceProvider services, INoeProjectionReader reader, WorkspaceId workspace, ThreadId thread, CancellationToken ct)
    {
        if (reader is SqliteNoeProjectionReader && services.GetService<SqliteLiveWorkspaceStore>() is { } store)
        {
            ct.ThrowIfCancellationRequested();
            return store.Read(db =>
            {
                if (db.Thread(thread.Value, workspace) is not { } current)
                    return null;
                return db.Query("""
                    SELECT p.project_id,p.slug,p.name,p.accent,b.thread_id,b.status,p.updated_at_ms
                    FROM app_projects p JOIN app_threads b
                      ON b.workspace_id=p.workspace_id AND b.project_id=p.project_id AND b.kind='Bot'
                    WHERE p.workspace_id=$0 AND p.project_id=$1
                    """,
                    r => new ProjectBotSummary(new(r.GetString(0)), r.GetString(1), r.GetString(2), r.GetString(3),
                        new(r.GetString(4)), Enum.Parse<ThreadStatus>(r.GetString(5)), 0, 0, 0, false, 0, r.Date(6)),
                    workspace.Value, current.Project.Value).SingleOrDefault();
            });
        }

        SidebarProjection sidebar = await reader.GetSidebarAsync(workspace, ct).ConfigureAwait(false);
        foreach (var project in sidebar.Projects.OrderByDescending(p => p.BotThreadId == thread))
        {
            if (await reader.GetChatPageAsync(project.ProjectId, thread, null, 1, ct).ConfigureAwait(false) is { } chat
                && chat.ProjectId == project.ProjectId && chat.ThreadId == thread)
                return project;
        }
        return null;
    }

    private static async ValueTask<ProjectBotSummary?> LiveProjectAsync(CommandContext c, FindingId? finding = null)
    {
        var projects = (await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false)).Projects;
        string? slug = c.Route("slug") ?? c.Input.Get("projectSlug") ?? c.Input.Get("project") ?? c.Query("projectSlug") ?? c.Query("project");
        string? id = c.Input.Get("projectId") ?? c.Query("projectId");
        if (c.Input.Get("threadId") is { } tid)
        {
            using var db = c.Store.OpenRead();
            var t = db.Thread(tid, c.WorkspaceId);
            if (t is null || id is not null && t.Project.Value != id) return null;
            id = t.Project.Value;
        }
        if (finding is not null)
        {
            using var db = c.Store.OpenRead();
            if (db.Has("review_findings") && db.Has("verification_rounds") &&
                db.Text("""
                    SELECT v.project_id FROM review_findings f JOIN verification_rounds v USING(round_key)
                    WHERE f.finding_id=$0
                    """, finding.Value.Value) is { } project)
            {
                if (id is not null && id != project) return null;
                id = project;
            }
        }
        if (id is null && slug is null)
        {
            var route = RouteFromReferer(c.Http.Request);
            slug = route?.ProjectSlug ?? route?.Get("project");
        }
        return id is null && slug is null ? projects.Count == 1 ? projects[0] : null
            : projects.FirstOrDefault(p => (id is null || p.ProjectId.Value == id) && (slug is null || slug == p.Slug));
    }

    /// <summary>Not HttpOnly: the client theme toggle may rewrite it.</summary>
    private static CookieOptions ThemeCookieOptions(HttpRequest request) => new()
    {
        Path = "/",
        SameSite = SameSiteMode.Lax,
        Secure = request.IsHttps,
        IsEssential = true,
        MaxAge = TimeSpan.FromDays(365),
    };

    private static string? Truncate(string? value, int maxLength) =>
        value is null ? null : value.Length <= maxLength ? value : value[..maxLength];

    private static string Json(Action<Utf8JsonWriter> write)
    {
        var buffer = new ArrayBufferWriter<byte>(128);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            write(writer);
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static async Task WriteJsonAsync(HttpContext context, int statusCode, string? json)
    {
        HttpResponse response = context.Response;
        response.StatusCode = statusCode;
        response.Headers.CacheControl = "no-store";
        if (json is null || statusCode == StatusCodes.Status204NoContent)
            return;

        response.ContentType = "application/json; charset=utf-8";
        await response.WriteAsync(json, context.RequestAborted).ConfigureAwait(false);
    }

    internal static long LimitBody(HttpRequest request, long cap)
    {
        if (request.HttpContext.Features.Get<IHttpMaxRequestBodySizeFeature>() is { } feature)
        {
            if (feature.MaxRequestBodySize is { } existing && existing <= cap)
                return existing;
            if (!feature.IsReadOnly)
                feature.MaxRequestBodySize = cap;
        }
        return cap;
    }

    internal static BadHttpRequestException TooLarge() => new("Request body too large.", StatusCodes.Status413PayloadTooLarge);

    // Multipart section limits alone do not constrain the sum of fields or chunked transfers.
    internal sealed class LimitedBody(Stream inner, long cap) : Stream
    {
        private long _remaining = cap;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        private int Count(int read) => (_remaining -= read) < 0 ? throw TooLarge() : read;
    }

    private static async Task<IFormCollection> ReadFormBoundedAsync(HttpRequest request, long cap, CancellationToken ct)
    {
        cap = LimitBody(request, cap);
        if (request.ContentLength > cap)
            throw TooLarge();

        Stream original = request.Body;
        using var counted = new LimitedBody(original, cap);
        request.Body = counted;
        try
        {
            IFormCollection form = await request.ReadFormAsync(new FormOptions
            {
                ValueCountLimit = 64,
                KeyLengthLimit = 256,
                ValueLengthLimit = (int)Math.Min(cap, int.MaxValue),
                MultipartBodyLengthLimit = cap,
                MultipartHeadersLengthLimit = 16 * 1024,
                BufferBodyLengthLimit = cap,
            }, ct).ConfigureAwait(false);
            await counted.CopyToAsync(Stream.Null, ct).ConfigureAwait(false);
            return form;
        }
        finally
        {
            request.Body = original;
        }
    }

    /// <summary>Reads at most <paramref name="maxBytes"/>; <see langword="null"/> when the body is larger.</summary>
    private static async ValueTask<byte[]?> ReadBoundedAsync(HttpRequest request, int maxBytes, CancellationToken ct)
    {
        maxBytes = (int)LimitBody(request, maxBytes);
        if (request.ContentLength > maxBytes)
            return null;

        byte[] rented = ArrayPool<byte>.Shared.Rent(Math.Min(maxBytes, 16 * 1024));
        var buffer = new ArrayBufferWriter<byte>(rented.Length);
        try
        {
            int read;
            while ((read = await request.Body.ReadAsync(rented, ct).ConfigureAwait(false)) > 0)
            {
                if (buffer.WrittenCount + read > maxBytes)
                    return null;
                buffer.Write(rented.AsSpan(0, read));
            }

            return buffer.WrittenSpan.ToArray();
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == 413)
        {
            return null;
        }
        finally
        {
            buffer.Clear();
            ArrayPool<byte>.Shared.Return(rented, clearArray: true);
        }
    }

    /// <summary>A bounded JSON or form command body.</summary>
    private sealed class CommandInput : IDisposable
    {
        private readonly JsonDocument? _json;
        private readonly IFormCollection? _form;

        private CommandInput(JsonDocument? json, IFormCollection? form)
        {
            _json = json;
            _form = form;
        }

        public static async ValueTask<(CommandInput? Input, int FailureStatus)> ReadAsync(HttpRequest request, int maxBytes, CancellationToken ct)
        {
            if (request.ContentLength > maxBytes)
                return (null, StatusCodes.Status413PayloadTooLarge);

            if (request.HasFormContentType)
            {
                try
                {
                    IFormCollection form = await ReadFormBoundedAsync(request, maxBytes, ct).ConfigureAwait(false);
                    return (new CommandInput(null, form), 0);
                }
                catch (Exception ex) when (ex is InvalidDataException or BadHttpRequestException { StatusCode: 413 })
                {
                    return (null, StatusCodes.Status413PayloadTooLarge);
                }
            }

            byte[]? body = await ReadBoundedAsync(request, maxBytes, ct).ConfigureAwait(false);
            if (body is null)
                return (null, StatusCodes.Status413PayloadTooLarge);
            if (body.AsSpan().Trim(" \t\r\n"u8).IsEmpty)
                return (new CommandInput(null, null), 0);

            try
            {
                return (new CommandInput(JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 32 }), null), 0);
            }
            catch (JsonException)
            {
                return (null, StatusCodes.Status400BadRequest);
            }
        }

        public IFormFile? FileField(string name) => _form?.Files[name];

        public string? Get(string name)
        {
            if (_form is not null && _form.TryGetValue(name, out StringValues values) && !StringValues.IsNullOrEmpty(values))
                return values.ToString();

            if (TryGetProperty(name, out JsonElement value))
            {
                return value.ValueKind switch
                {
                    JsonValueKind.String => value.GetString(),
                    JsonValueKind.Number => value.GetRawText(),
                    JsonValueKind.True => "true",
                    JsonValueKind.False => "false",
                    _ => null,
                };
            }

            return null;
        }

        public bool? GetBool(string name) => Get(name)?.Trim().ToLowerInvariant() switch
        {
            "true" or "1" or "on" or "yes" => true,
            "false" or "0" or "off" or "no" => false,
            _ => null,
        };

        public void Dispose() => _json?.Dispose();

        /// <summary>
        /// The body in a stable form: form fields or top-level JSON properties sorted by name, with their raw values.
        /// Two requests that mean the same command produce the same bytes regardless of field order.
        /// </summary>
        public byte[] CanonicalBody()
        {
            var buffer = new ArrayBufferWriter<byte>();
            using (var writer = new Utf8JsonWriter(buffer))
            {
                writer.WriteStartArray();
                if (_form is not null)
                {
                    foreach (KeyValuePair<string, StringValues> field in _form.OrderBy(static f => f.Key, StringComparer.Ordinal))
                    {
                        writer.WriteStringValue(field.Key);
                        writer.WriteStartArray();
                        foreach (string? value in field.Value)
                            writer.WriteStringValue(value);
                        writer.WriteEndArray();
                    }

                    foreach (IFormFile file in _form.Files.OrderBy(static f => f.Name, StringComparer.Ordinal).ThenBy(static f => f.FileName, StringComparer.Ordinal))
                    {
                        writer.WriteStringValue("file:" + file.Name);
                        writer.WriteStringValue(file.FileName);
                        writer.WriteNumberValue(file.Length);
                    }
                }
                else if (_json?.RootElement is { } root)
                {
                    if (root.ValueKind == JsonValueKind.Object)
                    {
                        foreach (JsonProperty property in root.EnumerateObject().OrderBy(static p => p.Name, StringComparer.Ordinal))
                        {
                            writer.WriteStringValue(property.Name);
                            property.Value.WriteTo(writer);
                        }
                    }
                    else
                    {
                        root.WriteTo(writer);
                    }
                }

                writer.WriteEndArray();
            }

            return buffer.WrittenSpan.ToArray();
        }

        public bool TryGetProperty(string name, out JsonElement value)
        {
            if (_json?.RootElement is { ValueKind: JsonValueKind.Object } root)
            {
                foreach (JsonProperty property in root.EnumerateObject())
                {
                    if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
                    {
                        value = property.Value;
                        return true;
                    }
                }
            }

            value = default;
            return false;
        }
    }
}
