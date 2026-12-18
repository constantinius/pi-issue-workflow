export type ForgeKind = "gitlab" | "github";

export interface GitRemoteEntry {
	name: string;
	url: string;
}

export interface ParsedRemoteRepo {
	host: string;
	repoPath: string;
}

export interface ParsedIssueUrl {
	rawUrl: string;
	canonicalUrl: string;
	origin: string;
	host: string;
	repoPath: string;
	repoUrl: string;
	issueId: string;
	hintedForge?: ForgeKind;
}

export interface IssueWorkflowTarget {
	id: string;
	forgeKind: ForgeKind;
	forgeLabel: "GitLab" | "GitHub";
	host: string;
	repoPath?: string;
	repoUrl?: string;
	canonicalUrl?: string;
	isExternal: boolean;
	externalRepoSlug?: string;
}

export interface IssueNaming {
	branchBase: string;
	newBranchName: string;
	sessionPrefix: string;
	fullSessionName: string;
	displayRef: string;
}

export interface BranchEntry {
	branchName: string;
	remoteName?: string;
	isRemote: boolean;
}

export interface MatchedIssueBranch {
	branchName: string;
	hasLocal: boolean;
	remoteName?: string;
}

export interface IssueComment {
	author: string;
	createdAt: string;
	body: string;
}

export function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function unwrapAngleBrackets(input: string): string {
	const trimmed = input.trim();
	const match = trimmed.match(/^<([^<>\s]+)>$/);
	return match?.[1] ?? trimmed;
}

export function looksLikeUrl(input: string): boolean {
	return /^https?:\/\//i.test(unwrapAngleBrackets(input));
}

function isValidRepoPathSegments(segments: string[]): boolean {
	if (segments.length < 2) return false;
	return segments.every((segment) => segment.length > 0 && segment !== "-" && segment !== "." && segment !== "..");
}

export function parseIssueUrl(input: string): ParsedIssueUrl | undefined {
	const cleaned = unwrapAngleBrackets(input);
	if (!/^https?:\/\//i.test(cleaned)) {
		return undefined;
	}

	let parsed: URL;
	try {
		parsed = new URL(cleaned);
	} catch {
		return undefined;
	}

	const host = parsed.hostname.toLowerCase();
	if (!host) return undefined;

	const pathname = parsed.pathname.replace(/\/+$/, "");

	// Modern GitLab URLs: /<group>/<repo>/-/issues/<id> or /<group>/<repo>/-/work_items/<id>
	const gitlabModernMatch = pathname.match(/^\/(.+?)\/-\/(?:issues|work_items)\/(\d+)$/);
	if (gitlabModernMatch) {
		const repoPath = gitlabModernMatch[1]!;
		const issueId = gitlabModernMatch[2]!;
		const segments = repoPath.split("/");
		if (!isValidRepoPathSegments(segments)) return undefined;

		return {
			rawUrl: cleaned,
			canonicalUrl: `${parsed.origin}${pathname}`,
			origin: parsed.origin,
			host,
			repoPath,
			repoUrl: `${parsed.origin}/${repoPath}`,
			issueId,
			hintedForge: "gitlab",
		};
	}

	// GitHub or legacy GitLab URLs: /<owner>/<repo>/issues/<id> or /<group>/<sub...>/<repo>/issues/<id>
	const standardMatch = pathname.match(/^\/(.+?)\/issues\/(\d+)$/);
	if (standardMatch) {
		const repoPath = standardMatch[1]!;
		const issueId = standardMatch[2]!;
		const segments = repoPath.split("/");
		if (!isValidRepoPathSegments(segments)) return undefined;

		let hintedForge: ForgeKind | undefined;
		if (host === "github.com" || host.includes("github")) {
			hintedForge = "github";
		} else if (host === "gitlab.com" || host.includes("gitlab")) {
			hintedForge = "gitlab";
		} else if (segments.length > 2) {
			// GitHub repositories only ever have owner/repo (2 path segments); nested groups indicate GitLab
			hintedForge = "gitlab";
		}

		return {
			rawUrl: cleaned,
			canonicalUrl: `${parsed.origin}${pathname}`,
			origin: parsed.origin,
			host,
			repoPath,
			repoUrl: `${parsed.origin}/${repoPath}`,
			issueId,
			hintedForge,
		};
	}

	return undefined;
}

export function extractRemoteHost(remoteUrl: string): string | undefined {
	const scpMatch = remoteUrl.match(/^(?:[^@]+@)?([^:/]+):.+$/);
	if (scpMatch && !remoteUrl.includes("://")) {
		return scpMatch[1]?.toLowerCase();
	}
	try {
		return new URL(remoteUrl).hostname.toLowerCase();
	} catch {
		return undefined;
	}
}

export function parseRemoteRepo(remoteUrl: string): ParsedRemoteRepo | undefined {
	const trimmed = remoteUrl.trim();
	if (!trimmed) return undefined;

	const scpMatch = trimmed.match(/^(?:[^@]+@)?([^:/]+):(.+)$/);
	if (scpMatch && !trimmed.includes("://")) {
		const host = scpMatch[1]?.toLowerCase();
		const repoPath = scpMatch[2]
			?.replace(/^\/+/, "")
			.replace(/\/+$/, "")
			.replace(/\.git$/i, "");
		if (host && repoPath && isValidRepoPathSegments(repoPath.split("/"))) {
			return { host, repoPath };
		}
		return undefined;
	}

	try {
		const parsed = new URL(trimmed);
		const host = parsed.hostname.toLowerCase();
		const repoPath = parsed.pathname
			.replace(/^\/+/, "")
			.replace(/\/+$/, "")
			.replace(/\.git$/i, "");
		if (host && repoPath && isValidRepoPathSegments(repoPath.split("/"))) {
			return { host, repoPath };
		}
	} catch {
		return undefined;
	}

	return undefined;
}

export function parseGitRemotesOutput(remotesOut: string): GitRemoteEntry[] {
	const byName = new Map<string, GitRemoteEntry>();
	for (const line of remotesOut.split("\n")) {
		const cols = line.trim().split(/\s+/);
		const name = cols[0];
		const url = cols[1];
		if (!name || !url) continue;
		const existing = byName.get(name);
		if (!existing || cols[2] === "(fetch)") {
			byName.set(name, { name, url });
		}
	}
	return [...byName.values()];
}

export function selectPreferredRemote(remotes: GitRemoteEntry[]): GitRemoteEntry | undefined {
	return remotes.find((r) => r.name === "origin") ?? remotes.find((r) => r.name === "upstream") ?? remotes[0];
}

export function isSameRepoAsRemotes(parsed: ParsedIssueUrl, remotes: GitRemoteEntry[]): boolean {
	const targetHost = parsed.host.toLowerCase();
	const targetPath = parsed.repoPath.toLowerCase();

	for (const remote of remotes) {
		const parsedRemote = parseRemoteRepo(remote.url);
		if (!parsedRemote) continue;
		if (parsedRemote.host === targetHost && parsedRemote.repoPath.toLowerCase() === targetPath) {
			return true;
		}
	}
	return false;
}

export function computeExternalRepoSlug(
	parsed: ParsedIssueUrl,
	currentRepoName: string,
	remotes: GitRemoteEntry[],
): string {
	const segments = parsed.repoPath.split("/").filter(Boolean);
	const baseSlug = slugify(segments[segments.length - 1] ?? parsed.repoPath);
	const currentBaseSlug = slugify(currentRepoName);

	if (baseSlug && baseSlug !== currentBaseSlug) {
		return baseSlug;
	}

	const fullPathSlug = slugify(segments.join("-"));
	const samePathDifferentHost = remotes.some((remote) => {
		const parsedRemote = parseRemoteRepo(remote.url);
		return (
			parsedRemote !== undefined &&
			parsedRemote.repoPath.toLowerCase() === parsed.repoPath.toLowerCase() &&
			parsedRemote.host !== parsed.host
		);
	});

	if (fullPathSlug && !samePathDifferentHost && fullPathSlug !== currentBaseSlug) {
		return fullPathSlug;
	}

	const hostLabel = parsed.host.split(".")[0] ?? parsed.host;
	return slugify(`${hostLabel}-${segments.join("-")}`) || "external";
}

export function buildIssueNaming(
	target: IssueWorkflowTarget,
	currentRepoName: string,
	issueTitle: string,
): IssueNaming {
	const titleSlug = slugify(issueTitle);

	if (target.isExternal) {
		const repoSlug = target.externalRepoSlug || "external";
		const branchBase = `issue/${repoSlug}-${target.id}`;
		const newBranchName = titleSlug ? `${branchBase}-${titleSlug}` : branchBase;
		const sessionPrefix = `${currentRepoName} (${repoSlug}#${target.id})`;
		return {
			branchBase,
			newBranchName,
			sessionPrefix,
			fullSessionName: `${sessionPrefix}: ${issueTitle}`,
			displayRef: `${target.repoPath ?? repoSlug}#${target.id}`,
		};
	}

	const branchBase = `issue/${target.id}`;
	const newBranchName = titleSlug ? `${branchBase}-${titleSlug}` : branchBase;
	const sessionPrefix = `${currentRepoName}-${target.id}`;
	return {
		branchBase,
		newBranchName,
		sessionPrefix,
		fullSessionName: `${sessionPrefix}: ${issueTitle}`,
		displayRef: `#${target.id}`,
	};
}

export function parseGitBranches(branchesOut: string): BranchEntry[] {
	const entries: BranchEntry[] = [];
	for (const rawLine of branchesOut.split("\n")) {
		const trimmed = rawLine.trim().replace(/^[*+]\s*/, "");
		if (!trimmed || trimmed.includes(" -> ")) continue;

		const remoteMatch = trimmed.match(/^remotes\/([^/]+)\/(.+)$/);
		if (remoteMatch) {
			entries.push({
				branchName: remoteMatch[2]!,
				remoteName: remoteMatch[1]!,
				isRemote: true,
			});
		} else {
			entries.push({
				branchName: trimmed,
				isRemote: false,
			});
		}
	}
	return entries;
}

export function findMatchingIssueBranch(branchesOut: string, branchBase: string): MatchedIssueBranch | undefined {
	const entries = parseGitBranches(branchesOut);
	const baseLower = branchBase.toLowerCase();
	const prefixLower = `${baseLower}-`;

	const matching = entries.filter((entry) => {
		const lower = entry.branchName.toLowerCase();
		return lower === baseLower || lower.startsWith(prefixLower);
	});
	if (matching.length === 0) return undefined;

	const localMatch = matching.find((entry) => !entry.isRemote);
	const chosen = localMatch ?? matching[0]!;
	const remoteMatch = matching.find((entry) => entry.isRemote && entry.branchName === chosen.branchName);

	return {
		branchName: chosen.branchName,
		hasLocal: localMatch !== undefined,
		remoteName: remoteMatch?.remoteName,
	};
}

function getGitHubRepoArg(target: IssueWorkflowTarget): string | undefined {
	if (!target.repoPath) return undefined;
	return target.host === "github.com" ? target.repoPath : `${target.host}/${target.repoPath}`;
}

export function buildForgeIssueViewArgs(target: IssueWorkflowTarget): { command: "gh" | "glab"; args: string[] } {
	if (target.forgeKind === "github") {
		const args = ["issue", "view", target.id];
		const ghRepo = getGitHubRepoArg(target);
		if (ghRepo) {
			args.push("-R", ghRepo);
		}
		args.push("--json", "title,body,comments");
		return { command: "gh", args };
	}

	const args = ["issue", "view", target.id];
	if (target.repoUrl) {
		args.push("-R", target.repoUrl);
	}
	args.push("-c", "-F", "json");
	return { command: "glab", args };
}

export function buildForgeIssueAssignArgs(target: IssueWorkflowTarget): { command: "gh" | "glab"; args: string[] } {
	if (target.forgeKind === "github") {
		const args = ["issue", "edit", target.id];
		const ghRepo = getGitHubRepoArg(target);
		if (ghRepo) {
			args.push("-R", ghRepo);
		}
		args.push("--add-assignee", "@me");
		return { command: "gh", args };
	}

	const args = ["issue", "update", target.id];
	if (target.repoUrl) {
		args.push("-R", target.repoUrl);
	}
	args.push("--assignee", "@me");
	return { command: "glab", args };
}

export function formatIssueContext(params: {
	target: IssueWorkflowTarget;
	title: string;
	description: string;
	comments: IssueComment[];
}): string {
	const { target, title, description, comments } = params;
	const headerRef = target.isExternal ? `${target.repoPath ?? target.externalRepoSlug}#${target.id}` : `#${target.id}`;
	const sourceLine =
		target.isExternal && target.canonicalUrl ? `\n**Source:** ${target.canonicalUrl} (external repository)\n` : "";

	let formatted = `### Issue ${headerRef}: ${title}\n${sourceLine}\n**Description:**\n${description}\n`;

	if (comments.length > 0) {
		formatted += `\n**Comments:**\n`;
		for (const comment of comments) {
			formatted += `\n---\n**@${comment.author}** (${new Date(comment.createdAt).toLocaleString()}):\n${comment.body}\n`;
		}
	}

	return formatted;
}
