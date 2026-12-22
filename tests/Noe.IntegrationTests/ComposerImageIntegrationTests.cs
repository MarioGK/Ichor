using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Data.Journals;
using Noe.Web.Blazor.State;

namespace Noe.IntegrationTests;

public sealed class ComposerImageIntegrationTests
{
    // Use a full 64x64 frame so providers can resize it without losing the colour.
    private static byte[] SolidGif(bool blue)
    {
        using var gif = new MemoryStream();
        gif.Write("GIF89a"u8);
        gif.Write([64, 0, 64, 0, 0x80, 0, 0]);
        gif.Write(blue ? new byte[] { 0, 0, 255 } : new byte[] { 255, 0, 0 });
        gif.Write([255, 255, 255, 0x2c, 0, 0, 0, 0, 64, 0, 64, 0, 0, 2]);
        for (int row = 0; row < 64; row++)
        {
            gif.WriteByte(48);
            // Four pairs of 3-bit LZW codes (clear, palette index zero) per three bytes.
            for (int group = 0; group < 16; group++) gif.Write([0x04, 0x41, 0x10]);
        }
        gif.Write([1, 5, 0, 0x3b]);
        return gif.ToArray();
    }

    private static async Task<NoeComposerAttachment> UploadAsync(RealNoeHostHarness host, CreatedProjectHandle project, byte[] bytes)
    {
        using var form = new MultipartFormDataContent();
        form.Add(new StringContent(project.BotThreadId.Value), "threadId");
        var file = new ByteArrayContent(bytes);
        file.Headers.ContentType = new("image/gif");
        form.Add(file, "file", "clipboard.gif");
        using var response = await host.Client.PostAsync("/api/uploads", form);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var receipt = json.RootElement;
        Assert.Equal(project.BotThreadId.Value, receipt.GetProperty("threadId").GetString());
        Assert.Equal(bytes.Length, receipt.GetProperty("size").GetInt32());
        Assert.Equal("image/gif", receipt.GetProperty("contentType").GetString());
        var store = host.Services.GetRequiredService<AttachmentCasStore>();
        await using var stored = await store.OpenReadAsync(receipt.GetProperty("sha256").GetString()!);
        using var copy = new MemoryStream();
        await stored.CopyToAsync(copy);
        Assert.Equal(bytes, copy.ToArray());
        return new("preview", receipt.GetProperty("name").GetString()!, "image", MediaType: "image/gif",
            SizeBytes: bytes.Length, UploadId: receipt.GetProperty("attachmentId").GetString());
    }

    [Fact]
    public async Task ImageOnlyDraft_RequiresReceiptFromSameThread()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync();
        var a = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "A" });
        var b = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "B" });
        var image = await UploadAsync(host, a, SolidGif(false));
        var draft = new { mode = "queue", text = "", attachments = new[] { new { attachmentId = image.UploadId, name = image.Name } } };
        using var rejected = await host.PostJsonRawAsync($"/cmd/threads/{b.BotThreadId.Value}/messages", draft);
        Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
        Assert.Contains("invalid_attachment", await rejected.Content.ReadAsStringAsync());
        using var accepted = await host.PostJsonRawAsync($"/cmd/threads/{a.BotThreadId.Value}/messages", draft);
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
    }

    [LiveDualModelFact]
    public async Task Composer_DeliversPixelsToClaudeAndCodex()
    {
        var haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        var luna = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();
        var a = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "A" });
        var b = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "B" });
        await host.PinProjectBotModelAsync(a.Slug, "claude", haiku, effort: "low");
        await host.PinProjectBotModelAsync(b.Slug, "codex", luna, effort: "low");
        await using var state = host.CreateAppState(out var scope);
        await using var lifetime = scope;
        await state.EnsureInitializedAsync();
        foreach (var (project, provider, model, color) in new[] { (a, "claude", haiku, "red"), (b, "codex", luna, "blue") })
        {
            Assert.True(await state.FocusProjectAsync(project.Slug));
            Assert.Equal(model, state.ActiveModel?.ModelId);
            var image = await UploadAsync(host, project, SolidGif(color == "blue"));
            var result = await state.SendMessageAsync("Reply with only the English name of the solid color of the attached image. Do not use tools.",
                [image], turn: new NoeTurnSelection(provider, model, "low", "build"));
            Assert.True(result.Accepted, result.Error);
            var page = await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
            Assert.Contains(color, page.Blocks.Last(block => block.AuthorRole == "assistant").ContentMarkdown, StringComparison.OrdinalIgnoreCase);
        }
    }
}
