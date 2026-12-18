using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Abstractions.Mesh;

public interface ISkillRegistry
{
    ValueTask<SkillManifest?> GetAsync(SkillId skillId, CancellationToken ct);

    /// <summary>Compare the prior digest, preserve active pins and require owner approval for privileged shadowing.</summary>
    ValueTask<NoeResult<SkillManifest>> PublishAsync(
        SkillManifest manifest, Sha256Digest? expectedDigest, RequestId? ownerApproval, CancellationToken ct);

    ValueTask<NoeResult<SkillPin>> PinAsync(SkillPin pin, CancellationToken ct);
}

public interface IMcpRegistry
{
    ValueTask<IReadOnlyList<McpServerRegistration>> ListAsync(CancellationToken ct);
    ValueTask<NoeResult<McpServerRegistration>> RegisterAsync(McpServerRegistration server, CancellationToken ct);
    ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct);
    ValueTask<NoeResult<McpOAuthGrant>> RegisterGrantAsync(McpOAuthGrant grant, CancellationToken ct);
}
