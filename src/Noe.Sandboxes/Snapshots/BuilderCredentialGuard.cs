using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Security guard enforcing credential-free builder mode (Astra H11, §10.8, S05).
/// Fails closed if any secret, mesh setup key, bootstrap token, vault key, or provider API key
/// is supplied in a builder request, template settings, or child hygiene environment.
/// </summary>
public static class BuilderCredentialGuard
{
    public const string BuilderModeEnvKey = "NOE_BUILDER_MODE";
    public const string BuilderModeEnabledValue = "1";
    public const string RoleEnvKey = "NOE_ROLE";
    public const string MeshEnrollmentMetaKey = "noe_mesh_enrollment";
    public const string MeshEnrollmentDisabledValue = "disabled";

    private static readonly HashSet<string> ExactForbiddenEnvVars = new(StringComparer.OrdinalIgnoreCase)
    {
        // NetBird / mesh enrollment & identity
        "NB_SETUP_KEY",
        "NETBIRD_SETUP_KEY",
        "NETBIRD_MANAGEMENT_URL",
        "NETBIRD_ADMIN_URL",
        "NETBIRD_API_TOKEN",
        "NB_ADMIN_TOKEN",
        "NB_CONFIG",
        "NB_PRIVATE_KEY",
        "NETBIRD_CONFIG",

        // Noe bootstrap, vault, mesh & peer secrets
        "NOE_BOOTSTRAP_TOKEN",
        "NOE_VAULT_KEY",
        "NOE_VAULT_PASSWORD",
        "NOE_JOIN_TOKEN",
        "NOE_PEER_KEY",
        "NOE_MESH_KEY",
        "NOE_INSTANCE_TOKEN",
        "NOE_ENROLL_MESH",
        "NOE_MESH_ENROLL",

        // Sandbox provider secrets
        "AGENT37_API_KEY",
        "AGENT37_TOKEN",
        "AGENT37_WEBHOOK_SECRET",

        // Model / harness provider keys
        "ANTHROPIC_API_KEY",
        "CLAUDE_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "OPENROUTER_API_KEY",
        "XAI_API_KEY",
        "GROQ_API_KEY",
        "MISTRAL_API_KEY",

        // VCS / cloud / registry / SSH credentials
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GITHUB_PAT",
        "GIT_ASKPASS",
        "GIT_CREDENTIALS",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AZURE_CLIENT_SECRET",
        "GCP_SERVICE_ACCOUNT_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "NPM_TOKEN",
        "NUGET_API_KEY",
        "DOCKER_AUTH_CONFIG",
        "SSH_PRIVATE_KEY",
        "SSH_AUTH_SOCK"
    };

    private static readonly string[] ForbiddenEnvSuffixes =
    [
        "_API_KEY",
        "_SECRET",
        "_SECRET_KEY",
        "_PRIVATE_KEY",
        "_ACCESS_TOKEN",
        "_REFRESH_TOKEN",
        "_AUTH_TOKEN",
        "_SETUP_KEY",
        "_VAULT_KEY",
        "_BOOTSTRAP_TOKEN",
        "_PASSWORD",
        "_CREDENTIAL",
        "_CREDENTIALS",
        "_PAT",
        "_TOKEN"
    ];

    private static readonly string[] ForbiddenEnvPrefixes =
    [
        "NB_",
        "NETBIRD_"
    ];

    private static readonly string[] SettingEnvPrefixes =
    [
        "builder_env.",
        "builder_env:",
        "env.",
        "env:"
    ];

    /// <summary>
    /// Returns true if <paramref name="envVarName"/> is a forbidden credential, token, or mesh enrollment key.
    /// </summary>
    public static bool IsForbiddenEnvVar(string? envVarName)
    {
        if (string.IsNullOrWhiteSpace(envVarName))
            return false;

        string normalized = NormalizeSettingKey(envVarName);

        if (ExactForbiddenEnvVars.Contains(normalized))
            return true;

        foreach (string prefix in ForbiddenEnvPrefixes)
        {
            if (normalized.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return true;
        }

        foreach (string suffix in ForbiddenEnvSuffixes)
        {
            if (normalized.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
                return true;
        }

        return false;
    }

    /// <summary>
    /// Validates a <see cref="SnapshotBuildRequest"/> and optional builder environment dictionary,
    /// failing closed on any forbidden credential, mesh enrollment flag, or <see cref="SnapshotMode.Full"/> request.
    /// </summary>
    public static NoeResult<bool> ValidateBuildRequest(
        SnapshotBuildRequest request,
        IReadOnlyDictionary<string, string>? builderEnvironment = null)
    {
        ArgumentNullException.ThrowIfNull(request);

        if (string.IsNullOrWhiteSpace(request.PoolName))
            return NoeResult<bool>.Failure(NoeErrorCode.ValidationFailed, "PoolName is required.");

        if (request.Stamp is null)
            return NoeResult<bool>.Failure(NoeErrorCode.ValidationFailed, "SnapshotStamp is required.");

        NoeResult<SnapshotStamp> stampValidation = request.Stamp.Validate();
        if (!stampValidation.IsSuccess)
            return NoeResult<bool>.Failure(stampValidation.Error);

        if (request.Mode != SnapshotMode.Filesystem)
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Golden base snapshots require SnapshotMode.Filesystem; SnapshotMode.{request.Mode} is prohibited so memory, PID, and socket state are never captured.");
        }

        NoeResult<bool> settingsResult = ValidateTemplateSettings(request.Stamp.TemplateSettings);
        if (!settingsResult.IsSuccess)
            return settingsResult;

        NoeResult<bool> envResult = ValidateBuilderEnvironment(builderEnvironment);
        if (!envResult.IsSuccess)
            return envResult;

        return NoeResult<bool>.Success(true);
    }

    /// <summary>
    /// Validates <see cref="SnapshotStamp.TemplateSettings"/> for forbidden environment variables or mesh enrollment toggles.
    /// </summary>
    public static NoeResult<bool> ValidateTemplateSettings(IReadOnlyDictionary<string, string>? templateSettings)
    {
        if (templateSettings is null || templateSettings.Count == 0)
            return NoeResult<bool>.Success(true);

        foreach ((string rawKey, string value) in templateSettings)
        {
            if (string.IsNullOrWhiteSpace(rawKey))
                continue;

            bool isEnvPrefixed = HasSettingEnvPrefix(rawKey);
            string key = NormalizeSettingKey(rawKey);
            NoeResult<bool> entryResult = ValidateSingleEntry(rawKey, key, value, source: "SnapshotBuildRequest.Stamp.TemplateSettings", requireValidEnvVarName: isEnvPrefixed);
            if (!entryResult.IsSuccess)
                return entryResult;
        }

        return NoeResult<bool>.Success(true);
    }

    /// <summary>
    /// Validates an explicit builder environment map for forbidden credential, mesh, or Agent 37 reserved keys.
    /// </summary>
    public static NoeResult<bool> ValidateBuilderEnvironment(IReadOnlyDictionary<string, string>? environment)
    {
        if (environment is null || environment.Count == 0)
            return NoeResult<bool>.Success(true);

        foreach ((string rawKey, string value) in environment)
        {
            if (string.IsNullOrWhiteSpace(rawKey))
                return NoeResult<bool>.Failure(NoeErrorCode.ValidationFailed, "Builder environment variable name cannot be empty.");

            string key = NormalizeSettingKey(rawKey);
            NoeResult<bool> entryResult = ValidateSingleEntry(rawKey, key, value, source: "builder environment", requireValidEnvVarName: true);
            if (!entryResult.IsSuccess)
                return entryResult;
        }

        return NoeResult<bool>.Success(true);
    }

    /// <summary>
    /// Builds the validated, allowlisted builder environment dictionary to transmit in Agent 37's
    /// <c>env</c> field (always including <c>NOE_BUILDER_MODE=1</c> and <c>NOE_ROLE=builder</c>, T19-M12).
    /// Fails closed on any forbidden credential, mesh, or reserved env var.
    /// </summary>
    public static NoeResult<IReadOnlyDictionary<string, string>> BuildValidatedBuilderEnvironment(
        SnapshotBuildRequest request,
        IReadOnlyDictionary<string, string>? defaultBuilderEnvironment,
        IReadOnlyDictionary<string, string>? perBuildEnvironment)
    {
        ArgumentNullException.ThrowIfNull(request);

        NoeResult<bool> defaultValidation = ValidateBuilderEnvironment(defaultBuilderEnvironment);
        if (!defaultValidation.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>>.Failure(defaultValidation.Error);

        NoeResult<bool> perBuildValidation = ValidateBuilderEnvironment(perBuildEnvironment);
        if (!perBuildValidation.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>>.Failure(perBuildValidation.Error);

        NoeResult<bool> settingsValidation = ValidateTemplateSettings(request.Stamp.TemplateSettings);
        if (!settingsValidation.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>>.Failure(settingsValidation.Error);

        var env = new Dictionary<string, string>(StringComparer.Ordinal);

        if (request.Stamp.TemplateSettings is not null)
        {
            foreach ((string rawKey, string value) in request.Stamp.TemplateSettings)
            {
                if (!HasSettingEnvPrefix(rawKey))
                    continue;

                env[NormalizeSettingKey(rawKey)] = value;
            }
        }

        if (defaultBuilderEnvironment is not null)
        {
            foreach ((string key, string value) in defaultBuilderEnvironment)
                env[NormalizeSettingKey(key)] = value;
        }

        if (perBuildEnvironment is not null)
        {
            foreach ((string key, string value) in perBuildEnvironment)
                env[NormalizeSettingKey(key)] = value;
        }

        env[BuilderModeEnvKey] = BuilderModeEnabledValue;
        env[RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole;

        NoeResult<bool> finalValidation = ValidateBuilderEnvironment(env);
        if (!finalValidation.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>>.Failure(finalValidation.Error);

        return NoeResult<IReadOnlyDictionary<string, string>>.Success(env);
    }

    /// <summary>
    /// Extracts and strictly validates allowlisted builder environment variables from a create request's
    /// metadata and/or explicit builder environment override for transmission in Agent 37 <c>env</c> (T19-M12).
    /// Returns <c>null</c> when the request is not a builder request and supplies no builder env pass-through.
    /// </summary>
    public static NoeResult<IReadOnlyDictionary<string, string>?> ExtractValidatedBuilderEnvironment(
        IReadOnlyDictionary<string, string>? metadata,
        IReadOnlyDictionary<string, string>? explicitBuilderEnvironment = null)
    {
        NoeResult<bool> explicitValidation = ValidateBuilderEnvironment(explicitBuilderEnvironment);
        if (!explicitValidation.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(explicitValidation.Error);

        var extracted = new Dictionary<string, string>(StringComparer.Ordinal);
        bool isBuilderRequest = explicitBuilderEnvironment is { Count: > 0 };

        if (metadata is not null)
        {
            foreach ((string rawKey, string value) in metadata)
            {
                if (string.IsNullOrWhiteSpace(rawKey))
                    continue;

                if (HasSettingEnvPrefix(rawKey))
                {
                    isBuilderRequest = true;
                    string key = NormalizeSettingKey(rawKey);
                    NoeResult<bool> entry = ValidateSingleEntry(rawKey, key, value, source: "create request metadata", requireValidEnvVarName: true);
                    if (!entry.IsSuccess)
                        return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(entry.Error);

                    extracted[key] = value;
                    continue;
                }

                if (string.Equals(rawKey, BuilderModeEnvKey, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(rawKey, "noe_builder_mode", StringComparison.OrdinalIgnoreCase))
                {
                    isBuilderRequest = true;
                    NoeResult<bool> modeCheck = ValidateSingleEntry(rawKey, BuilderModeEnvKey, value, source: "create request metadata", requireValidEnvVarName: true);
                    if (!modeCheck.IsSuccess)
                        return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(modeCheck.Error);

                    extracted[BuilderModeEnvKey] = BuilderModeEnabledValue;
                    continue;
                }

                if (string.Equals(rawKey, RoleEnvKey, StringComparison.OrdinalIgnoreCase) ||
                    (string.Equals(rawKey, "noe_role", StringComparison.OrdinalIgnoreCase) &&
                     string.Equals(value?.Trim(), SnapshotPipelineOptions.DefaultBuilderRole, StringComparison.OrdinalIgnoreCase)))
                {
                    isBuilderRequest = true;
                    NoeResult<bool> roleCheck = ValidateSingleEntry(rawKey, RoleEnvKey, value, source: "create request metadata", requireValidEnvVarName: true);
                    if (!roleCheck.IsSuccess)
                        return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(roleCheck.Error);

                    extracted[RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole;
                }
            }

            if (isBuilderRequest)
            {
                // In builder mode, also reject any mesh enrollment toggle or forbidden credential hidden in metadata.
                foreach ((string rawKey, string value) in metadata)
                {
                    if (string.IsNullOrWhiteSpace(rawKey))
                        continue;

                    string key = NormalizeSettingKey(rawKey);
                    NoeResult<bool> metaCheck = ValidateSingleEntry(rawKey, key, value, source: "builder metadata", requireValidEnvVarName: false);
                    if (!metaCheck.IsSuccess)
                        return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(metaCheck.Error);
                }
            }
        }

        if (!isBuilderRequest)
            return NoeResult<IReadOnlyDictionary<string, string>?>.Success(null);

        if (explicitBuilderEnvironment is not null)
        {
            foreach ((string key, string value) in explicitBuilderEnvironment)
                extracted[NormalizeSettingKey(key)] = value;
        }

        extracted[BuilderModeEnvKey] = BuilderModeEnabledValue;
        extracted[RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole;

        NoeResult<bool> finalCheck = ValidateBuilderEnvironment(extracted);
        if (!finalCheck.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>?>.Failure(finalCheck.Error);

        return NoeResult<IReadOnlyDictionary<string, string>?>.Success(extracted);
    }

    /// <summary>
    /// Builds the sanitized, credential-free metadata dictionary attached to an ephemeral builder sandbox request.
    /// Guarantees <c>NOE_BUILDER_MODE=1</c>, <c>NOE_ROLE=builder</c>, and disabled mesh enrollment.
    /// </summary>
    public static NoeResult<IReadOnlyDictionary<string, string>> BuildSanitizedBuilderMetadata(
        SnapshotBuildRequest request,
        Sha256Digest stampDigest,
        IReadOnlyDictionary<string, string>? defaultBuilderEnvironment,
        IReadOnlyDictionary<string, string>? perBuildEnvironment,
        string? baseTemplateRef)
    {
        NoeResult<IReadOnlyDictionary<string, string>> validatedEnvResult = BuildValidatedBuilderEnvironment(
            request,
            defaultBuilderEnvironment,
            perBuildEnvironment);
        if (!validatedEnvResult.IsSuccess)
            return NoeResult<IReadOnlyDictionary<string, string>>.Failure(validatedEnvResult.Error);

        var metadata = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [BuilderModeEnvKey] = BuilderModeEnabledValue,
            [RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole,
            ["noe_builder_mode"] = BuilderModeEnabledValue,
            ["noe_role"] = SnapshotPipelineOptions.DefaultBuilderRole,
            [MeshEnrollmentMetaKey] = MeshEnrollmentDisabledValue,
            ["noe_purpose"] = "golden-snapshot-builder",
            ["noe_pool"] = request.PoolName,
            ["noe_stamp_digest"] = stampDigest.Value
        };

        if (!string.IsNullOrWhiteSpace(baseTemplateRef))
            metadata["noe_template"] = baseTemplateRef.Trim();

        foreach ((string key, string value) in validatedEnvResult.Value)
            metadata[$"env.{key}"] = value;

        return NoeResult<IReadOnlyDictionary<string, string>>.Success(metadata);
    }

    private static NoeResult<bool> ValidateSingleEntry(
        string rawKey,
        string normalizedKey,
        string? value,
        string source,
        bool requireValidEnvVarName = false)
    {
        if (IsForbiddenEnvVar(normalizedKey))
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Credential-free builder refused forbidden variable '{rawKey}' in {source} (Astra H11).");
        }

        if (requireValidEnvVarName)
        {
            try
            {
                Agent37IdValidator.ValidateEnvVarName(normalizedKey, nameof(rawKey));
            }
            catch (ArgumentException ex)
            {
                bool isReserved = ex.Message.Contains("reserved", StringComparison.OrdinalIgnoreCase);
                return NoeResult<bool>.Failure(
                    isReserved ? NoeErrorCode.PolicyDenied : NoeErrorCode.ValidationFailed,
                    $"Credential-free builder refused invalid or reserved env variable '{rawKey}' in {source}: {ex.Message}");
            }
        }

        if (string.Equals(normalizedKey, BuilderModeEnvKey, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(value?.Trim(), BuilderModeEnabledValue, StringComparison.Ordinal))
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Builder sandbox requires {BuilderModeEnvKey}=1; value '{value}' in {source} is not permitted.");
        }

        if (string.Equals(normalizedKey, RoleEnvKey, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(value?.Trim(), SnapshotPipelineOptions.DefaultBuilderRole, StringComparison.OrdinalIgnoreCase))
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Builder sandbox requires {RoleEnvKey}=builder; value '{value}' in {source} is not permitted.");
        }

        if ((string.Equals(normalizedKey, "mesh_enroll", StringComparison.OrdinalIgnoreCase) ||
             string.Equals(normalizedKey, "join_mesh", StringComparison.OrdinalIgnoreCase) ||
             string.Equals(normalizedKey, "enable_netbird", StringComparison.OrdinalIgnoreCase) ||
             string.Equals(normalizedKey, MeshEnrollmentMetaKey, StringComparison.OrdinalIgnoreCase)) &&
            IsTruthyMeshValue(value))
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Mesh enrollment is prohibited in credential-free builder mode ('{rawKey}={value}' in {source}).");
        }

        return NoeResult<bool>.Success(true);
    }

    private static bool HasSettingEnvPrefix(string key)
    {
        string trimmed = key.Trim();
        foreach (string prefix in SettingEnvPrefixes)
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return true;
        }

        return false;
    }

    private static bool IsTruthyMeshValue(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
            return false;

        string trimmed = value.Trim();
        return string.Equals(trimmed, "1", StringComparison.Ordinal) ||
               string.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(trimmed, "yes", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(trimmed, "enabled", StringComparison.OrdinalIgnoreCase);
    }

    private static string NormalizeSettingKey(string key)
    {
        string trimmed = key.Trim();
        foreach (string prefix in SettingEnvPrefixes)
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return trimmed[prefix.Length..].Trim();
        }

        return trimmed;
    }
}
