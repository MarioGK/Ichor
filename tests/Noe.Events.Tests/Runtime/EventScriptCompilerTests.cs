using Noe.Events.Catalog;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

public sealed class EventScriptCompilerTests
{
    [Fact]
    public void DefaultPrFlow_RewritesOnlyTheFacadeImport_AndReadsMetaStatically()
    {
        var script = Kit.DefaultPrFlow;

        Assert.StartsWith("const { on, emit, bot, specialist, gates, merge } = __noe_facade__;", script.JavaScript, StringComparison.Ordinal);
        Assert.DoesNotContain("import ", script.JavaScript, StringComparison.Ordinal);
        Assert.DoesNotContain("export ", script.JavaScript, StringComparison.Ordinal);
        Assert.Equal(["on", "emit", "bot", "specialist", "gates", "merge"], script.Imports);
        Assert.Equal("default-pr-flow", script.Meta.Name);
        Assert.Equal(3, script.Meta.Version);
        Assert.Equal(8, script.Meta.Capabilities.Count);
        Assert.Contains("emit:custom.release.*", script.Meta.Capabilities);
        Assert.Equal(Hashing.Sha256Hex(DefaultHandlers.DefaultPrFlow), script.ScriptSha256);
        Assert.Equal(TypeCheckStatus.TranspiledNotTypeChecked, script.TypeCheck);
    }

    [Fact]
    public void TypeScriptSyntax_IsTranspiled_AndAliasesAreRewrittenAsDestructuring()
    {
        var script = EventScriptCompiler.Compile("""
import { on as register, bot } from "@noe/events";
interface Payload { prNumber: number }
export const meta = { name: "ts", version: 2, capabilities: ["bot.postSummary"] as string[] };
register("pr.created", async (ctx: { event: { payload: Payload } }): Promise<void> => {
  const n: number = ctx.event.payload.prNumber;
  await bot.postSummary({ text: `#${n}`, stepKey: "s" });
});
""");

        Assert.Contains("const { on: register, bot } = __noe_facade__;", script.JavaScript, StringComparison.Ordinal);
        Assert.DoesNotContain("interface", script.JavaScript, StringComparison.Ordinal);
        Assert.Equal(2, script.Meta.Version);
    }

    [Fact]
    public void MetaIsReadWithoutExecutingTheScript()
    {
        // Top-level code that would throw if executed: compile must not run it.
        var script = EventScriptCompiler.Compile(Kit.Script("throw new Error('executed');"));
        Assert.Equal("test-handler", script.Meta.Name);
    }

    [Theory]
    [InlineData("import fs from \"fs\";", "not allowed")]
    [InlineData("import { readFile } from \"node:fs\";", "not allowed")]
    [InlineData("import * as noe from \"@noe/events\";", "named specifiers")]
    [InlineData("import noe from \"@noe/events\";", "named specifiers")]
    [InlineData("export { on } from \"@noe/events\";", "export … from")]
    [InlineData("export * from \"@noe/events\";", "export * from")]
    [InlineData("const fs = require(\"fs\");", "require() is not allowed")]
    [InlineData("const m = import(\"fs\");", "dynamic import() is not allowed")]
    [InlineData("const u = import.meta.url;", "import.meta is not allowed")]
    [InlineData("const x = __noe_host__;", "reserved")]
    [InlineData("export default 1;", "export default")]
    public void DisallowedModuleSyntax_IsRejected(string line, string expected)
    {
        var ex = Assert.Throws<EventScriptCompileException>(() => EventScriptCompiler.Compile(Kit.Script(line)));
        Assert.Contains(expected, ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void UnknownFacadeExport_IsRejected_ButDeclaredTypesAreAllowed()
    {
        var ex = Assert.Throws<EventScriptCompileException>(() => EventScriptCompiler.Compile(
            "import { on, secrets } from \"@noe/events\";\nexport const meta = { name: \"x\", version: 1 };\non(\"a\", async () => {});"));
        Assert.Contains("no export 'secrets'", ex.Message, StringComparison.Ordinal);

        var script = EventScriptCompiler.Compile(
            "import { on, HandlerContext, type NoeEvent } from \"@noe/events\";\nexport const meta = { name: \"x\", version: 1 };\n"
            + "on(\"a\", async (ctx: HandlerContext<{ n: number }>) => { const e: NoeEvent = ctx.event; });");
        Assert.Equal(["on"], script.Imports);
    }

    [Fact]
    public void SecondImport_IsRejected()
    {
        var source = "import { emit } from \"@noe/events\";\n" + Kit.Script(string.Empty);
        var ex = Assert.Throws<EventScriptCompileException>(() => EventScriptCompiler.Compile(source));
        Assert.Contains("only one import", ex.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("import { on } from \"@noe/events\";\non(\"x\", () => {});", "must declare")]
    [InlineData("export const meta = { name: \"x\", version: 1, capabilities: [cap] };", "static literal")]
    [InlineData("export const meta = { name: \"x\", version: 1, ...more };", "static literal")]
    [InlineData("export const meta = { name: \"x\", version: 0 };", "positive integer")]
    [InlineData("export const meta = { version: 1 };", "meta.name")]
    [InlineData("export let meta = { name: \"x\", version: 1 };", "const")]
    [InlineData("export const meta = { name: \"x\", version: 1, capabilities: \"all\" };", "capabilities")]
    public void InvalidMeta_IsRejected(string source, string expected)
    {
        var ex = Assert.Throws<EventScriptCompileException>(() => EventScriptCompiler.Compile(source));
        Assert.Contains(expected, ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void SyntaxError_IsReported()
    {
        Assert.Throws<EventScriptCompileException>(() => EventScriptCompiler.Compile("export const meta = { name: \"x\", version: 1 };\non((("));
    }

    [Fact]
    public void FacadeExports_MatchCompilerAllowList()
    {
        foreach (var name in new[] { "on", "emit", "bot", "specialist", "subagent", "gates", "pow", "git", "github", "merge", "sandbox", "http", "events" })
        {
            Assert.Contains(name, NoeEventsFacade.Exports);
        }
    }
}
