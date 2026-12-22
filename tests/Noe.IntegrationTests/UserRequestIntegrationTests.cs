using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Web.Blazor.State;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>A bot asks the user for a decision or a secret in its chat, and goes on when it has the answer.</summary>
public abstract class UserRequestScenario(ITestOutputHelper output) : ShellScenario(output)
{
    /// <summary>The card that shows in a chat that was open all the time.</summary>
    protected async Task<NeedsYouSummary> CardAsync(NoeAppState chat)
    {
        NeedsYouSummary? request = null;
        await WaitAsync(() => (request = chat.Stream.SingleOrDefault(e => e.Kind == NoeStreamEntryKind.NeedsYou)?.NeedsYou) is not null, "the question in the open chat");
        Log($"card: {request!.Title} [{string.Join(" | ", request.Options ?? [])}] {request.SecretName}");
        return request;
    }

    protected async Task WithChatAsync(CreatedProjectHandle thread, Func<NoeAppState, Task> scenario)
    {
        await using var chat = Host.CreateAppState(out var scope);
        await using (scope)
        {
            await chat.EnsureInitializedAsync();
            Assert.True(await chat.FocusProjectAsync(thread.Slug));
            await scenario(chat);
        }
    }
}

public sealed class UserQuestionTests(ITestOutputHelper output) : UserRequestScenario(output)
{
    [LiveDualModelFact]
    public Task TheAnswerStartsTheNextTurn() => RunAsync(() => WithChatAsync(Project, async chat =>
    {
        await SendAsync(Project, "I want a new logo color, and only I can decide it. Ask me with the operation user.ask. Offer exactly these options: Crimson, Teal. " +
            "When you have my answer, reply with only: chosen=<the color>, turn=<planning or build, as your instructions say for that turn>", mode: "plan");
        await ReplyAsync(Project);
        var request = await CardAsync(chat);
        Assert.Equal(["Crimson", "Teal"], request.Options);
        Assert.Equal(1, chat.NeedsYouCount);

        Assert.True(await chat.AnswerNeedsYouAsync(request.RequestId, "Teal"));
        string reply = await ReplyAsync(Project, replies: 2);
        Assert.Contains("chosen=Teal", reply, StringComparison.OrdinalIgnoreCase);
        // The question came from a planning turn, so the answer starts one too.
        Assert.Contains("turn=planning", reply, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(chat.Stream, e => e.Kind == NoeStreamEntryKind.NeedsYou);
        Assert.Contains(chat.Stream, e => e.AuthorRole == "user" && e.ContentMarkdown?.EndsWith("Teal", StringComparison.Ordinal) == true);
        Assert.False(await chat.AnswerNeedsYouAsync(request.RequestId, "Crimson"), "A question can be answered once.");
    }));
}

public sealed class UserSecretTests(ITestOutputHelper output) : UserRequestScenario(output)
{
    [LiveDualModelFact]
    public Task ACommandUsesTheSecretAndNobodySeesIt() => RunAsync(() => WithChatAsync(Project, async chat =>
    {
        string secret = "hush-" + Guid.NewGuid().ToString("N"), script = TempFile("deploy.sh");
        await File.WriteAllTextAsync(script, "printf %s \"$DEPLOY_CODE\" | sha256sum\necho \"code: $DEPLOY_CODE\"\n");
        await SendAsync(Project, "You need the secret DEPLOY_CODE from me. Request it with the operation user.secret. When it is saved, run exactly this command with run_command and with DEPLOY_CODE in its secrets: " +
            $"bash {script}\nThen repeat both lines of its output exactly.", luna: true);
        await ReplyAsync(Project);
        var request = await CardAsync(chat);
        Assert.Equal("DEPLOY_CODE", request.SecretName);

        Assert.True(await chat.SaveSecretAsync(request.RequestId, secret));
        string reply = await ReplyAsync(Project, replies: 2);
        Assert.Contains(Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(secret))), reply, StringComparison.Ordinal);
        Assert.Contains("[redacted]", reply, StringComparison.Ordinal);

        foreach (string file in Directory.EnumerateFiles(Host.DataDir, "*", SearchOption.AllDirectories).Where(f => !f.EndsWith(".lock", StringComparison.Ordinal)))
            Assert.False(await ContainsAsync(file, secret), $"The secret is in {file}.");
        // Its output is what the command printed. Nothing else on the server may have the value.
        foreach (string file in Directory.EnumerateFiles(TempFile("commands"), "*", SearchOption.AllDirectories).Where(f => Path.GetFileName(f) != "output.log"))
            Assert.False(await ContainsAsync(file, secret), $"The secret is in {file}.");

        // Another project does not get it.
        var other = await Host.CreateGitProjectAsync("Other", "other", new Dictionary<string, string> { ["README.md"] = "# Other\n" });
        var names = Host.Services.GetService(typeof(Noe.Web.Projections.Live.ProjectSecrets)) as Noe.Web.Projections.Live.ProjectSecrets;
        Assert.Equal(["DEPLOY_CODE"], (await names!.ListAsync(Project.ProjectId, default)).Select(s => s.Name));
        Assert.Empty(await names.ListAsync(other.ProjectId, default));
    }));

    private static async Task<bool> ContainsAsync(string file, string secret)
    {
        try
        {
            await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var copy = new MemoryStream();
            await stream.CopyToAsync(copy);
            return copy.GetBuffer().AsSpan(0, (int)copy.Length).IndexOf(Encoding.UTF8.GetBytes(secret)) >= 0;
        }
        catch (FileNotFoundException) { return false; }
    }
}
