using System.Text;
using System.Text.Json;
using Noe.Agents.BuiltIn;
using Noe.Agents.Presets;

namespace Noe.UnitTests.Agents;

public sealed class PresetParserTests
{
    private static readonly string[] Profiles = ["flash-default", "flash-code", "frontier-plan", "frontier-review"];

    private static SpecialistPresetParser NewParser() => new(Profiles);

    private const string Custom = """
        ---
        displayName: Docs
        role: docs
        description: Updates documentation for the change.
        canEditRepo: false
        ports: [done, blocked]
        outputs: [pages]
        defaultModelProfile: flash-default
        ---
        Task: update the documentation pages the change affects.
        """;

    private static SpecialistPreset Builtin(string name) =>
        NewParser().LoadBuiltIns().Single(p => p.Name == name);

    // ---------- Built-in contracts ----------

    [Fact]
    public void BuiltIns_AllParseAndPassStartupValidation()
    {
        var presets = NewParser().LoadBuiltIns();

        Assert.Equal(["pm", "coding", "qa", "review"], presets.Select(p => p.Name));
        Assert.Empty(NewParser().ValidateStartup(presets));
        Assert.All(presets, p => Assert.Equal(PresetOrigin.BuiltIn, p.Origin));
    }

    [Theory]
    [InlineData("pm", "pm", false, "flash-default", true, false, PresetSourceMode.Full, "ready,needs_input,split")]
    [InlineData("coding", "coding", true, "flash-code", true, true, PresetSourceMode.Full, "pr_ready,rework_done,blocked")]
    [InlineData("qa", "qa", false, "flash-default", true, true, PresetSourceMode.Summary, "pass,fail,blocked")]
    [InlineData("review", "review", false, "flash-code", false, false, PresetSourceMode.Summary, "pass,rework")]
    public void BuiltIns_MatchThePlanTable(string name, string role, bool canEdit, string profile, bool subAgents, bool parallel,
        PresetSourceMode source, string ports)
    {
        var preset = Builtin(name);

        Assert.Equal(role, preset.Role);
        Assert.Equal(canEdit, preset.CanEditRepo);
        Assert.Equal(profile, preset.DefaultModelProfile);
        Assert.Equal(subAgents, preset.SubAgentsEnabled);
        Assert.Equal(parallel, preset.PreferParallelFlash);
        Assert.Equal(source, preset.Source);
        Assert.Equal(ports.Split(','), preset.Ports);
        Assert.False(string.IsNullOrWhiteSpace(preset.DisplayName));
        Assert.False(string.IsNullOrWhiteSpace(preset.Description));
    }

    [Theory]
    [InlineData("pm")]
    [InlineData("coding")]
    [InlineData("qa")]
    [InlineData("review")]
    public void BuiltIns_ArePersonaFreeAndStateRunsChecksAndJsonContract(string name)
    {
        var preset = Builtin(name);

        Assert.DoesNotContain("you are", preset.Prompt, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("act as", preset.Prompt, StringComparison.OrdinalIgnoreCase);
        Assert.StartsWith("Task:", preset.Prompt, StringComparison.Ordinal);
        Assert.Contains("runsChecks: true", preset.Prompt, StringComparison.Ordinal);
        Assert.Contains("exactly one fenced `json` block and nothing after it", preset.Prompt, StringComparison.Ordinal);
        foreach (var port in preset.Ports) Assert.Contains("`" + port + "`", preset.Prompt, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("pm")]
    [InlineData("coding")]
    [InlineData("qa")]
    [InlineData("review")]
    public void BuiltIns_OutputExampleSatisfiesTheirOwnPortContract(string name)
    {
        var preset = Builtin(name);

        var result = StructuredPortParser.Parse(preset.Prompt, preset.Ports, preset.Outputs);

        Assert.Equal(PortOutcome.Port, result.Outcome);
        Assert.Contains(result.Port, preset.Ports);
    }

    [Fact]
    public void BuiltIns_OnlyCodingCanEditTheRepository()
    {
        var editors = NewParser().LoadBuiltIns().Where(p => p.CanEditRepo).Select(p => p.Name);

        Assert.Equal(["coding"], editors);
    }

    [Fact]
    public void LoadBuiltIns_FailsFastWhenAProfileIsMissingFromTheAllowlist()
    {
        // Astra L06: an undefined profile reference fails at startup, not at first use.
        var parser = new SpecialistPresetParser(["flash-default", "standard"]);

        var ex = Assert.Throws<SpecialistPresetValidationException>(() => parser.LoadBuiltIns());

        Assert.Contains(ex.Errors, e => e.Code == PresetErrorCodes.UnknownModelProfile && e.Message.Contains("flash-code", StringComparison.Ordinal));
    }

    // ---------- Parsing ----------

    [Fact]
    public void Parse_ReadsCustomPresetWithDefaults()
    {
        var result = NewParser().Parse("docs", Custom, PresetOrigin.Project);

        Assert.True(result.IsSuccess, string.Join("; ", result.Errors));
        var preset = result.Value!;
        Assert.Equal("Docs", preset.DisplayName);
        Assert.Equal("docs", preset.Role);
        Assert.Equal(["done", "blocked"], preset.Ports);
        Assert.Equal(["pages"], preset.Outputs);
        Assert.False(preset.SubAgentsEnabled);
        Assert.False(preset.PreferParallelFlash);
        Assert.Equal(PresetSourceMode.Full, preset.Source);
        Assert.Equal(PresetOrigin.Project, preset.Origin);
        Assert.Equal("Task: update the documentation pages the change affects.", preset.Prompt);
    }

    [Fact]
    public void Parse_ContentDigestIsSha256OfTheDocument()
    {
        var preset = NewParser().Parse("docs", Custom).Value!;

        var expected = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(Custom)));
        Assert.Equal(expected, preset.ContentDigest);
        Assert.Equal(64, preset.ContentDigest.Length);
    }

    [Fact]
    public void Parse_DigestChangesWithAnyByte()
    {
        var a = NewParser().Parse("docs", Custom).Value!;
        var b = NewParser().Parse("docs", Custom + "\n").Value!;

        Assert.NotEqual(a.ContentDigest, b.ContentDigest);
    }

    [Fact]
    public void Parse_AcceptsBomCrlfBlockListsAndCommaLists()
    {
        var markdown = "\uFEFF---\r\ndisplayName: Docs\r\nrole: docs\r\ndescription: Docs.\r\ncanEditRepo: false\r\nports:\r\n  - done\r\n  - blocked\r\noutputs: pages, links\r\ndefaultModelProfile: flash-default\r\n# a comment\r\n---\r\nTask: write docs.\r\n";

        var result = NewParser().Parse("docs", markdown);

        Assert.True(result.IsSuccess, string.Join("; ", result.Errors));
        Assert.Equal(["done", "blocked"], result.Value!.Ports);
        Assert.Equal(["pages", "links"], result.Value.Outputs);
        Assert.Equal("Task: write docs.", result.Value.Prompt);
    }

    [Fact]
    public void Parse_RejectsMissingFrontMatter()
    {
        var result = NewParser().Parse("docs", "Task: no front matter.");

        Assert.False(result.IsSuccess);
        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.MissingFrontMatter);
    }

    [Fact]
    public void Parse_RejectsUnterminatedFrontMatter()
    {
        var result = NewParser().Parse("docs", "---\ndisplayName: Docs\nTask: x");

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.UnterminatedFrontMatter);
    }

    [Fact]
    public void Parse_RejectsInvalidYaml()
    {
        var result = NewParser().Parse("docs", "---\ndisplayName: [unclosed\n---\nTask: x");

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.InvalidYaml);
    }

    [Fact]
    public void Parse_RejectsUnknownAndDuplicateKeys()
    {
        var unknown = NewParser().Parse("docs", Custom.Replace("role: docs", "role: docs\nmodel: gpt", StringComparison.Ordinal));
        var duplicate = NewParser().Parse("docs", Custom.Replace("role: docs", "role: docs\nrole: other", StringComparison.Ordinal));

        Assert.Contains(unknown.Errors, e => e.Code == PresetErrorCodes.UnknownKey && e.Field == "model");
        Assert.Contains(duplicate.Errors, e => e.Code == PresetErrorCodes.DuplicateKey && e.Field == "role");
    }

    [Fact]
    public void Parse_RejectsNestedMappings()
    {
        var result = NewParser().Parse("docs", Custom.Replace("outputs: [pages]", "outputs:\n  pages: yes", StringComparison.Ordinal));

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.InvalidField && e.Field == "outputs");
    }

    [Theory]
    [InlineData("displayName")]
    [InlineData("role")]
    [InlineData("description")]
    [InlineData("canEditRepo")]
    [InlineData("ports")]
    [InlineData("defaultModelProfile")]
    public void Parse_RequiresField(string key)
    {
        var markdown = string.Join('\n', Custom.Split('\n').Where(l => !l.StartsWith(key + ":", StringComparison.Ordinal)));

        var result = NewParser().Parse("docs", markdown);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.MissingField && e.Field == key);
    }

    [Fact]
    public void Parse_RequiresPrompt()
    {
        var markdown = Custom[..(Custom.LastIndexOf("---", StringComparison.Ordinal) + 3)];

        var result = NewParser().Parse("docs", markdown);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.MissingPrompt);
    }

    [Theory]
    [InlineData("canEditRepo: yes")]
    [InlineData("canEditRepo: \"true\"")]
    [InlineData("canEditRepo: 1")]
    public void Parse_FlagsMustBePlainBooleans(string line)
    {
        var result = NewParser().Parse("docs", Custom.Replace("canEditRepo: false", line, StringComparison.Ordinal));

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.InvalidField && e.Field == "canEditRepo");
    }

    [Fact]
    public void Parse_SourceMustBeFullOrSummary()
    {
        var ok = NewParser().Parse("docs", Custom.Replace("role: docs", "role: docs\nsource: summary", StringComparison.Ordinal));
        var bad = NewParser().Parse("docs", Custom.Replace("role: docs", "role: docs\nsource: partial", StringComparison.Ordinal));

        Assert.Equal(PresetSourceMode.Summary, ok.Value!.Source);
        Assert.Contains(bad.Errors, e => e.Code == PresetErrorCodes.InvalidField && e.Field == "source");
    }

    [Fact]
    public void Parse_RejectsDocumentsOverTheSizeLimit()
    {
        var result = NewParser().Parse("docs", Custom + new string('x', SpecialistPresetParser.MaxDocumentBytes));

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.TooLarge);
    }

    // ---------- Validation ----------

    [Fact]
    public void Validate_RejectsUnknownModelProfile()
    {
        // v1's undefined "standard" profile is gone (L06).
        var result = NewParser().Parse("docs", Custom.Replace("flash-default", "standard", StringComparison.Ordinal));

        var error = Assert.Single(result.Errors);
        Assert.Equal(PresetErrorCodes.UnknownModelProfile, error.Code);
        Assert.Contains("'standard'", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Validate_RequiresRolePorts()
    {
        var markdown = BuiltInSpecialists.Review.Replace("ports: [pass, rework]", "ports: [pass]", StringComparison.Ordinal);

        var result = NewParser().Parse("review", markdown);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.MissingRequiredPort && e.Message.Contains("'rework'", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("ports: [Pass]", PresetErrorCodes.InvalidPort)]
    [InlineData("ports: [done, done]", PresetErrorCodes.DuplicatePort)]
    [InlineData("ports: []", PresetErrorCodes.InvalidPort)]
    [InlineData("ports: [has-dash]", PresetErrorCodes.InvalidPort)]
    public void Validate_RejectsBadPorts(string line, string code)
    {
        var result = NewParser().Parse("docs", Custom.Replace("ports: [done, blocked]", line, StringComparison.Ordinal));

        Assert.Contains(result.Errors, e => e.Code == code);
    }

    [Theory]
    [InlineData("outputs: [port]")]
    [InlineData("outputs: [problem]")]
    [InlineData("outputs: [pages, pages]")]
    [InlineData("outputs: [\"two words\"]")]
    public void Validate_RejectsBadOrReservedOutputs(string line)
    {
        var result = NewParser().Parse("docs", Custom.Replace("outputs: [pages]", line, StringComparison.Ordinal));

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.InvalidOutput);
    }

    [Fact]
    public void Validate_PreferParallelFlashRequiresSubAgents()
    {
        var result = NewParser().Parse("docs", Custom.Replace("role: docs", "role: docs\npreferParallelFlash: true", StringComparison.Ordinal));

        Assert.Contains(result.Errors, e => e.Field == "preferParallelFlash");
    }

    [Fact]
    public void Validate_RejectsBadPresetName()
    {
        var result = NewParser().Parse("Docs Preset", Custom);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.InvalidName);
    }

    [Theory]
    [InlineData("You are a senior engineer. Task: write docs.")]
    [InlineData("Act as the docs writer.")]
    [InlineData("Your name is Ada.")]
    [InlineData("Adopt a friendly persona.")]
    [InlineData("Roleplay a reviewer.")]
    public void Validate_RejectsPersonaLanguage(string prompt)
    {
        var markdown = Custom.Replace("Task: update the documentation pages the change affects.", prompt, StringComparison.Ordinal);

        var result = NewParser().Parse("docs", markdown);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.PersonaLanguage && e.Field == "prompt");
    }

    [Fact]
    public void ValidateStartup_ReportsDuplicateNames()
    {
        var parser = NewParser();
        var docs = parser.Parse("docs", Custom).Value!;

        var errors = parser.ValidateStartup([docs, docs]);

        Assert.Contains(errors, e => e.Code == PresetErrorCodes.DuplicatePreset);
        Assert.Throws<SpecialistPresetValidationException>(() => parser.EnsureValid([docs, docs]));
    }

    [Fact]
    public void ValidateStartup_CatchesCustomPresetsBuiltWithUnknownProfiles()
    {
        var parser = NewParser();
        var docs = parser.Parse("docs", Custom).Value! with { DefaultModelProfile = "standard" };

        var errors = parser.ValidateStartup(parser.LoadBuiltIns().Append(docs));

        var error = Assert.Single(errors);
        Assert.Equal(PresetErrorCodes.UnknownModelProfile, error.Code);
        Assert.StartsWith("docs:", error.Message, StringComparison.Ordinal);
    }

    // ---------- Overrides ----------

    [Fact]
    public void ParseOverride_ReadsFieldsAndBodyAsAdditionalInstructions()
    {
        var result = NewParser().ParseOverride("""
            ---
            defaultModelProfile: frontier-review
            outputs: [risk]
            ---
            Check the migration files twice.
            """, OverrideScope.Project);

        Assert.True(result.IsSuccess, string.Join("; ", result.Errors));
        var o = result.Value!;
        Assert.Equal(OverrideScope.Project, o.Scope);
        Assert.False(o.TrustedApproval);
        Assert.Equal("frontier-review", o.DefaultModelProfile);
        Assert.Equal(["risk"], o.Outputs);
        Assert.Equal("Check the migration files twice.", o.AdditionalInstructions);
        Assert.Null(o.CanEditRepo);
        Assert.Equal(64, o.ContentDigest!.Length);
    }

    [Fact]
    public void ParseOverride_BodyOnlyIsAllowed()
    {
        var result = NewParser().ParseOverride("Prefer small commits.", OverrideScope.Block);

        Assert.True(result.IsSuccess);
        Assert.Equal("Prefer small commits.", result.Value!.AdditionalInstructions);
    }

    [Fact]
    public void ParseOverride_CannotChangeRole()
    {
        var result = NewParser().ParseOverride("---\nrole: coding\n---\n", OverrideScope.Project);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.UnknownKey && e.Field == "role");
    }

    [Fact]
    public void ParseOverride_RejectsUnknownProfile()
    {
        var result = NewParser().ParseOverride("---\ndefaultModelProfile: standard\n---\n", OverrideScope.Project);

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.UnknownModelProfile);
    }

    [Fact]
    public void Merge_RepoOverrideCannotGrantRepoEditsWithoutTrustedApproval()
    {
        var parser = NewParser();
        var review = Builtin("review");
        var widen = parser.ParseOverride("---\ncanEditRepo: true\n---\n", OverrideScope.Project).Value!;

        var result = parser.Merge(review, widen);

        Assert.False(result.IsSuccess);
        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.CapabilityEscalation && e.Field == "canEditRepo");
    }

    [Fact]
    public void Merge_BlockOverrideCannotGrantRepoEditsWithoutTrustedApprovalEither()
    {
        var result = NewParser().Merge(Builtin("qa"), new SpecialistPresetOverride { Scope = OverrideScope.Block, CanEditRepo = true });

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.CapabilityEscalation);
    }

    [Fact]
    public void Merge_TrustedApprovalMayGrantRepoEdits()
    {
        var parser = NewParser();
        var widen = parser.ParseOverride("---\ncanEditRepo: true\n---\n", OverrideScope.Project, trustedApproval: true).Value!;

        var result = parser.Merge(Builtin("review"), widen);

        Assert.True(result.IsSuccess, string.Join("; ", result.Errors));
        Assert.True(result.Value!.CanEditRepo);
    }

    [Fact]
    public void Merge_NarrowingRepoEditsNeedsNoApproval()
    {
        var result = NewParser().Merge(Builtin("coding"), new SpecialistPresetOverride { Scope = OverrideScope.Project, CanEditRepo = false });

        Assert.True(result.IsSuccess);
        Assert.False(result.Value!.CanEditRepo);
    }

    [Fact]
    public void Merge_EarlierNarrowingCannotBeReWidenedByALaterUntrustedLayer()
    {
        var result = NewParser().Merge(Builtin("coding"),
            new SpecialistPresetOverride { Scope = OverrideScope.Project, CanEditRepo = false },
            new SpecialistPresetOverride { Scope = OverrideScope.Block, CanEditRepo = true });

        Assert.Contains(result.Errors, e => e.Code == PresetErrorCodes.CapabilityEscalation);
    }

    [Fact]
    public void Merge_AppliesProjectBeforeBlockAndAppendsInstructions()
    {
        var parser = NewParser();
        var block = new SpecialistPresetOverride
        {
            Scope = OverrideScope.Block,
            DefaultModelProfile = "frontier-review",
            AdditionalInstructions = "Block rule.",
        };
        var project = new SpecialistPresetOverride
        {
            Scope = OverrideScope.Project,
            DefaultModelProfile = "flash-default",
            Description = "Project description.",
            AdditionalInstructions = "Project rule.",
        };
        var review = Builtin("review");

        var merged = parser.Merge(review, block, project).Value!;

        Assert.Equal("frontier-review", merged.DefaultModelProfile);
        Assert.Equal("Project description.", merged.Description);
        Assert.StartsWith(review.Prompt, merged.Prompt, StringComparison.Ordinal);
        var projectAt = merged.Prompt.IndexOf("Project rule.", StringComparison.Ordinal);
        var blockAt = merged.Prompt.IndexOf("Block rule.", StringComparison.Ordinal);
        Assert.True(projectAt > review.Prompt.Length && blockAt > projectAt);
        Assert.Contains("Additional instructions (project):", merged.Prompt, StringComparison.Ordinal);
        Assert.Contains("Additional instructions (block):", merged.Prompt, StringComparison.Ordinal);
    }

    [Fact]
    public void Merge_OutputsOnlyGrow()
    {
        var merged = NewParser().Merge(Builtin("review"), new SpecialistPresetOverride { Scope = OverrideScope.Project, Outputs = ["risk", "findings"] }).Value!;

        Assert.Equal(["findings", "risk"], merged.Outputs);
    }

    [Fact]
    public void Merge_PortOverrideMustKeepRequiredRolePorts()
    {
        var parser = NewParser();
        var drop = parser.Merge(Builtin("review"), new SpecialistPresetOverride { Scope = OverrideScope.Block, Ports = ["pass"] });
        var extend = parser.Merge(Builtin("review"), new SpecialistPresetOverride { Scope = OverrideScope.Block, Ports = ["pass", "rework", "escalate"] });

        Assert.Contains(drop.Errors, e => e.Code == PresetErrorCodes.MissingRequiredPort);
        Assert.True(extend.IsSuccess);
        Assert.Equal(["pass", "rework", "escalate"], extend.Value!.Ports);
    }

    [Fact]
    public void Merge_RejectsUnknownProfileAndPersonaInstructions()
    {
        var parser = NewParser();
        var profile = parser.Merge(Builtin("pm"), new SpecialistPresetOverride { Scope = OverrideScope.Project, DefaultModelProfile = "standard" });
        var persona = parser.Merge(Builtin("pm"), new SpecialistPresetOverride { Scope = OverrideScope.Project, AdditionalInstructions = "You are a cheerful PM." });

        Assert.Contains(profile.Errors, e => e.Code == PresetErrorCodes.UnknownModelProfile);
        Assert.Contains(persona.Errors, e => e.Code == PresetErrorCodes.PersonaLanguage);
    }

    [Fact]
    public void Merge_DigestIsDeterministicAndTracksOverrides()
    {
        var parser = NewParser();
        var pm = Builtin("pm");
        var layer = new SpecialistPresetOverride { Scope = OverrideScope.Project, AdditionalInstructions = "Keep plans short." };
        var other = layer with { AdditionalInstructions = "Keep plans long." };

        var a = parser.Merge(pm, layer).Value!;
        var b = parser.Merge(pm, layer).Value!;
        var c = parser.Merge(pm, other).Value!;
        var none = parser.Merge(pm).Value!;

        Assert.Equal(a.ContentDigest, b.ContentDigest);
        Assert.NotEqual(a.ContentDigest, c.ContentDigest);
        Assert.NotEqual(pm.ContentDigest, a.ContentDigest);
        Assert.Single(a.OverrideDigests);
        Assert.Equal(pm.ContentDigest, none.ContentDigest);
        Assert.Empty(none.OverrideDigests);
    }

    // ---------- Structured ports ----------

    private static readonly string[] ReviewPorts = ["pass", "rework"];
    private static readonly string[] ReviewOutputs = ["findings"];

    [Fact]
    public void Port_ValidTrailingJsonBlock()
    {
        var reply = "Looked at the diff.\n\n```json\n{\"port\": \"rework\", \"findings\": [\"a.cs: null check\"], \"problem\": \"Missing null check.\"}\n```\n";

        var result = StructuredPortParser.Parse(reply, ReviewPorts, ReviewOutputs);

        Assert.Equal(PortOutcome.Port, result.Outcome);
        Assert.Equal("rework", result.Port);
        Assert.Equal("Looked at the diff.", result.Prose);
        Assert.Equal("Missing null check.", result.Problem);
        Assert.Equal(JsonValueKind.Array, result.Fields["findings"].ValueKind);
        Assert.False(result.Fields.ContainsKey("port"));
        Assert.Null(result.Hint);
        Assert.False(result.ToSource);
    }

    [Fact]
    public void Port_UsesTheLastJsonBlockAndToleratesCrlf()
    {
        var reply = "Example:\r\n```json\r\n{\"port\": \"pass\"}\r\n```\r\nDone.\r\n```JSON\r\n{\"port\": \"rework\"}\r\n```";

        var result = StructuredPortParser.Parse(reply, ReviewPorts, ReviewOutputs);

        Assert.Equal(PortOutcome.Port, result.Outcome);
        Assert.Equal("rework", result.Port);
    }

    [Theory]
    [InlineData("work", BackEdgeFault.Work)]
    [InlineData("check", BackEdgeFault.Check)]
    [InlineData("environment", BackEdgeFault.Environment)]
    public void Port_ReadsFault(string fault, BackEdgeFault expected)
    {
        var reply = $"```json\n{{\"port\": \"pass\", \"problem\": \"x\", \"fault\": \"{fault}\"}}\n```";

        var result = StructuredPortParser.Parse(reply, ReviewPorts);

        Assert.Equal(expected, result.Fault);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void NoJsonBlock_IsAskingHuman(bool allowExternal)
    {
        var reply = "Which database should the cache use, SQLite or Redis?";

        var result = StructuredPortParser.Parse(reply, ReviewPorts, ReviewOutputs, allowExternal);

        Assert.Equal(PortOutcome.AskingHuman, result.Outcome);
        Assert.Equal(reply, result.Question);
        Assert.Null(result.Hint);
        Assert.Null(result.Port);
        Assert.Equal(allowExternal, result.ToSource);
    }

    [Fact]
    public void JsonExampleInsideAQuestion_IsAskingHuman()
    {
        var reply = "Should the config look like this?\n```json\n{\"retries\": 3}\n```\nOr keep the default?";

        var result = StructuredPortParser.Parse(reply, ReviewPorts, allowExternalQuestions: true);

        Assert.Equal(PortOutcome.AskingHuman, result.Outcome);
        Assert.True(result.ToSource);
    }

    [Theory]
    [InlineData("```json\n{\"port\": \"pass\",}\n```", "not valid JSON")]
    [InlineData("```json\n[\"pass\"]\n```", "one JSON object")]
    [InlineData("```json\n{\"findings\": []}\n```", "no \"port\"")]
    [InlineData("```json\n{\"port\": 3}\n```", "must be a string")]
    [InlineData("```json\n{\"port\": \"merge\"}\n```", "not a port")]
    [InlineData("```json\n{\"port\": \"pass\", \"score\": 9}\n```", "not a declared output")]
    [InlineData("```json\n{\"port\": \"pass\", \"fault\": \"luck\"}\n```", "\"fault\" must be")]
    [InlineData("```json\n{\"port\": \"pass\", \"port\": \"rework\"}\n```", "appears twice")]
    [InlineData("```json\n{\"port\": \"pass\"}\n```\nThanks!", "Nothing may follow")]
    [InlineData("Done.\n```json\n{\"port\": \"pass\"}", "not closed")]
    [InlineData("Done.\n```\n{\"port\": \"pass\"}\n```", "labelled json")]
    [InlineData("{\"port\": \"pass\"}", "labelled json")]
    [InlineData("   ", "empty")]
    public void MalformedPort_HasHintAndNeverGoesToSource(string reply, string hintFragment)
    {
        var result = StructuredPortParser.Parse(reply, ReviewPorts, ReviewOutputs, allowExternalQuestions: true);

        Assert.Equal(PortOutcome.MalformedPort, result.Outcome);
        Assert.False(result.ToSource);
        Assert.Null(result.Port);
        Assert.Null(result.Question);
        Assert.NotNull(result.Hint);
        Assert.Contains(hintFragment, result.Hint, StringComparison.Ordinal);
    }

    [Fact]
    public void MalformedPort_HintNamesTheAllowedPorts()
    {
        var result = StructuredPortParser.Parse("```json\n{\"port\": \"merge\"}\n```", ReviewPorts);

        Assert.Contains("`pass`", result.Hint, StringComparison.Ordinal);
        Assert.Contains("`rework`", result.Hint, StringComparison.Ordinal);
    }

    [Fact]
    public void MalformedPort_OversizedBlock()
    {
        var big = new string('x', StructuredPortParser.MaxResultBlockBytes);
        var reply = $"```json\n{{\"port\": \"pass\", \"summary\": \"{big}\"}}\n```";

        var result = StructuredPortParser.Parse(reply, ReviewPorts);

        Assert.Equal(PortOutcome.MalformedPort, result.Outcome);
    }

    [Fact]
    public void Port_FieldsOutliveTheParse()
    {
        var result = StructuredPortParser.Parse("```json\n{\"port\": \"pass\", \"findings\": [\"x\"]}\n```", ReviewPorts, ReviewOutputs);

        Assert.Equal("x", result.Fields["findings"][0].GetString());
    }

    // ---------- Context scoping budget ----------

    [Fact]
    public void Budget_DefaultsAre8And24KiB()
    {
        Assert.Equal(8 * 1024, ContextScopingBudget.Default.FieldLimitBytes);
        Assert.Equal(24 * 1024, ContextScopingBudget.Default.TotalLimitBytes);
    }

    [Fact]
    public void TruncateField_KeepsShortValuesUnchanged()
    {
        var value = new string('a', 8 * 1024);

        Assert.Same(value, ContextScopingBudget.Default.TruncateField(value));
    }

    [Fact]
    public void TruncateField_KeepsTheTailWithinTheByteLimit()
    {
        var value = new string('a', 10_000) + "ERROR: build failed";

        var cut = ContextScopingBudget.Default.TruncateField(value);

        Assert.StartsWith(ContextScopingBudget.Ellipsis, cut, StringComparison.Ordinal);
        Assert.EndsWith("ERROR: build failed", cut, StringComparison.Ordinal);
        Assert.Equal(8 * 1024, Encoding.UTF8.GetByteCount(cut));
    }

    [Fact]
    public void TruncateField_NeverSplitsMultiByteCharacters()
    {
        var value = string.Concat(Enumerable.Repeat("é😀", 4000));

        var cut = ContextScopingBudget.Default.TruncateField(value);

        Assert.True(Encoding.UTF8.GetByteCount(cut) <= 8 * 1024);
        Assert.False(char.IsLowSurrogate(cut[1]));
        Assert.EndsWith("😀", cut, StringComparison.Ordinal);
        var roundTrip = Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(cut));
        Assert.Equal(cut, roundTrip);
    }

    [Fact]
    public void TruncateFields_CutsEachJsonStringField()
    {
        var log = new string('l', 9000) + "END";
        var json = JsonSerializer.Serialize(new { port = "fail", log, nested = new[] { new { text = log } }, count = 3 });

        var cut = ContextScopingBudget.Default.TruncateFields(json, out var truncated);

        Assert.True(truncated);
        using var doc = JsonDocument.Parse(cut);
        var root = doc.RootElement;
        Assert.Equal("fail", root.GetProperty("port").GetString());
        Assert.Equal(3, root.GetProperty("count").GetInt32());
        var field = root.GetProperty("log").GetString()!;
        Assert.EndsWith("END", field, StringComparison.Ordinal);
        Assert.Equal(8 * 1024, Encoding.UTF8.GetByteCount(field));
        Assert.Equal(field, root.GetProperty("nested")[0].GetProperty("text").GetString());
    }

    [Fact]
    public void TruncateFields_LeavesSmallJsonUntouched()
    {
        const string json = "{\"port\":\"pass\"}";

        var result = ContextScopingBudget.Default.TruncateFields(json, out var truncated);

        Assert.False(truncated);
        Assert.Same(json, result);
    }

    [Fact]
    public void Scope_KeepsEverythingUnderBudget()
    {
        var reads = new[] { new ContextRead("pm", "plan"), new ContextRead("coding", "diff") };

        var scoped = ContextScopingBudget.Default.Scope(reads);

        Assert.Equal(["pm", "coding"], scoped.Kept.Select(r => r.Name));
        Assert.Empty(scoped.Dropped);
        Assert.Empty(scoped.Truncated);
    }

    [Fact]
    public void Scope_DropsOldestFirstAndNamesThem()
    {
        var block = new string('x', 7 * 1024);
        var reads = Enumerable.Range(1, 5).Select(i => new ContextRead("r" + i, block)).ToArray();

        var scoped = ContextScopingBudget.Default.Scope(reads);

        Assert.Equal(["r1", "r2"], scoped.Dropped);
        Assert.Equal(["r3", "r4", "r5"], scoped.Kept.Select(r => r.Name));
        Assert.True(scoped.TotalBytes <= 24 * 1024);
        var rendered = scoped.Render();
        Assert.Contains("Dropped for budget (oldest first): r1, r2.", rendered, StringComparison.Ordinal);
        Assert.True(rendered.IndexOf("### r3", StringComparison.Ordinal) < rendered.IndexOf("### r5", StringComparison.Ordinal));
    }

    [Fact]
    public void Scope_TruncatesLongFieldsBeforeBudgeting()
    {
        var reads = new[] { new ContextRead("old", "short"), new ContextRead("checks", new string('x', 20_000) + "FAILED") };

        var scoped = ContextScopingBudget.Default.Scope(reads);

        Assert.Empty(scoped.Dropped);
        Assert.Equal(["checks"], scoped.Truncated);
        Assert.EndsWith("FAILED", scoped.Kept[1].Content, StringComparison.Ordinal);
        Assert.Contains("Truncated to their end: checks.", scoped.Render(), StringComparison.Ordinal);
    }

    [Fact]
    public void Scope_SingleOversizedReadIsCutToTheTotal()
    {
        var budget = new ContextScopingBudget(fieldLimitBytes: 100, totalLimitBytes: 100);
        var json = JsonSerializer.Serialize(Enumerable.Range(0, 10).Select(i => new string('a', 50) + i).ToArray());

        var scoped = budget.Scope([new ContextRead("big", json)]);

        Assert.Single(scoped.Kept);
        Assert.True(scoped.TotalBytes <= 100);
        Assert.Contains("big", scoped.Truncated);
    }

    [Fact]
    public void Scope_EmptyRendersNothing()
    {
        Assert.Equal("", ContextScopingBudget.Default.Scope([]).Render());
    }

    [Fact]
    public void Budget_RejectsTotalBelowFieldLimit()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new ContextScopingBudget(fieldLimitBytes: 1024, totalLimitBytes: 512));
    }

    // ---------- Back-edge prompts ----------

    [Fact]
    public void BackEdge_ProblemRequestNamesBackPorts()
    {
        var text = BackEdgePrompts.ProblemRequest(["rework"]);

        Assert.Contains("`rework`", text, StringComparison.Ordinal);
        Assert.Contains("\"problem\"", text, StringComparison.Ordinal);
        Assert.Equal("", BackEdgePrompts.ProblemRequest([]));
    }

    [Fact]
    public void BackEdge_ResolutionRequestNamesAllFaults()
    {
        foreach (var fault in new[] { "`work`", "`check`", "`environment`" })
            Assert.Contains(fault, BackEdgePrompts.ResolutionRequest, StringComparison.Ordinal);
        Assert.Contains("\"fault\"", BackEdgePrompts.ResolutionRequest, StringComparison.Ordinal);
    }

    [Fact]
    public void BackEdge_IncomingStatesProblemAndFaultGuidance()
    {
        var env = BackEdgePrompts.Incoming("qa", "fail", "Port 5432 is\nin use.", BackEdgeFault.Environment);
        var check = BackEdgePrompts.Incoming("review", "rework", "Test asserts the wrong value.", BackEdgeFault.Check);
        var none = BackEdgePrompts.Incoming("review", "rework", null);

        Assert.Contains("Returned by `qa` via `fail`: Port 5432 is in use.", env, StringComparison.Ordinal);
        Assert.Contains("do not change code", env, StringComparison.Ordinal);
        Assert.Contains("`blocked`", env, StringComparison.Ordinal);
        Assert.Contains("\"fault\": \"check\"", check, StringComparison.Ordinal);
        Assert.Contains("without a stated problem", none, StringComparison.Ordinal);
    }

    [Fact]
    public void BackEdge_OneLineCapsLength()
    {
        var line = BackEdgePrompts.OneLine(new string('p', 500));

        Assert.Equal(BackEdgePrompts.ProblemMaxLength, line.Length);
        Assert.EndsWith(ContextScopingBudget.Ellipsis, line, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("work", true)]
    [InlineData("check", true)]
    [InlineData("environment", true)]
    [InlineData("Work", false)]
    [InlineData(null, false)]
    public void BackEdge_TryParseFault(string? value, bool ok)
    {
        Assert.Equal(ok, BackEdgePrompts.TryParseFault(value, out var fault));
        if (ok) Assert.Equal(value, BackEdgePrompts.FaultName(fault));
    }
}
