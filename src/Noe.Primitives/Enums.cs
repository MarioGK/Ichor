namespace Noe.Primitives;

public enum NodeRole { Anchor, Desktop, Worker, Sandbox }
public enum AuthorityMode { AnchorAuthoritative, Quorum }
public enum ConsistencyClass { Local, RebuildableCache, ImmutableAppend, Lww, CausalSet, VersionCas, AuthoritativeSerialized }
public enum PeerTrustLevel { TrustedAdmin, Worker, Sandbox }
public enum WorkspaceRole { Owner, Collaborator, Viewer }

public enum ThreadKind { Bot, Specialist, Subagent, Side, Fork }
public enum ThreadStatus { Working, Waiting, Failed, Idle }
public enum ThreadVisibility { Active, Settled, Archived }
public enum RunStatus { Queued, Running, Completed, Failed, Interrupted, Cancelled }
public enum DeliveryMode { Steer, Interrupt, Queue }
public enum EffectState { Planned, Dispatched, Confirmed, Failed, OutcomeUnknown }
public enum QueueStatus { Ready, Leased, Completed, Dead, Cancelled }
public enum QueueLane { Control, Turns, Titles, Housekeeping, Default }
public enum TransferState
{
    Requested, SourceFrozen, PackageDurable, DestinationPrepared, OwnershipCommitted,
    DestinationActivated, SourceRetired, RolledBack, Failed
}

public enum EventRouting { React, Context, Ignore }
public enum SecretScope { Global, Project, Provider, Mcp, Webhook }
public enum SandboxPoolType { Default, Vm, Performance }
public enum SnapshotMode { Filesystem, Full }
public enum SandboxState
{
    Provisioning, Running, Stopping, Stopped, Starting, Restarting, Updating,
    Sleeping, Waking, Draining, Failed, Deleting, Deleted
}

public enum GuestReadinessStage { Unknown, ProcessAlive, Authenticated, StateSynchronized, ExecutionReady }
public enum PatchMode { Outer, Inner, Replace, Prepend, Append, Before, After, Remove }
public enum FindingSeverity { Critical, High, Medium, Low }
public enum FindingTriage { Open, Resolved, Irrelevant }
public enum FaultKind { Work, Check, Environment }
public enum VerificationState { Pending, Verified, Failed, Superseded, Invalidated }
public enum NeedsYouKind { Decision, Approval, Secret, OAuth, Takeover, Error, Policy, LearningProposal }
public enum NeedsYouState { Open, Claimed, Answered, Dismissed, Expired }
