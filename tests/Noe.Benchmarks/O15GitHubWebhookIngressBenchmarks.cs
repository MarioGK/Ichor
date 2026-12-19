using System.Security.Cryptography;
using System.Text;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Noe.GitHub.Ingress;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
[Config(typeof(O15Config))]
public class O15GitHubWebhookIngressBenchmarks
{
    private sealed class O15Config : ManualConfig
    {
        public O15Config()
        {
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }
    private byte[] _prPayload = null!;
    private IReadOnlyList<byte[]> _secrets = null!;
    private byte[] _expectedMac = null!;
    private GitHubIngressOptions _options = null!;
    private string _stagingDirectory = null!;

    [GlobalSetup]
    public void Setup()
    {
        _prPayload = BuildRealisticPullRequestWebhook();
        var primary = Encoding.UTF8.GetBytes("whsec_primary_benchmark_secret_0123456789abcdef");
        var rotated = Encoding.UTF8.GetBytes("whsec_rotated_benchmark_secret_fedcba9876543210");
        _secrets = [primary, rotated];
        _expectedMac = HMACSHA256.HashData(primary, _prPayload);

        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-o15-bench-{Guid.NewGuid():N}");
        _stagingDirectory = Path.Combine(tempRoot, "staging");
        _options = new GitHubIngressOptions
        {
            PayloadDirectory = tempRoot,
            WebhookSecrets = ["whsec_primary_benchmark_secret_0123456789abcdef", "whsec_rotated_benchmark_secret_fedcba9876543210"],
            AppId = 777,
        }.Validate();
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        var root = Path.GetDirectoryName(_stagingDirectory);
        if (root is not null && Directory.Exists(root))
            Directory.Delete(root, recursive: true);
    }

    [Benchmark]
    public async ValueTask<int> ExtractFields_PullRequest10KiB_Stream()
    {
        using var stream = new MemoryStream(_prPayload, writable: false);
        var capture = await StreamingJsonFieldExtractor.ExtractAsync(
            stream,
            GitHubEventNormalizer.Plan,
            _options.MaxJsonTokenBytes,
            _options.MaxCapturedStringChars,
            CancellationToken.None).ConfigureAwait(false);
        return capture.Scalars.Count;
    }

    [Benchmark]
    public async ValueTask<int> ExtractFields_PullRequest10KiB_ExposedBuffer()
    {
        using var stream = new MemoryStream(_prPayload, 0, _prPayload.Length, writable: false, publiclyVisible: true);
        var capture = await StreamingJsonFieldExtractor.ExtractAsync(
            stream,
            GitHubEventNormalizer.Plan,
            _options.MaxJsonTokenBytes,
            _options.MaxCapturedStringChars,
            CancellationToken.None).ConfigureAwait(false);
        return capture.Scalars.Count;
    }

    [Benchmark]
    public async ValueTask<bool> SpoolInline_PullRequest10KiB_HmacAndSha256()
    {
        using var stream = new MemoryStream(_prPayload, writable: false);
        var result = await GitHubWebhookBodySpooler.SpoolAsync(
            stream,
            _secrets,
            _options,
            _stagingDirectory,
            CancellationToken.None).ConfigureAwait(false);
        await using var body = result.Body!;
        return body.MatchesAny(_expectedMac) && body.Inline.Length == _prPayload.Length;
    }

    private static byte[] BuildRealisticPullRequestWebhook()
    {
        static string UserJson(string login, int id, string type = "User") =>
            $$"""{"login":"{{login}}","id":{{id}},"node_id":"MDQ6VXNlcj{{id}}","avatar_url":"https://avatars.githubusercontent.com/u/{{id}}?v=4","gravatar_id":"","url":"https://api.github.com/users/{{login}}","html_url":"https://github.com/{{login}}","followers_url":"https://api.github.com/users/{{login}}/followers","following_url":"https://api.github.com/users/{{login}}/following{/other_user}","gists_url":"https://api.github.com/users/{{login}}/gists{/gist_id}","starred_url":"https://api.github.com/users/{{login}}/starred{/owner}{/repo}","subscriptions_url":"https://api.github.com/users/{{login}}/subscriptions","organizations_url":"https://api.github.com/users/{{login}}/orgs","repos_url":"https://api.github.com/users/{{login}}/repos","events_url":"https://api.github.com/users/{{login}}/events{/privacy}","received_events_url":"https://api.github.com/users/{{login}}/received_events","type":"{{type}}","site_admin":false}""";

        static string RepoJson(string fullName, int id) =>
            $$"""{"id":{{id}},"node_id":"MDEwOlJlcG9zaXRvcnk{{id}}","name":"noe","full_name":"{{fullName}}","private":true,"owner":{{UserJson("octo", 1001, "Organization")}},"html_url":"https://github.com/{{fullName}}","description":"Noe autonomous engineering control plane","fork":false,"url":"https://api.github.com/repos/{{fullName}}","forks_url":"https://api.github.com/repos/{{fullName}}/forks","keys_url":"https://api.github.com/repos/{{fullName}}/keys{/key_id}","collaborators_url":"https://api.github.com/repos/{{fullName}}/collaborators{/collaborator}","teams_url":"https://api.github.com/repos/{{fullName}}/teams","hooks_url":"https://api.github.com/repos/{{fullName}}/hooks","issue_events_url":"https://api.github.com/repos/{{fullName}}/issues/events{/number}","events_url":"https://api.github.com/repos/{{fullName}}/events","assignees_url":"https://api.github.com/repos/{{fullName}}/assignees{/user}","branches_url":"https://api.github.com/repos/{{fullName}}/branches{/branch}","tags_url":"https://api.github.com/repos/{{fullName}}/tags","blobs_url":"https://api.github.com/repos/{{fullName}}/git/blobs{/sha}","git_tags_url":"https://api.github.com/repos/{{fullName}}/git/tags{/sha}","git_refs_url":"https://api.github.com/repos/{{fullName}}/git/refs{/sha}","trees_url":"https://api.github.com/repos/{{fullName}}/git/trees{/sha}","statuses_url":"https://api.github.com/repos/{{fullName}}/statuses/{sha}","languages_url":"https://api.github.com/repos/{{fullName}}/languages","stargazers_url":"https://api.github.com/repos/{{fullName}}/stargazers","contributors_url":"https://api.github.com/repos/{{fullName}}/contributors","subscribers_url":"https://api.github.com/repos/{{fullName}}/subscribers","subscription_url":"https://api.github.com/repos/{{fullName}}/subscription","commits_url":"https://api.github.com/repos/{{fullName}}/commits{/sha}","git_commits_url":"https://api.github.com/repos/{{fullName}}/git/commits{/sha}","comments_url":"https://api.github.com/repos/{{fullName}}/comments{/number}","issue_comment_url":"https://api.github.com/repos/{{fullName}}/issues/comments{/number}","contents_url":"https://api.github.com/repos/{{fullName}}/contents/{+path}","compare_url":"https://api.github.com/repos/{{fullName}}/compare/{base}...{head}","merges_url":"https://api.github.com/repos/{{fullName}}/merges","archive_url":"https://api.github.com/repos/{{fullName}}/{archive_format}{/ref}","downloads_url":"https://api.github.com/repos/{{fullName}}/downloads","issues_url":"https://api.github.com/repos/{{fullName}}/issues{/number}","pulls_url":"https://api.github.com/repos/{{fullName}}/pulls{/number}","milestones_url":"https://api.github.com/repos/{{fullName}}/milestones{/number}","notifications_url":"https://api.github.com/repos/{{fullName}}/notifications{?since,all,participating}","labels_url":"https://api.github.com/repos/{{fullName}}/labels{/name}","releases_url":"https://api.github.com/repos/{{fullName}}/releases{/id}","deployments_url":"https://api.github.com/repos/{{fullName}}/deployments","created_at":"2026-01-10T09:00:00Z","updated_at":"2026-12-18T18:00:00Z","pushed_at":"2026-12-18T20:15:00Z","git_url":"git://github.com/{{fullName}}.git","ssh_url":"git@github.com:{{fullName}}.git","clone_url":"https://github.com/{{fullName}}.git","svn_url":"https://github.com/{{fullName}}","homepage":null,"size":48120,"stargazers_count":12,"watchers_count":12,"language":"C#","has_issues":true,"has_projects":true,"has_downloads":true,"has_wiki":false,"has_pages":false,"has_discussions":false,"forks_count":2,"mirror_url":null,"archived":false,"disabled":false,"open_issues_count":18,"license":{"key":"mit","name":"MIT License","spdx_id":"MIT","url":"https://api.github.com/licenses/mit","node_id":"MDc6TGljZW5zZTEz"},"allow_forking":true,"is_template":false,"web_commit_signoff_required":false,"topics":["dotnet","agents","automation","github-app"],"visibility":"private","forks":2,"open_issues":18,"watchers":12,"default_branch":"main","allow_squash_merge":true,"allow_merge_commit":false,"allow_rebase_merge":true,"delete_branch_on_merge":true}""";

        const string headSha = "0123456789abcdef0123456789abcdef01234567";
        const string baseSha = "fedcba9876543210fedcba9876543210fedcba98";
        const string beforeSha = "1111111111111111111111111111111111111111";

        var json = $$"""
            {
              "action": "synchronize",
              "number": 4217,
              "before": "{{beforeSha}}",
              "after": "{{headSha}}",
              "pull_request": {
                "url": "https://api.github.com/repos/octo/noe/pulls/4217",
                "id": 987654321,
                "node_id": "PR_kwDOABCDEF4217",
                "html_url": "https://github.com/octo/noe/pull/4217",
                "diff_url": "https://github.com/octo/noe/pull/4217.diff",
                "patch_url": "https://github.com/octo/noe/pull/4217.patch",
                "issue_url": "https://api.github.com/repos/octo/noe/issues/4217",
                "number": 4217,
                "state": "open",
                "locked": false,
                "title": "Optimize webhook ingress spooler and streaming JSON field extraction",
                "user": {{UserJson("alice", 2042)}},
                "body": "## Summary\n- Eliminate per-key string allocation in StreamingJsonFieldExtractor\n- Eliminate redundant inline body copy in GitHubWebhookBodySpooler\n- Avoid ReadOnlyMemory.ToArray copy in GitHubWebhookIngress.IngestReconciledAsync\n\n## Verification\nRan unit tests and BenchmarkDotNet memory diagnostics across realistic 10 KiB pull_request payloads.",
                "created_at": "2026-12-18T19:00:00Z",
                "updated_at": "2026-12-18T20:15:00Z",
                "closed_at": null,
                "merged_at": null,
                "merge_commit_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "assignee": {{UserJson("alice", 2042)}},
                "assignees": [{{UserJson("alice", 2042)}}],
                "requested_reviewers": [{{UserJson("bob", 2043)}}],
                "requested_teams": [],
                "labels": [
                  {"id":101,"node_id":"LA_101","url":"https://api.github.com/repos/octo/noe/labels/perf","name":"perf","color":"0e8a16","default":false,"description":"Performance optimization"},
                  {"id":102,"node_id":"LA_102","url":"https://api.github.com/repos/octo/noe/labels/github-ingress","name":"github-ingress","color":"1d76db","default":false,"description":"GitHub webhook ingress"}
                ],
                "milestone": null,
                "draft": false,
                "commits_url": "https://api.github.com/repos/octo/noe/pulls/4217/commits",
                "review_comments_url": "https://api.github.com/repos/octo/noe/pulls/4217/comments",
                "review_comment_url": "https://api.github.com/repos/octo/noe/pulls/comments{/number}",
                "comments_url": "https://api.github.com/repos/octo/noe/issues/4217/comments",
                "statuses_url": "https://api.github.com/repos/octo/noe/statuses/{{headSha}}",
                "head": {
                  "label": "octo:perf/o15-webhook-ingress",
                  "ref": "perf/o15-webhook-ingress",
                  "sha": "{{headSha}}",
                  "user": {{UserJson("octo", 1001, "Organization")}},
                  "repo": {{RepoJson("octo/noe", 55001)}}
                },
                "base": {
                  "label": "octo:main",
                  "ref": "main",
                  "sha": "{{baseSha}}",
                  "user": {{UserJson("octo", 1001, "Organization")}},
                  "repo": {{RepoJson("octo/noe", 55001)}}
                },
                "_links": {
                  "self": {"href": "https://api.github.com/repos/octo/noe/pulls/4217"},
                  "html": {"href": "https://github.com/octo/noe/pull/4217"},
                  "issue": {"href": "https://api.github.com/repos/octo/noe/issues/4217"},
                  "comments": {"href": "https://api.github.com/repos/octo/noe/issues/4217/comments"},
                  "review_comments": {"href": "https://api.github.com/repos/octo/noe/pulls/4217/comments"},
                  "review_comment": {"href": "https://api.github.com/repos/octo/noe/pulls/comments{/number}"},
                  "commits": {"href": "https://api.github.com/repos/octo/noe/pulls/4217/commits"},
                  "statuses": {"href": "https://api.github.com/repos/octo/noe/statuses/{{headSha}}"}
                },
                "author_association": "MEMBER",
                "auto_merge": null,
                "active_lock_reason": null,
                "merged": false,
                "mergeable": true,
                "rebaseable": true,
                "mergeable_state": "clean",
                "merged_by": null,
                "comments": 3,
                "review_comments": 4,
                "maintainer_can_modify": false,
                "commits": 2,
                "additions": 145,
                "deletions": 62,
                "changed_files": 4
              },
              "repository": {{RepoJson("octo/noe", 55001)}},
              "organization": {
                "login": "octo",
                "id": 1001,
                "node_id": "MDEyOk9yZ2FuaXphdGlvbjEwMDE=",
                "url": "https://api.github.com/orgs/octo",
                "repos_url": "https://api.github.com/orgs/octo/repos",
                "events_url": "https://api.github.com/orgs/octo/events",
                "hooks_url": "https://api.github.com/orgs/octo/hooks",
                "issues_url": "https://api.github.com/orgs/octo/issues",
                "members_url": "https://api.github.com/orgs/octo/members{/member}",
                "public_members_url": "https://api.github.com/orgs/octo/public_members{/member}",
                "avatar_url": "https://avatars.githubusercontent.com/u/1001?v=4",
                "description": "Octo engineering"
              },
              "sender": {{UserJson("alice", 2042)}},
              "installation": {
                "id": 42,
                "node_id": "MDIzOkludGVncmF0aW9uSW5zdGFsbGF0aW9uNDI="
              }
            }
            """;

        return Encoding.UTF8.GetBytes(json);
    }
}
