namespace Noe.Host.Config;

/// <summary>Role of this node. Every role runs the same binary (§3.1).</summary>
public enum NoeNodeRole
{
    Anchor,
    Desktop,
    Worker,
    Sandbox,
    Builder,
}

/// <summary>Authority mode (§4): Mode A has a single anchor authority, Mode B is a Raft quorum.</summary>
public enum NoeAuthorityMode
{
    /// <summary>Mode A: the anchor peer is the authority.</summary>
    Anchor,

    /// <summary>Mode B: 3 or 5 voters elect the authority.</summary>
    Quorum,
}

/// <summary>HTTP protocols offered on the private UI listener.</summary>
public enum NoeHttpProtocols
{
    Http1AndHttp2,
    Http1AndHttp2AndHttp3,
}

/// <summary>Where the TLS server certificate for HTTPS listeners comes from.</summary>
public enum NoeCertificateSource
{
    /// <summary>Kestrel's default certificate resolution (<c>Kestrel:Certificates:Default</c> or the development certificate).</summary>
    KestrelDefault,

    /// <summary>A PKCS#12 file, or a PEM certificate plus <c>key_path</c>.</summary>
    File,

    /// <summary>ACME DNS-01. Needs an <c>INoeServerCertificateProvider</c> registered by the module that implements it.</summary>
    AcmeDns01,
}

public enum NoeTheme
{
    Oled,
    Light,
}

/// <summary>SQLite <c>PRAGMA synchronous</c> level.</summary>
public enum NoeSqliteSynchronous
{
    Off,
    Normal,
    Full,
    Extra,
}

public enum NoeMeshProvider
{
    NetBird,
    Tailscale,
}

public enum NoeMeshDeployment
{
    CloudByop,
    SelfHosted,
    Direct,
}

/// <summary>Sandbox mesh transport. Decided by spike F03; never both.</summary>
public enum NoeSandboxTransport
{
    Netstack,
    NbLink,
}

public enum NoeSandboxRuntimeType
{
    Default,
    Vm,
}

public enum NoeTrustGroup
{
    Private,
    Public,
    Sensitive,
}

public enum NoeOtlpProtocol
{
    Grpc,
    HttpProtobuf,
}

public enum NoeMergeMethod
{
    Squash,
    Merge,
    Rebase,
}

/// <summary>The TOML spelling of each enum value. Kept explicit so renames never change the file format.</summary>
public static class NoeTomlNames
{
    public static readonly NoeNameMap<NoeNodeRole> NodeRole = new([
        ("anchor", NoeNodeRole.Anchor),
        ("desktop", NoeNodeRole.Desktop),
        ("worker", NoeNodeRole.Worker),
        ("sandbox", NoeNodeRole.Sandbox),
        ("builder", NoeNodeRole.Builder),
    ]);

    public static readonly NoeNameMap<NoeAuthorityMode> AuthorityMode = new([
        ("anchor", NoeAuthorityMode.Anchor),
        ("quorum", NoeAuthorityMode.Quorum),
    ]);

    public static readonly NoeNameMap<NoeHttpProtocols> HttpProtocols = new([
        ("Http1AndHttp2", NoeHttpProtocols.Http1AndHttp2),
        ("Http1AndHttp2AndHttp3", NoeHttpProtocols.Http1AndHttp2AndHttp3),
    ]);

    public static readonly NoeNameMap<NoeCertificateSource> CertificateSource = new([
        ("kestrel-default", NoeCertificateSource.KestrelDefault),
        ("file", NoeCertificateSource.File),
        ("acme-dns01", NoeCertificateSource.AcmeDns01),
    ]);

    public static readonly NoeNameMap<NoeTheme> Theme = new([
        ("oled", NoeTheme.Oled),
        ("light", NoeTheme.Light),
    ]);

    public static readonly NoeNameMap<NoeSqliteSynchronous> SqliteSynchronous = new([
        ("OFF", NoeSqliteSynchronous.Off),
        ("NORMAL", NoeSqliteSynchronous.Normal),
        ("FULL", NoeSqliteSynchronous.Full),
        ("EXTRA", NoeSqliteSynchronous.Extra),
    ]);

    public static readonly NoeNameMap<NoeMeshProvider> MeshProvider = new([
        ("netbird", NoeMeshProvider.NetBird),
        ("tailscale", NoeMeshProvider.Tailscale),
    ]);

    public static readonly NoeNameMap<NoeMeshDeployment> MeshDeployment = new([
        ("cloud-byop", NoeMeshDeployment.CloudByop),
        ("self-hosted", NoeMeshDeployment.SelfHosted),
        ("direct", NoeMeshDeployment.Direct),
    ]);

    public static readonly NoeNameMap<NoeSandboxTransport> SandboxTransport = new([
        ("netstack", NoeSandboxTransport.Netstack),
        ("nblink", NoeSandboxTransport.NbLink),
    ]);

    public static readonly NoeNameMap<NoeSandboxRuntimeType> SandboxRuntimeType = new([
        ("default", NoeSandboxRuntimeType.Default),
        ("vm", NoeSandboxRuntimeType.Vm),
    ]);

    public static readonly NoeNameMap<NoeTrustGroup> TrustGroup = new([
        ("private", NoeTrustGroup.Private),
        ("public", NoeTrustGroup.Public),
        ("sensitive", NoeTrustGroup.Sensitive),
    ]);

    public static readonly NoeNameMap<NoeOtlpProtocol> OtlpProtocol = new([
        ("grpc", NoeOtlpProtocol.Grpc),
        ("http/protobuf", NoeOtlpProtocol.HttpProtobuf),
    ]);

    public static readonly NoeNameMap<NoeMergeMethod> MergeMethod = new([
        ("squash", NoeMergeMethod.Squash),
        ("merge", NoeMergeMethod.Merge),
        ("rebase", NoeMergeMethod.Rebase),
    ]);
}

/// <summary>Two-way mapping between enum values and their exact TOML spelling (ordinal comparison).</summary>
public sealed class NoeNameMap<T>
    where T : struct, Enum
{
    private readonly Dictionary<string, T> _byName = new(StringComparer.Ordinal);
    private readonly Dictionary<T, string> _byValue = [];

    public NoeNameMap(IEnumerable<(string Name, T Value)> entries)
    {
        foreach (var (name, value) in entries)
        {
            _byName.Add(name, value);
            _byValue.Add(value, name);
        }

        Allowed = string.Join(" | ", _byName.Keys);
    }

    /// <summary>The accepted spellings, for error messages.</summary>
    public string Allowed { get; }

    public bool TryParse(string name, out T value) => _byName.TryGetValue(name, out value);

    public string Name(T value) => _byValue[value];
}
