import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildForgeIssueAssignArgs,
	buildForgeIssueViewArgs,
	buildIssueNaming,
	computeExternalRepoSlug,
	findMatchingIssueBranch,
	formatIssueContext,
	isSameRepoAsRemotes,
	looksLikeUrl,
	parseGitRemotesOutput,
	parseIssueUrl,
	parseRemoteRepo,
	selectPreferredRemote,
} from "../src/issue-helpers.ts";

describe("parseIssueUrl", () => {
	it("parses standard GitHub issue URLs with fragments, queries, and trailing slashes", () => {
		const parsed = parseIssueUrl("https://github.com/constantinius/pi-issue-workflow/issues/42/?tab=1#issuecomment-99");
		assert.deepEqual(parsed, {
			rawUrl: "https://github.com/constantinius/pi-issue-workflow/issues/42/?tab=1#issuecomment-99",
			canonicalUrl: "https://github.com/constantinius/pi-issue-workflow/issues/42",
			origin: "https://github.com",
			host: "github.com",
			repoPath: "constantinius/pi-issue-workflow",
			repoUrl: "https://github.com/constantinius/pi-issue-workflow",
			issueId: "42",
			hintedForge: "github",
		});
	});

	it("parses angle-bracket wrapped URLs", () => {
		const parsed = parseIssueUrl("<https://github.com/acme/api/issues/7>");
		assert.equal(parsed?.repoPath, "acme/api");
		assert.equal(parsed?.issueId, "7");
		assert.equal(parsed?.hintedForge, "github");
		assert.equal(looksLikeUrl("<https://github.com/acme/api/pull/7>"), true);
	});

	it("parses GitHub Enterprise issue URLs", () => {
		const parsed = parseIssueUrl("https://github.corp.example/team/service/issues/101");
		assert.equal(parsed?.host, "github.corp.example");
		assert.equal(parsed?.repoPath, "team/service");
		assert.equal(parsed?.issueId, "101");
		assert.equal(parsed?.hintedForge, "github");
	});

	it("parses GitLab modern /-/issues/ and /-/work_items/ URLs with nested subgroups", () => {
		const issueUrl = parseIssueUrl("https://gitlab.com/acme/platform/core/tracker/-/issues/19#note_555");
		assert.deepEqual(issueUrl, {
			rawUrl: "https://gitlab.com/acme/platform/core/tracker/-/issues/19#note_555",
			canonicalUrl: "https://gitlab.com/acme/platform/core/tracker/-/issues/19",
			origin: "https://gitlab.com",
			host: "gitlab.com",
			repoPath: "acme/platform/core/tracker",
			repoUrl: "https://gitlab.com/acme/platform/core/tracker",
			issueId: "19",
			hintedForge: "gitlab",
		});

		const workItemUrl = parseIssueUrl("https://git.corp.internal:8443/team/sub/repo/-/work_items/88");
		assert.deepEqual(workItemUrl, {
			rawUrl: "https://git.corp.internal:8443/team/sub/repo/-/work_items/88",
			canonicalUrl: "https://git.corp.internal:8443/team/sub/repo/-/work_items/88",
			origin: "https://git.corp.internal:8443",
			host: "git.corp.internal",
			repoPath: "team/sub/repo",
			repoUrl: "https://git.corp.internal:8443/team/sub/repo",
			issueId: "88",
			hintedForge: "gitlab",
		});
	});

	it("infers GitLab for nested subgroup legacy URLs on custom hosts", () => {
		const parsed = parseIssueUrl("https://code.internal.example/org/sub/repo/issues/12");
		assert.equal(parsed?.hintedForge, "gitlab");
		assert.equal(parsed?.repoPath, "org/sub/repo");
		assert.equal(parsed?.issueId, "12");
	});

	it("leaves hintedForge undefined for ambiguous 2-segment URLs on custom hosts", () => {
		const parsed = parseIssueUrl("https://code.internal.example/org/repo/issues/12");
		assert.equal(parsed?.hintedForge, undefined);
		assert.equal(parsed?.host, "code.internal.example");
		assert.equal(parsed?.repoPath, "org/repo");
		assert.equal(parsed?.issueId, "12");
	});

	it("rejects non-issue URLs and malformed inputs", () => {
		assert.equal(parseIssueUrl("42"), undefined);
		assert.equal(parseIssueUrl("#42"), undefined);
		assert.equal(parseIssueUrl("https://github.com/owner/repo/pull/42"), undefined);
		assert.equal(parseIssueUrl("https://gitlab.com/owner/repo/-/merge_requests/42"), undefined);
		assert.equal(parseIssueUrl("https://github.com/owner/issues/42"), undefined);
		assert.equal(parseIssueUrl("https://github.com/owner/repo/issues/new"), undefined);
		assert.equal(parseIssueUrl("https://example.com"), undefined);
	});
});

describe("git remote parsing and same-repo detection", () => {
	it("parses SCP, HTTPS, and SSH-with-port remotes", () => {
		assert.deepEqual(parseRemoteRepo("git@github.com:Acme/Frontend.git"), {
			host: "github.com",
			repoPath: "Acme/Frontend",
		});
		assert.deepEqual(parseRemoteRepo("https://gitlab.com/acme/team/frontend.git"), {
			host: "gitlab.com",
			repoPath: "acme/team/frontend",
		});
		assert.deepEqual(parseRemoteRepo("ssh://git@git.corp.internal:2222/team/sub/app.git"), {
			host: "git.corp.internal",
			repoPath: "team/sub/app",
		});
		assert.equal(parseRemoteRepo("/local/path/repo.git"), undefined);
	});

	it("matches URLs against any configured remote case-insensitively", () => {
		const remotes = parseGitRemotesOutput(
			[
				"origin\tgit@github.com:myuser/frontend.git (fetch)",
				"origin\tgit@github.com:myuser/frontend.git (push)",
				"upstream\thttps://github.com/Acme/Frontend.git (fetch)",
				"upstream\thttps://github.com/Acme/Frontend.git (push)",
			].join("\n"),
		);

		assert.equal(remotes.length, 2);
		assert.equal(selectPreferredRemote(remotes)?.name, "origin");

		const upstreamIssue = parseIssueUrl("https://github.com/acme/frontend/issues/12")!;
		assert.equal(isSameRepoAsRemotes(upstreamIssue, remotes), true);

		const externalIssue = parseIssueUrl("https://github.com/acme/backend/issues/12")!;
		assert.equal(isSameRepoAsRemotes(externalIssue, remotes), false);

		const otherHostIssue = parseIssueUrl("https://gitlab.com/acme/frontend/-/issues/12")!;
		assert.equal(isSameRepoAsRemotes(otherHostIssue, remotes), false);
	});
});

describe("external repo slugging and issue naming", () => {
	it("uses short repo basename when distinct from current repo", () => {
		const parsed = parseIssueUrl("https://gitlab.com/company/platform/product-tracker/-/issues/42")!;
		const remotes = [{ name: "origin", url: "git@gitlab.com:company/platform/frontend.git" }];
		const slug = computeExternalRepoSlug(parsed, "frontend", remotes);
		assert.equal(slug, "product-tracker");

		const naming = buildIssueNaming(
			{
				id: "42",
				forgeKind: "gitlab",
				forgeLabel: "GitLab",
				host: "gitlab.com",
				repoPath: parsed.repoPath,
				repoUrl: parsed.repoUrl,
				canonicalUrl: parsed.canonicalUrl,
				isExternal: true,
				externalRepoSlug: slug,
			},
			"frontend",
			"Support Dark Mode!",
		);

		assert.deepEqual(naming, {
			branchBase: "issue/product-tracker-42",
			newBranchName: "issue/product-tracker-42-support-dark-mode",
			sessionPrefix: "frontend (product-tracker#42)",
			fullSessionName: "frontend (product-tracker#42): Support Dark Mode!",
			displayRef: "company/platform/product-tracker#42",
		});
	});

	it("disambiguates external repo slug when basename matches current repo", () => {
		const parsed = parseIssueUrl("https://github.com/other-org/app/issues/9")!;
		const remotes = [{ name: "origin", url: "git@github.com:my-org/app.git" }];
		assert.equal(computeExternalRepoSlug(parsed, "app", remotes), "other-org-app");
	});

	it("disambiguates external repo slug when host differs for same owner/repo", () => {
		const parsed = parseIssueUrl("https://gitlab.com/my-org/app/-/issues/9")!;
		const remotes = [{ name: "origin", url: "git@github.com:my-org/app.git" }];
		assert.equal(computeExternalRepoSlug(parsed, "app", remotes), "gitlab-my-org-app");
	});

	it("preserves standard naming for local issues and handles empty title slugs", () => {
		const naming = buildIssueNaming(
			{
				id: "42",
				forgeKind: "github",
				forgeLabel: "GitHub",
				host: "github.com",
				isExternal: false,
			},
			"frontend",
			"🚀",
		);

		assert.deepEqual(naming, {
			branchBase: "issue/42",
			newBranchName: "issue/42",
			sessionPrefix: "frontend-42",
			fullSessionName: "frontend-42: 🚀",
			displayRef: "#42",
		});
	});
});

describe("findMatchingIssueBranch", () => {
	const branchesOut = [
		"  main",
		"* issue/42-local-login-bug",
		"  issue/backend-42-api-timeout",
		"  issue/420-something-else",
		"+ issue/7-worktree-branch",
		"  remotes/origin/HEAD -> origin/main",
		"  remotes/origin/main",
		"  remotes/origin/issue/42-local-login-bug",
		"  remotes/origin/issue/tracker-99-remote-only",
	].join("\n");

	it("keeps local #42 and external backend#42 branches completely separate", () => {
		assert.deepEqual(findMatchingIssueBranch(branchesOut, "issue/42"), {
			branchName: "issue/42-local-login-bug",
			hasLocal: true,
			remoteName: "origin",
		});

		assert.deepEqual(findMatchingIssueBranch(branchesOut, "issue/backend-42"), {
			branchName: "issue/backend-42-api-timeout",
			hasLocal: true,
			remoteName: undefined,
		});
	});

	it("does not falsely match prefix collisions like issue/4 vs issue/42", () => {
		assert.equal(findMatchingIssueBranch(branchesOut, "issue/4"), undefined);
	});

	it("matches remote-only external branches and worktree-prefixed branches", () => {
		assert.deepEqual(findMatchingIssueBranch(branchesOut, "issue/tracker-99"), {
			branchName: "issue/tracker-99-remote-only",
			hasLocal: false,
			remoteName: "origin",
		});

		assert.deepEqual(findMatchingIssueBranch(branchesOut, "issue/7"), {
			branchName: "issue/7-worktree-branch",
			hasLocal: true,
			remoteName: undefined,
		});
	});
});

describe("forge CLI command builders and context formatting", () => {
	it("builds gh and glab commands with -R only when repo is specified", () => {
		assert.deepEqual(
			buildForgeIssueViewArgs({
				id: "12",
				forgeKind: "github",
				forgeLabel: "GitHub",
				host: "github.com",
				isExternal: false,
			}),
			{ command: "gh", args: ["issue", "view", "12", "--json", "title,body,comments"] },
		);

		assert.deepEqual(
			buildForgeIssueViewArgs({
				id: "12",
				forgeKind: "github",
				forgeLabel: "GitHub",
				host: "github.com",
				repoPath: "acme/backend",
				repoUrl: "https://github.com/acme/backend",
				isExternal: true,
				externalRepoSlug: "backend",
			}),
			{ command: "gh", args: ["issue", "view", "12", "-R", "acme/backend", "--json", "title,body,comments"] },
		);

		assert.deepEqual(
			buildForgeIssueAssignArgs({
				id: "12",
				forgeKind: "github",
				forgeLabel: "GitHub",
				host: "github.corp.internal",
				repoPath: "acme/backend",
				repoUrl: "https://github.corp.internal/acme/backend",
				isExternal: true,
				externalRepoSlug: "backend",
			}),
			{ command: "gh", args: ["issue", "edit", "12", "-R", "github.corp.internal/acme/backend", "--add-assignee", "@me"] },
		);

		assert.deepEqual(
			buildForgeIssueViewArgs({
				id: "55",
				forgeKind: "gitlab",
				forgeLabel: "GitLab",
				host: "git.corp.internal",
				repoPath: "team/sub/tracker",
				repoUrl: "https://git.corp.internal:8443/team/sub/tracker",
				isExternal: true,
				externalRepoSlug: "tracker",
			}),
			{
				command: "glab",
				args: ["issue", "view", "55", "-R", "https://git.corp.internal:8443/team/sub/tracker", "-c", "-F", "json"],
			},
		);

		assert.deepEqual(
			buildForgeIssueAssignArgs({
				id: "55",
				forgeKind: "gitlab",
				forgeLabel: "GitLab",
				host: "git.corp.internal",
				repoPath: "team/sub/tracker",
				repoUrl: "https://git.corp.internal:8443/team/sub/tracker",
				isExternal: true,
				externalRepoSlug: "tracker",
			}),
			{
				command: "glab",
				args: ["issue", "update", "55", "-R", "https://git.corp.internal:8443/team/sub/tracker", "--assignee", "@me"],
			},
		);
	});

	it("formats external issue context with repo reference and source URL", () => {
		const text = formatIssueContext({
			target: {
				id: "42",
				forgeKind: "gitlab",
				forgeLabel: "GitLab",
				host: "gitlab.com",
				repoPath: "acme/tracker",
				repoUrl: "https://gitlab.com/acme/tracker",
				canonicalUrl: "https://gitlab.com/acme/tracker/-/issues/42",
				isExternal: true,
				externalRepoSlug: "tracker",
			},
			title: "Fix sync",
			description: "Sync breaks on empty payload",
			comments: [],
		});

		assert.match(text, /^### Issue acme\/tracker#42: Fix sync\n/);
		assert.match(text, /\*\*Source:\*\* https:\/\/gitlab\.com\/acme\/tracker\/-\/issues\/42 \(external repository\)/);
		assert.match(text, /\*\*Description:\*\*\nSync breaks on empty payload/);
	});
});
