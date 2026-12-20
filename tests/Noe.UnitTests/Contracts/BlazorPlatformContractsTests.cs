using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class BlazorPlatformContractsTests
{
    private static readonly DateTimeOffset FixedTime = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly JsonSerializerOptions JsonOptions = NoeJsonConventions.Options;

    #region WorkboardContracts

    [Theory]
    [InlineData(WorkItemStatus.Inbox, "\"inbox\"")]
    [InlineData(WorkItemStatus.Queued, "\"queued\"")]
    [InlineData(WorkItemStatus.Running, "\"running\"")]
    [InlineData(WorkItemStatus.NeedsYou, "\"needsYou\"")]
    [InlineData(WorkItemStatus.Done, "\"done\"")]
    [InlineData(WorkItemStatus.Failed, "\"failed\"")]
    [InlineData(WorkItemStatus.Archived, "\"archived\"")]
    public void WorkItemStatus_RoundTripsCamelCaseJson(WorkItemStatus status, string expectedJson)
    {
        string json = JsonSerializer.Serialize(status, JsonOptions);
        Assert.Equal(expectedJson, json);
        Assert.Equal(status, JsonSerializer.Deserialize<WorkItemStatus>(json, JsonOptions));
    }

    [Fact]
    public void WorkItemStatus_HasExactMemberCount_AndRejectsIntegerJson()
    {
        Assert.Equal(7, Enum.GetValues<WorkItemStatus>().Length);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<WorkItemStatus>("0", JsonOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<WorkItemStatus>("\"unknown\"", JsonOptions));
    }

    [Fact]
    public void WorkboardRequests_ExposeExpectedDefaults_AndRoundTripJson()
    {
        var attachDefault = new AttachProjectRepoRequest("web", "/repos/web");
        Assert.Null(attachDefault.RemoteUrl);
        Assert.Equal("main", attachDefault.DefaultBranch);
        Assert.False(attachDefault.IsPrimary);
        RoundTripAssert(attachDefault);

        var attachFromMinimalJson = JsonSerializer.Deserialize<AttachProjectRepoRequest>(
            """{"alias":"api","localPath":"/repos/api"}""", JsonOptions)!;
        Assert.Equal(new AttachProjectRepoRequest("api", "/repos/api", null, "main", false), attachFromMinimalJson);

        var attachExplicit = new AttachProjectRepoRequest(
            "core", "/repos/core", "https://github.com/acme/core.git", "develop", IsPrimary: true);
        RoundTripAssert(attachExplicit);

        var createDefault = new CreateWorkItemRequest("Fix flaky test", "Stabilize contract test timing");
        Assert.Null(createDefault.TargetRepoAliases);
        Assert.Null(createDefault.DependsOnWorkItemIds);
        Assert.True(createDefault.AutoSpawn);
        Assert.False(createDefault.RequiresApproval);
        Assert.Null(createDefault.ApprovalReason);
        Assert.Null(createDefault.MissionId);
        Assert.Null(createDefault.MissionTitle);
        Assert.Equal(0, createDefault.StepOrder);
        RoundTripCreateWorkItemAssert(createDefault);

        var createFromMinimalJson = JsonSerializer.Deserialize<CreateWorkItemRequest>(
            """{"title":"Ship Wave 0","goal":"Verify contract serialization"}""", JsonOptions)!;
        Assert.Equal("Ship Wave 0", createFromMinimalJson.Title);
        Assert.Equal("Verify contract serialization", createFromMinimalJson.Goal);
        Assert.True(createFromMinimalJson.AutoSpawn);
        Assert.False(createFromMinimalJson.RequiresApproval);
        Assert.Equal(0, createFromMinimalJson.StepOrder);
        Assert.Null(createFromMinimalJson.MissionId);

        var createExplicit = new CreateWorkItemRequest(
            Title: "Wire SignalR hub",
            Goal: "Broadcast live checklist updates",
            TargetRepoAliases: ["web", "api"],
            DependsOnWorkItemIds: ["wi-1"],
            AutoSpawn: false,
            RequiresApproval: true,
            ApprovalReason: "Touches auth middleware",
            MissionId: "mission-42",
            MissionTitle: "Blazor Platform Rollout",
            StepOrder: 3);
        RoundTripCreateWorkItemAssert(createExplicit);

        var updateDefault = new UpdateWorkItemRequest();
        Assert.Null(updateDefault.Status);
        Assert.Null(updateDefault.Title);
        Assert.Null(updateDefault.Goal);
        Assert.Null(updateDefault.TargetRepoAliases);
        Assert.Null(updateDefault.WorkerThreadId);
        Assert.Null(updateDefault.TaskFolderId);
        Assert.Null(updateDefault.ProofSummary);
        Assert.Null(updateDefault.ExpectedRevision);
        Assert.Null(updateDefault.LiveStatusLine);
        RoundTripUpdateWorkItemAssert(updateDefault);

        var updateExplicit = new UpdateWorkItemRequest(
            Status: WorkItemStatus.NeedsYou,
            Title: "Wire SignalR hub (v2)",
            Goal: "Broadcast live checklist updates with backpressure",
            TargetRepoAliases: ["web"],
            WorkerThreadId: ThreadId.New(),
            TaskFolderId: "tf-9",
            ProofSummary: "dotnet test: 48/48 passed",
            ExpectedRevision: 7,
            LiveStatusLine: "Waiting for approval on middleware diff");
        string updateJson = JsonSerializer.Serialize(updateExplicit, JsonOptions);
        Assert.Contains("\"status\":\"needsYou\"", updateJson, StringComparison.Ordinal);
        RoundTripUpdateWorkItemAssert(updateExplicit);
    }

    [Fact]
    public void WorkboardRecords_RoundTripJson_AndPreserveStandaloneAndMissionDefaults()
    {
        var projectId = ProjectId.New();
        var botThreadId = ThreadId.ForProjectBot(projectId);
        var workerThreadId = ThreadId.New();

        var primaryRepo = new ProjectRepoSummary(
            "repo-1", projectId, "noe", "/srv/noe", "https://github.com/acme/noe.git", "main", true, FixedTime);
        var localOnlyRepo = new ProjectRepoSummary(
            "repo-2", projectId, "docs", "/srv/docs", null, "main", false, FixedTime.AddMinutes(1));
        RoundTripAssert(primaryRepo);
        RoundTripAssert(localOnlyRepo);

        // Standalone ("Up Next") item relies on optional mission defaults.
        var standaloneItem = new WorkItemSummary(
            WorkItemId: "wi-standalone",
            ProjectId: projectId,
            Title: "Update README",
            Goal: "Document SignalR hub routes",
            Status: WorkItemStatus.Inbox,
            TargetRepoAliases: ["docs"],
            DependsOnWorkItemIds: [],
            WorkerThreadId: null,
            TaskFolderId: null,
            RequiresApproval: false,
            ApprovalReason: null,
            ProofSummary: null,
            Revision: 1,
            CreatedAt: FixedTime,
            UpdatedAt: FixedTime);

        Assert.Null(standaloneItem.MissionId);
        Assert.Null(standaloneItem.MissionTitle);
        Assert.Equal(0, standaloneItem.StepOrder);
        Assert.Null(standaloneItem.LiveStatusLine);
        Assert.Null(standaloneItem.LastHeartbeatAt);

        var missionItem = new WorkItemSummary(
            WorkItemId: "wi-mission-1",
            ProjectId: projectId,
            Title: "Implement workboard store",
            Goal: "Persist checklist items durably across compaction",
            Status: WorkItemStatus.Running,
            TargetRepoAliases: ["noe"],
            DependsOnWorkItemIds: ["wi-standalone"],
            WorkerThreadId: workerThreadId,
            TaskFolderId: "tf-12",
            RequiresApproval: true,
            ApprovalReason: "Schema migration",
            ProofSummary: "12/12 unit tests passing",
            Revision: 4,
            CreatedAt: FixedTime,
            UpdatedAt: FixedTime.AddMinutes(5),
            MissionId: "m-1",
            MissionTitle: "Wave 0 Foundations",
            StepOrder: 2,
            LiveStatusLine: "Running Release test suite...",
            LastHeartbeatAt: FixedTime.AddMinutes(5));

        var snapshot = new WorkboardSnapshot(
            projectId,
            "noe",
            botThreadId,
            [primaryRepo, localOnlyRepo],
            [standaloneItem, missionItem],
            Revision: 9,
            LastCompactedAt: FixedTime.AddMinutes(10));

        string snapshotJson = JsonSerializer.Serialize(snapshot, JsonOptions);
        var snapshotRt = JsonSerializer.Deserialize<WorkboardSnapshot>(snapshotJson, JsonOptions)!;
        Assert.Equal(snapshot.ProjectId, snapshotRt.ProjectId);
        Assert.Equal(snapshot.ProjectSlug, snapshotRt.ProjectSlug);
        Assert.Equal(snapshot.BotThreadId, snapshotRt.BotThreadId);
        Assert.Equal(snapshot.Repositories, snapshotRt.Repositories);
        Assert.Equal(snapshot.Revision, snapshotRt.Revision);
        Assert.Equal(snapshot.LastCompactedAt, snapshotRt.LastCompactedAt);
        Assert.Equal(2, snapshotRt.Items.Count);
        AssertWorkItemEqual(standaloneItem, snapshotRt.Items[0]);
        AssertWorkItemEqual(missionItem, snapshotRt.Items[1]);

        var emptySnapshot = new WorkboardSnapshot(projectId, "empty", botThreadId, [], [], 0, null);
        var emptyRt = JsonSerializer.Deserialize<WorkboardSnapshot>(
            JsonSerializer.Serialize(emptySnapshot, JsonOptions), JsonOptions)!;
        Assert.Empty(emptyRt.Repositories);
        Assert.Empty(emptyRt.Items);
        Assert.Null(emptyRt.LastCompactedAt);

        var digest = new ProjectBotDigest(projectId, "## Digest\n- 1 running", 2, 2, 1, 0, 9);
        RoundTripAssert(digest);
    }

    #endregion

    #region BotIntelligenceContracts

    [Theory]
    [InlineData(BotRuleSource.AutoCaptured, "\"autoCaptured\"")]
    [InlineData(BotRuleSource.Manual, "\"manual\"")]
    [InlineData(BotRuleSource.RoutineLearned, "\"routineLearned\"")]
    public void BotRuleSource_RoundTripsCamelCaseJson(BotRuleSource source, string expectedJson)
    {
        string json = JsonSerializer.Serialize(source, JsonOptions);
        Assert.Equal(expectedJson, json);
        Assert.Equal(source, JsonSerializer.Deserialize<BotRuleSource>(json, JsonOptions));
    }

    [Theory]
    [InlineData(RoutineTriggerKind.Manual, "\"manual\"")]
    [InlineData(RoutineTriggerKind.Cron, "\"cron\"")]
    [InlineData(RoutineTriggerKind.OnTurnComplete, "\"onTurnComplete\"")]
    [InlineData(RoutineTriggerKind.OnWorkerComplete, "\"onWorkerComplete\"")]
    [InlineData(RoutineTriggerKind.Idle, "\"idle\"")]
    public void RoutineTriggerKind_RoundTripsCamelCaseJson(RoutineTriggerKind kind, string expectedJson)
    {
        string json = JsonSerializer.Serialize(kind, JsonOptions);
        Assert.Equal(expectedJson, json);
        Assert.Equal(kind, JsonSerializer.Deserialize<RoutineTriggerKind>(json, JsonOptions));
    }

    [Fact]
    public void BotIntelligenceEnums_HaveExactMemberCounts_AndRejectIntegerJson()
    {
        Assert.Equal(3, Enum.GetValues<BotRuleSource>().Length);
        Assert.Equal(5, Enum.GetValues<RoutineTriggerKind>().Length);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<BotRuleSource>("1", JsonOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<RoutineTriggerKind>("2", JsonOptions));
    }

    [Fact]
    public void BotIntelligenceRequests_ExposeExpectedDefaults_AndRoundTripJson()
    {
        var soulDefault = new UpdateBotSoulRequest();
        Assert.Null(soulDefault.SoulMarkdown);
        Assert.Null(soulDefault.InstructionsMarkdown);
        RoundTripAssert(soulDefault);
        RoundTripAssert(new UpdateBotSoulRequest("# Soul", "## Instructions"));

        var ruleDefault = new CreateBotRuleRequest("Always run Release tests before committing");
        Assert.Null(ruleDefault.TriggerPhrase);
        Assert.Equal(BotRuleSource.Manual, ruleDefault.Source);
        Assert.False(ruleDefault.Pinned);
        RoundTripAssert(ruleDefault);

        var ruleFromMinimalJson = JsonSerializer.Deserialize<CreateBotRuleRequest>(
            """{"ruleText":"Never push directly to main"}""", JsonOptions)!;
        Assert.Equal(new CreateBotRuleRequest("Never push directly to main", null, BotRuleSource.Manual, false), ruleFromMinimalJson);

        var ruleExplicit = new CreateBotRuleRequest(
            "Always summarize verification commands",
            TriggerPhrase: "always",
            Source: BotRuleSource.AutoCaptured,
            Pinned: true);
        string ruleJson = JsonSerializer.Serialize(ruleExplicit, JsonOptions);
        Assert.Contains("\"source\":\"autoCaptured\"", ruleJson, StringComparison.Ordinal);
        RoundTripAssert(ruleExplicit);

        var routineDefault = new CreateRoutineRequest(
            "Nightly audit",
            "Run contract verification",
            RoutineTriggerKind.Cron,
            "0 3 * * *",
            "Run dotnet test in Release");
        Assert.True(routineDefault.AutoLearnSkills);
        Assert.True(routineDefault.Enabled);
        RoundTripAssert(routineDefault);

        var routineFromMinimalJson = JsonSerializer.Deserialize<CreateRoutineRequest>(
            """{"name":"Idle check","description":"Check stale items","triggerKind":"idle","scheduleExpression":null,"instructionMarkdown":"Inspect inbox"}""",
            JsonOptions)!;
        Assert.True(routineFromMinimalJson.AutoLearnSkills);
        Assert.True(routineFromMinimalJson.Enabled);
        Assert.Equal(RoutineTriggerKind.Idle, routineFromMinimalJson.TriggerKind);

        var routineExplicit = new CreateRoutineRequest(
            "Worker wrap-up",
            "Summarize worker output",
            RoutineTriggerKind.OnWorkerComplete,
            null,
            "Post concise digest",
            AutoLearnSkills: false,
            Enabled: false);
        RoundTripAssert(routineExplicit);

        var skillDefault = new SaveLearnedSkillRequest(
            "contract-testing",
            "Contract Testing",
            "Verify JSON round-trips and defaults",
            "# Skill\nTest every DTO.");
        Assert.Null(skillDefault.SourceRoutineId);
        Assert.False(skillDefault.AutoLearned);
        Assert.True(skillDefault.Enabled);
        RoundTripAssert(skillDefault);

        var skillFromMinimalJson = JsonSerializer.Deserialize<SaveLearnedSkillRequest>(
            """{"slug":"s1","name":"S1","description":"Desc","contentMarkdown":"Body"}""",
            JsonOptions)!;
        Assert.Null(skillFromMinimalJson.SourceRoutineId);
        Assert.False(skillFromMinimalJson.AutoLearned);
        Assert.True(skillFromMinimalJson.Enabled);

        var skillExplicit = new SaveLearnedSkillRequest(
            "voice-cascade",
            "Voice Cascade",
            "Verify 3-tier voice fallback",
            "# Voice\nModelAudio -> BrowserStt -> HomeLabSttProxy",
            SourceRoutineId: "rt-1",
            AutoLearned: true,
            Enabled: false);
        RoundTripAssert(skillExplicit);
    }

    [Fact]
    public void BotIntelligenceSnapshots_RoundTripJson()
    {
        var projectId = ProjectId.New();

        var rule = new BotSoulRule(
            "rule-1",
            projectId,
            "sempre",
            "Always run Release tests with zero warnings",
            BotRuleSource.AutoCaptured,
            Pinned: true,
            Enabled: true,
            FixedTime,
            FixedTime.AddMinutes(2));
        RoundTripAssert(rule);

        var soul = new BotSoulSnapshot(
            projectId,
            "# Soul\nDirect and precise.",
            "# Instructions\nKeep diffs minimal.",
            [rule],
            Revision: 3,
            UpdatedAt: FixedTime.AddMinutes(2));
        var soulRt = JsonSerializer.Deserialize<BotSoulSnapshot>(
            JsonSerializer.Serialize(soul, JsonOptions), JsonOptions)!;
        Assert.Equal(soul.ProjectId, soulRt.ProjectId);
        Assert.Equal(soul.SoulMarkdown, soulRt.SoulMarkdown);
        Assert.Equal(soul.InstructionsMarkdown, soulRt.InstructionsMarkdown);
        Assert.Equal(soul.Rules, soulRt.Rules);
        Assert.Equal(soul.Revision, soulRt.Revision);
        Assert.Equal(soul.UpdatedAt, soulRt.UpdatedAt);

        var cronRoutine = new BotRoutineSummary(
            "rt-cron",
            projectId,
            "Nightly verification",
            "Verify build health",
            RoutineTriggerKind.Cron,
            "0 2 * * *",
            "Execute verification suite",
            AutoLearnSkills: true,
            Enabled: true,
            LastRunAt: FixedTime,
            LastOutcome: "passed",
            Revision: 5,
            CreatedAt: FixedTime.AddDays(-1),
            UpdatedAt: FixedTime);
        RoundTripAssert(cronRoutine);

        var manualRoutine = new BotRoutineSummary(
            "rt-manual",
            projectId,
            "On-demand triage",
            "Triage open items",
            RoutineTriggerKind.Manual,
            ScheduleExpression: null,
            InstructionMarkdown: "Review needs-you queue",
            AutoLearnSkills: false,
            Enabled: false,
            LastRunAt: null,
            LastOutcome: null,
            Revision: 1,
            CreatedAt: FixedTime,
            UpdatedAt: FixedTime);
        RoundTripAssert(manualRoutine);

        var learnedSkill = new LearnedSkillSummary(
            "sk-1",
            projectId,
            "release-gate",
            "Release Gate",
            "Checks zero-warning build",
            "# Release Gate\nUse `-c Release`.",
            SourceRoutineId: "rt-cron",
            AutoLearned: true,
            Enabled: true,
            Revision: 2,
            CreatedAt: FixedTime,
            UpdatedAt: FixedTime.AddMinutes(5));
        RoundTripAssert(learnedSkill);

        var manualSkill = learnedSkill with { SkillId = "sk-2", SourceRoutineId = null, AutoLearned = false };
        RoundTripAssert(manualSkill);
    }

    [Fact]
    public void AutoCaptureResult_EmptySingletonAndHasCapturesInvariant_HoldAcrossRoundTrips()
    {
        var projectId = ProjectId.New();

        var empty = AutoCaptureResult.Empty;
        Assert.Empty(empty.CapturedRules);
        Assert.Empty(empty.CreatedSkills);
        Assert.Empty(empty.CreatedRoutines);
        Assert.False(empty.HasCaptures);

        string emptyJson = JsonSerializer.Serialize(empty, JsonOptions);
        Assert.Contains("\"hasCaptures\":false", emptyJson, StringComparison.Ordinal);
        var emptyRt = JsonSerializer.Deserialize<AutoCaptureResult>(emptyJson, JsonOptions)!;
        Assert.False(emptyRt.HasCaptures);
        Assert.Empty(emptyRt.CapturedRules);
        Assert.Empty(emptyRt.CreatedSkills);
        Assert.Empty(emptyRt.CreatedRoutines);

        var rule = new BotSoulRule("r1", projectId, "never", "Never skip tests", BotRuleSource.AutoCaptured, false, true, FixedTime, FixedTime);
        var skill = new LearnedSkillSummary("s1", projectId, "s1", "Skill 1", "Desc", "Body", null, true, true, 1, FixedTime, FixedTime);
        var routine = new BotRoutineSummary("rt1", projectId, "R1", "Desc", RoutineTriggerKind.OnTurnComplete, null, "Instr", true, true, null, null, 1, FixedTime, FixedTime);

        var rulesOnly = new AutoCaptureResult([rule], [], []);
        var skillsOnly = new AutoCaptureResult([], [skill], []);
        var routinesOnly = new AutoCaptureResult([], [], [routine]);
        var allPopulated = new AutoCaptureResult([rule], [skill], [routine]);

        Assert.True(rulesOnly.HasCaptures);
        Assert.True(skillsOnly.HasCaptures);
        Assert.True(routinesOnly.HasCaptures);
        Assert.True(allPopulated.HasCaptures);

        string populatedJson = JsonSerializer.Serialize(allPopulated, JsonOptions);
        Assert.Contains("\"hasCaptures\":true", populatedJson, StringComparison.Ordinal);
        var populatedRt = JsonSerializer.Deserialize<AutoCaptureResult>(populatedJson, JsonOptions)!;
        Assert.True(populatedRt.HasCaptures);
        Assert.Equal(allPopulated.CapturedRules, populatedRt.CapturedRules);
        Assert.Equal(allPopulated.CreatedSkills, populatedRt.CreatedSkills);
        Assert.Equal(allPopulated.CreatedRoutines, populatedRt.CreatedRoutines);
    }

    #endregion

    #region VoiceContracts

    [Theory]
    [InlineData(VoiceInputTier.Unavailable, 0, "\"unavailable\"")]
    [InlineData(VoiceInputTier.ModelAudio, 1, "\"modelAudio\"")]
    [InlineData(VoiceInputTier.BrowserStt, 2, "\"browserStt\"")]
    [InlineData(VoiceInputTier.HomeLabSttProxy, 3, "\"homeLabSttProxy\"")]
    public void VoiceInputTier_EnforcesExplicitNumericIdsAndCamelCaseJson(
        VoiceInputTier tier,
        int expectedNumericValue,
        string expectedJson)
    {
        Assert.Equal(expectedNumericValue, (int)tier);
        string json = JsonSerializer.Serialize(tier, JsonOptions);
        Assert.Equal(expectedJson, json);
        Assert.Equal(tier, JsonSerializer.Deserialize<VoiceInputTier>(json, JsonOptions));
    }

    [Fact]
    public void VoiceInputTier_EnforcesDefaultUnavailablePriorityOrder_AndRejectsIntegerJson()
    {
        Assert.Equal(4, Enum.GetValues<VoiceInputTier>().Length);
        Assert.Equal(VoiceInputTier.Unavailable, default(VoiceInputTier));
        Assert.True((int)VoiceInputTier.ModelAudio < (int)VoiceInputTier.BrowserStt);
        Assert.True((int)VoiceInputTier.BrowserStt < (int)VoiceInputTier.HomeLabSttProxy);

        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<VoiceInputTier>("1", JsonOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<VoiceInputTier>("\"tier1\"", JsonOptions));
    }

    [Fact]
    public void VoiceContracts_RoundTripJson_WithPopulatedAndNullableFields()
    {
        var capable = new VoiceCapabilitiesDto(
            ModelSupportsAudio: true,
            ActiveProviderId: "google",
            ActiveModelId: "gemini-2.5-pro",
            HomeLabProxyConfigured: true,
            HomeLabProxyModel: "whisper-large-v3-turbo",
            MaxAudioBytes: 25 * 1024 * 1024,
            SupportedMediaTypes: ["audio/webm", "audio/ogg", "audio/wav"],
            RecommendedTier: VoiceInputTier.ModelAudio);

        string capableJson = JsonSerializer.Serialize(capable, JsonOptions);
        Assert.Contains("\"recommendedTier\":\"modelAudio\"", capableJson, StringComparison.Ordinal);
        var capableRt = JsonSerializer.Deserialize<VoiceCapabilitiesDto>(capableJson, JsonOptions)!;
        Assert.Equal(capable.ModelSupportsAudio, capableRt.ModelSupportsAudio);
        Assert.Equal(capable.ActiveProviderId, capableRt.ActiveProviderId);
        Assert.Equal(capable.ActiveModelId, capableRt.ActiveModelId);
        Assert.Equal(capable.HomeLabProxyConfigured, capableRt.HomeLabProxyConfigured);
        Assert.Equal(capable.HomeLabProxyModel, capableRt.HomeLabProxyModel);
        Assert.Equal(capable.MaxAudioBytes, capableRt.MaxAudioBytes);
        Assert.Equal(capable.SupportedMediaTypes, capableRt.SupportedMediaTypes);
        Assert.Equal(capable.RecommendedTier, capableRt.RecommendedTier);

        var unavailable = new VoiceCapabilitiesDto(
            ModelSupportsAudio: false,
            ActiveProviderId: null,
            ActiveModelId: null,
            HomeLabProxyConfigured: false,
            HomeLabProxyModel: null,
            MaxAudioBytes: 0,
            SupportedMediaTypes: [],
            RecommendedTier: VoiceInputTier.Unavailable);
        var unavailableRt = JsonSerializer.Deserialize<VoiceCapabilitiesDto>(
            JsonSerializer.Serialize(unavailable, JsonOptions), JsonOptions)!;
        Assert.Equal(VoiceInputTier.Unavailable, unavailableRt.RecommendedTier);
        Assert.Empty(unavailableRt.SupportedMediaTypes);
        Assert.Null(unavailableRt.ActiveProviderId);
        Assert.Null(unavailableRt.ActiveModelId);
        Assert.Null(unavailableRt.HomeLabProxyModel);

        RoundTripAssert(new VoiceSnippetDto(
            "snip-1", "clip.webm", "audio/webm", 48_120, 4.75, "/api/voice/snippets/snip-1", FixedTime));
        RoundTripAssert(new VoiceSnippetDto(
            "snip-2", "clip.ogg", "audio/ogg", 12_000, null, "/api/voice/snippets/snip-2", FixedTime));

        RoundTripAssert(new VoiceTranscribeResultDto("Deploy to staging", "en", "homelab-proxy", 312));
        RoundTripAssert(new VoiceTranscribeResultDto("Oi Noe", null, "browser-stt", 0));

        RoundTripAssert(new VoiceProxyStatusDto(true, true, "http://whisper.lan:8000", "whisper-large-v3", 42, null));
        RoundTripAssert(new VoiceProxyStatusDto(true, false, "http://whisper.lan:8000", "whisper-large-v3", null, "Connection refused"));
        RoundTripAssert(new VoiceProxyStatusDto(false, false, null, null, null, null));
    }

    #endregion

    #region TeamSubscriptionContracts

    [Theory]
    [InlineData(TeamSubscriptionKind.ApiKey, "\"apiKey\"")]
    [InlineData(TeamSubscriptionKind.OpenAiCompatibleEndpoint, "\"openAiCompatibleEndpoint\"")]
    [InlineData(TeamSubscriptionKind.CodexCli, "\"codexCli\"")]
    [InlineData(TeamSubscriptionKind.ClaudeCodeCli, "\"claudeCodeCli\"")]
    public void TeamSubscriptionKind_RoundTripsCamelCaseJson(TeamSubscriptionKind kind, string expectedJson)
    {
        string json = JsonSerializer.Serialize(kind, JsonOptions);
        Assert.Equal(expectedJson, json);
        Assert.Equal(kind, JsonSerializer.Deserialize<TeamSubscriptionKind>(json, JsonOptions));
    }

    [Fact]
    public void TeamSubscriptionKind_HasExactMemberCount_AndRejectsIntegerJson()
    {
        Assert.Equal(6, Enum.GetValues<TeamSubscriptionKind>().Length);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<TeamSubscriptionKind>("0", JsonOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<TeamSubscriptionKind>("\"oauth\"", JsonOptions));
    }

    [Fact]
    public void TeamSubscriptionRequests_ExposeExpectedDefaults_AndRoundTripJson()
    {
        var createTeamDefault = new CreateTeamRequest("Platform");
        Assert.Null(createTeamDefault.DefaultProviderKey);
        Assert.Null(createTeamDefault.DefaultModelId);
        RoundTripAssert(createTeamDefault);
        RoundTripAssert(new CreateTeamRequest("Platform", "anthropic", "claude-sonnet-4"));

        var upsertDefault = new UpsertTeamSubscriptionRequest(
            "openai", "openai", "OpenAI Prod", TeamSubscriptionKind.ApiKey);
        Assert.Null(upsertDefault.SecretCredential);
        Assert.Null(upsertDefault.ApiBaseUrl);
        Assert.Null(upsertDefault.DefaultModelId);
        Assert.Null(upsertDefault.EnabledModelIds);
        Assert.True(upsertDefault.Enabled);
        RoundTripUpsertSubscriptionAssert(upsertDefault);

        var upsertFromMinimalJson = JsonSerializer.Deserialize<UpsertTeamSubscriptionRequest>(
            """{"providerKey":"local","providerType":"openai-compat","displayName":"HomeLab","kind":"openAiCompatibleEndpoint"}""",
            JsonOptions)!;
        Assert.True(upsertFromMinimalJson.Enabled);
        Assert.Null(upsertFromMinimalJson.SecretCredential);
        Assert.Null(upsertFromMinimalJson.EnabledModelIds);
        Assert.Equal(TeamSubscriptionKind.OpenAiCompatibleEndpoint, upsertFromMinimalJson.Kind);

        var upsertExplicit = new UpsertTeamSubscriptionRequest(
            ProviderKey: "homelab",
            ProviderType: "openai-compatible",
            DisplayName: "HomeLab vLLM",
            Kind: TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            SecretCredential: "sk-test-redacted",
            ApiBaseUrl: "http://vllm.lan:8000/v1",
            DefaultModelId: "qwen-2.5-coder-32b",
            EnabledModelIds: ["qwen-2.5-coder-32b", "deepseek-v4.1-flash"],
            Enabled: false);
        RoundTripUpsertSubscriptionAssert(upsertExplicit);

        var defaultsEmpty = new UpdateTeamModelDefaultsRequest();
        Assert.Null(defaultsEmpty.DefaultProviderKey);
        Assert.Null(defaultsEmpty.DefaultModelId);
        Assert.Null(defaultsEmpty.DefaultCodingModelId);
        Assert.Null(defaultsEmpty.DefaultCompactionModelId);
        RoundTripAssert(defaultsEmpty);

        var defaultsFull = new UpdateTeamModelDefaultsRequest(
            DefaultProviderKey: "anthropic",
            DefaultModelId: "claude-opus-4",
            DefaultCodingModelId: "claude-sonnet-4",
            DefaultCompactionModelId: "claude-haiku-4");
        RoundTripAssert(defaultsFull);
    }

    [Fact]
    public void TeamSubscriptionDtos_RoundTripJson_AndPreserveDefaultsAndCredentialMaskingInvariant()
    {
        var teamId = WorkspaceId.New();

        foreach (var role in Enum.GetValues<WorkspaceRole>())
        {
            var summary = new TeamSummaryDto(
                teamId, "Core Team", role, MemberCount: 4, ProjectCount: 3, SubscriptionCount: 2,
                DefaultProviderKey: "openai", DefaultModelId: "gpt-5", IsCurrent: role == WorkspaceRole.Owner);
            RoundTripAssert(summary);
        }

        RoundTripAssert(new TeamSummaryDto(teamId, "Minimal", WorkspaceRole.Viewer, 1, 0, 0, null, null, false));

        var modelDefault = new TeamModelOptionDto(
            "google", "gemini-2.5-pro", "Gemini 2.5 Pro", Enabled: true, IsDefault: true, SupportsAudioInput: true);
        Assert.False(modelDefault.IsCodingDefault);
        Assert.False(modelDefault.IsCompactionDefault);
        RoundTripAssert(modelDefault);

        var modelFromMinimalJson = JsonSerializer.Deserialize<TeamModelOptionDto>(
            """{"providerKey":"google","modelId":"gemini-2.5-flash","displayName":"Gemini 2.5 Flash","enabled":true,"isDefault":false,"supportsAudioInput":true}""",
            JsonOptions)!;
        Assert.False(modelFromMinimalJson.IsCodingDefault);
        Assert.False(modelFromMinimalJson.IsCompactionDefault);

        var codingModel = new TeamModelOptionDto(
            "anthropic", "claude-sonnet-4", "Claude Sonnet 4", Enabled: true, IsDefault: false,
            SupportsAudioInput: false, IsCodingDefault: true, IsCompactionDefault: false);
        var compactionModel = new TeamModelOptionDto(
            "anthropic", "claude-haiku-4", "Claude Haiku 4", Enabled: true, IsDefault: false,
            SupportsAudioInput: false, IsCodingDefault: false, IsCompactionDefault: true);
        RoundTripAssert(codingModel);
        RoundTripAssert(compactionModel);

        var subscription = new TeamSubscriptionSummaryDto(
            SubscriptionId: "sub-1",
            TeamId: teamId,
            ProviderKey: "anthropic",
            ProviderType: "anthropic",
            DisplayName: "Anthropic Team",
            Kind: TeamSubscriptionKind.ApiKey,
            ApiBaseUrl: null,
            DefaultModelId: "claude-sonnet-4",
            HasCredential: true,
            MaskedHint: "sk-ant-...9f2a",
            Enabled: true,
            Models: [codingModel, compactionModel],
            Revision: 6,
            CreatedAt: FixedTime.AddDays(-2),
            UpdatedAt: FixedTime);

        var cliSubscription = new TeamSubscriptionSummaryDto(
            SubscriptionId: "sub-2",
            TeamId: teamId,
            ProviderKey: "codex",
            ProviderType: "codex-cli",
            DisplayName: "Codex CLI",
            Kind: TeamSubscriptionKind.CodexCli,
            ApiBaseUrl: null,
            DefaultModelId: null,
            HasCredential: false,
            MaskedHint: null,
            Enabled: true,
            Models: [],
            Revision: 1,
            CreatedAt: FixedTime,
            UpdatedAt: FixedTime);

        var catalog = new TeamModelCatalogSnapshot(
            TeamId: teamId,
            TeamName: "Core Team",
            DefaultProviderKey: "google",
            DefaultModelId: "gemini-2.5-pro",
            DefaultCodingModelId: "claude-sonnet-4",
            DefaultCompactionModelId: "claude-haiku-4",
            Subscriptions: [subscription, cliSubscription],
            EnabledModels: [modelDefault, codingModel, compactionModel],
            Revision: 11);

        string catalogJson = JsonSerializer.Serialize(catalog, JsonOptions);
        var catalogRt = JsonSerializer.Deserialize<TeamModelCatalogSnapshot>(catalogJson, JsonOptions)!;
        Assert.Equal(catalog.TeamId, catalogRt.TeamId);
        Assert.Equal(catalog.TeamName, catalogRt.TeamName);
        Assert.Equal(catalog.DefaultProviderKey, catalogRt.DefaultProviderKey);
        Assert.Equal(catalog.DefaultModelId, catalogRt.DefaultModelId);
        Assert.Equal(catalog.DefaultCodingModelId, catalogRt.DefaultCodingModelId);
        Assert.Equal(catalog.DefaultCompactionModelId, catalogRt.DefaultCompactionModelId);
        Assert.Equal(catalog.EnabledModels, catalogRt.EnabledModels);
        Assert.Equal(catalog.Revision, catalogRt.Revision);
        Assert.Equal(2, catalogRt.Subscriptions.Count);
        AssertSubscriptionEqual(subscription, catalogRt.Subscriptions[0]);
        AssertSubscriptionEqual(cliSubscription, catalogRt.Subscriptions[1]);

        // Summary DTO must expose masked hint / presence bit, never raw secret credentials.
        Assert.Null(typeof(TeamSubscriptionSummaryDto).GetProperty(nameof(UpsertTeamSubscriptionRequest.SecretCredential)));
        Assert.NotNull(typeof(TeamSubscriptionSummaryDto).GetProperty(nameof(TeamSubscriptionSummaryDto.HasCredential)));
        Assert.NotNull(typeof(TeamSubscriptionSummaryDto).GetProperty(nameof(TeamSubscriptionSummaryDto.MaskedHint)));
    }

    #endregion

    #region Cross-Cutting Wave 0 Invariants

    [Fact]
    public void AllWave0ContractTypes_AreSealedPublicUiContracts_AndRespectStrictJsonConventions()
    {
        Type[] recordTypes =
        [
            // WorkboardContracts
            typeof(ProjectRepoSummary),
            typeof(WorkItemSummary),
            typeof(WorkboardSnapshot),
            typeof(ProjectBotDigest),
            typeof(AttachProjectRepoRequest),
            typeof(CreateWorkItemRequest),
            typeof(UpdateWorkItemRequest),
            // BotIntelligenceContracts
            typeof(BotSoulRule),
            typeof(BotSoulSnapshot),
            typeof(BotRoutineSummary),
            typeof(LearnedSkillSummary),
            typeof(AutoCaptureResult),
            typeof(UpdateBotSoulRequest),
            typeof(CreateBotRuleRequest),
            typeof(CreateRoutineRequest),
            typeof(SaveLearnedSkillRequest),
            // VoiceContracts
            typeof(VoiceCapabilitiesDto),
            typeof(VoiceSnippetDto),
            typeof(VoiceTranscribeResultDto),
            typeof(VoiceProxyStatusDto),
            // TeamSubscriptionContracts
            typeof(TeamSummaryDto),
            typeof(TeamModelOptionDto),
            typeof(TeamSubscriptionSummaryDto),
            typeof(TeamModelCatalogSnapshot),
            typeof(CreateTeamRequest),
            typeof(UpsertTeamSubscriptionRequest),
            typeof(UpdateTeamModelDefaultsRequest)
        ];

        Assert.All(recordTypes, type =>
        {
            Assert.True(type.IsPublic, $"{type.Name} must be public.");
            Assert.True(type.IsSealed, $"{type.Name} must be sealed.");
            Assert.Equal("Noe.Contracts.Ui", type.Namespace);
        });

        // NoeJsonConventions disallows duplicate JSON keys.
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<CreateTeamRequest>(
            """{"name":"a","name":"b"}""", JsonOptions));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<VoiceTranscribeResultDto>(
            """{"text":"hi","text":"bye","detectedLanguage":null,"source":"browser-stt","elapsedMs":1}""", JsonOptions));

        // Canonicalization is deterministic and idempotent for Wave 0 snapshots.
        string raw = JsonSerializer.Serialize(
            new VoiceProxyStatusDto(true, true, "http://proxy.local", "whisper-v3", 15, null), JsonOptions);
        string canonical = NoeJsonConventions.Canonicalize(raw);
        Assert.Equal(canonical, NoeJsonConventions.Canonicalize(canonical));
        Assert.Equal(
            JsonSerializer.Deserialize<VoiceProxyStatusDto>(raw, JsonOptions),
            JsonSerializer.Deserialize<VoiceProxyStatusDto>(canonical, JsonOptions));
    }

    #endregion

    private static void RoundTripAssert<T>(T value)
    {
        string json = JsonSerializer.Serialize(value, JsonOptions);
        var roundTripped = JsonSerializer.Deserialize<T>(json, JsonOptions);
        Assert.Equal(value, roundTripped);
    }

    private static void RoundTripCreateWorkItemAssert(CreateWorkItemRequest expected)
    {
        string json = JsonSerializer.Serialize(expected, JsonOptions);
        var actual = JsonSerializer.Deserialize<CreateWorkItemRequest>(json, JsonOptions)!;
        Assert.Equal(expected.Title, actual.Title);
        Assert.Equal(expected.Goal, actual.Goal);
        Assert.Equal(expected.TargetRepoAliases, actual.TargetRepoAliases);
        Assert.Equal(expected.DependsOnWorkItemIds, actual.DependsOnWorkItemIds);
        Assert.Equal(expected.AutoSpawn, actual.AutoSpawn);
        Assert.Equal(expected.RequiresApproval, actual.RequiresApproval);
        Assert.Equal(expected.ApprovalReason, actual.ApprovalReason);
        Assert.Equal(expected.MissionId, actual.MissionId);
        Assert.Equal(expected.MissionTitle, actual.MissionTitle);
        Assert.Equal(expected.StepOrder, actual.StepOrder);
    }

    private static void RoundTripUpdateWorkItemAssert(UpdateWorkItemRequest expected)
    {
        string json = JsonSerializer.Serialize(expected, JsonOptions);
        var actual = JsonSerializer.Deserialize<UpdateWorkItemRequest>(json, JsonOptions)!;
        Assert.Equal(expected.Status, actual.Status);
        Assert.Equal(expected.Title, actual.Title);
        Assert.Equal(expected.Goal, actual.Goal);
        Assert.Equal(expected.TargetRepoAliases, actual.TargetRepoAliases);
        Assert.Equal(expected.WorkerThreadId, actual.WorkerThreadId);
        Assert.Equal(expected.TaskFolderId, actual.TaskFolderId);
        Assert.Equal(expected.ProofSummary, actual.ProofSummary);
        Assert.Equal(expected.ExpectedRevision, actual.ExpectedRevision);
        Assert.Equal(expected.LiveStatusLine, actual.LiveStatusLine);
    }

    private static void AssertWorkItemEqual(WorkItemSummary expected, WorkItemSummary actual)
    {
        Assert.Equal(expected.WorkItemId, actual.WorkItemId);
        Assert.Equal(expected.ProjectId, actual.ProjectId);
        Assert.Equal(expected.Title, actual.Title);
        Assert.Equal(expected.Goal, actual.Goal);
        Assert.Equal(expected.Status, actual.Status);
        Assert.Equal(expected.TargetRepoAliases, actual.TargetRepoAliases);
        Assert.Equal(expected.DependsOnWorkItemIds, actual.DependsOnWorkItemIds);
        Assert.Equal(expected.WorkerThreadId, actual.WorkerThreadId);
        Assert.Equal(expected.TaskFolderId, actual.TaskFolderId);
        Assert.Equal(expected.RequiresApproval, actual.RequiresApproval);
        Assert.Equal(expected.ApprovalReason, actual.ApprovalReason);
        Assert.Equal(expected.ProofSummary, actual.ProofSummary);
        Assert.Equal(expected.Revision, actual.Revision);
        Assert.Equal(expected.CreatedAt, actual.CreatedAt);
        Assert.Equal(expected.UpdatedAt, actual.UpdatedAt);
        Assert.Equal(expected.MissionId, actual.MissionId);
        Assert.Equal(expected.MissionTitle, actual.MissionTitle);
        Assert.Equal(expected.StepOrder, actual.StepOrder);
        Assert.Equal(expected.LiveStatusLine, actual.LiveStatusLine);
        Assert.Equal(expected.LastHeartbeatAt, actual.LastHeartbeatAt);
    }

    private static void RoundTripUpsertSubscriptionAssert(UpsertTeamSubscriptionRequest expected)
    {
        string json = JsonSerializer.Serialize(expected, JsonOptions);
        var actual = JsonSerializer.Deserialize<UpsertTeamSubscriptionRequest>(json, JsonOptions)!;
        Assert.Equal(expected.ProviderKey, actual.ProviderKey);
        Assert.Equal(expected.ProviderType, actual.ProviderType);
        Assert.Equal(expected.DisplayName, actual.DisplayName);
        Assert.Equal(expected.Kind, actual.Kind);
        Assert.Equal(expected.SecretCredential, actual.SecretCredential);
        Assert.Equal(expected.ApiBaseUrl, actual.ApiBaseUrl);
        Assert.Equal(expected.DefaultModelId, actual.DefaultModelId);
        Assert.Equal(expected.EnabledModelIds, actual.EnabledModelIds);
        Assert.Equal(expected.Enabled, actual.Enabled);
    }

    private static void AssertSubscriptionEqual(TeamSubscriptionSummaryDto expected, TeamSubscriptionSummaryDto actual)
    {
        Assert.Equal(expected.SubscriptionId, actual.SubscriptionId);
        Assert.Equal(expected.TeamId, actual.TeamId);
        Assert.Equal(expected.ProviderKey, actual.ProviderKey);
        Assert.Equal(expected.ProviderType, actual.ProviderType);
        Assert.Equal(expected.DisplayName, actual.DisplayName);
        Assert.Equal(expected.Kind, actual.Kind);
        Assert.Equal(expected.ApiBaseUrl, actual.ApiBaseUrl);
        Assert.Equal(expected.DefaultModelId, actual.DefaultModelId);
        Assert.Equal(expected.HasCredential, actual.HasCredential);
        Assert.Equal(expected.MaskedHint, actual.MaskedHint);
        Assert.Equal(expected.Enabled, actual.Enabled);
        Assert.Equal(expected.Models, actual.Models);
        Assert.Equal(expected.Revision, actual.Revision);
        Assert.Equal(expected.CreatedAt, actual.CreatedAt);
        Assert.Equal(expected.UpdatedAt, actual.UpdatedAt);
    }
}
