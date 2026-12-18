import * as fs from "node:fs";
import * as path from "node:path";
import {
	BorderedLoader,
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type KeybindingsManager,
	type SessionManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	Container,
	type Focusable,
	fuzzyFilter,
	Input,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";

import {
	buildForgeIssueAssignArgs,
	buildForgeIssueViewArgs,
	buildIssueNaming,
	computeExternalRepoSlug,
	extractRemoteHost,
	findMatchingIssueBranch,
	type ForgeKind,
	formatIssueContext,
	type GitRemoteEntry,
	isSameRepoAsRemotes,
	type IssueWorkflowTarget,
	looksLikeUrl,
	type ParsedIssueUrl,
	parseGitBranches,
	parseGitRemotesOutput,
	parseIssueUrl,
	selectPreferredRemote,
} from "../src/issue-helpers.ts";

const CACHE_TTL_MS = 60_000;
const MAX_ISSUES = 100;
const MAX_PICKER_VISIBLE = 10;

interface ForgeInfo {
	kind: ForgeKind;
	label: "GitLab" | "GitHub";
	host: string;
	remote: string;
}

interface GitLabIssueSummary {
	iid: number;
	title: string;
	labels?: string[];
	assignees?: Array<{ username: string }>;
	updated_at?: string;
}

interface GitLabIssueDetail {
	title: string;
	description?: string | null;
	Notes?: Array<{
		system?: boolean;
		body: string;
		created_at: string;
		author?: { username?: string } | null;
	}>;
}

interface GitHubIssueSummary {
	number: number;
	title: string;
	labels?: Array<{ name: string }>;
	assignees?: Array<{ login: string }>;
	updatedAt?: string;
}

interface GitHubIssueDetail {
	title: string;
	body?: string | null;
	comments?: Array<{
		body: string;
		createdAt: string;
		author?: { login?: string } | null;
	}>;
}

interface NormalizedIssueSummary {
	id: number;
	title: string;
	labels: string[];
	assignees: string[];
	updatedAt?: string;
}

interface NormalizedIssueComment {
	author: string;
	createdAt: string;
	body: string;
}

interface NormalizedIssueDetail {
	title: string;
	description: string;
	comments: NormalizedIssueComment[];
}

interface EnrichedIssue {
	id: number;
	title: string;
	labels: string[];
	assignees: string[];
	updatedAtMs: number;
	hasContinue: boolean;
	isAssignedToMe: boolean;
	tags: string[];
	priorityBucket: number;
}

interface IssueCache {
	cwd: string;
	forge: ForgeInfo;
	fetchedAt: number;
	issues: EnrichedIssue[];
}

function getErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSingleLine(text: string): string {
	return text.replace(/[\r\n]+/g, " ").trim();
}

async function execCmd(
	pi: ExtensionAPI,
	command: string,
	args: string[],
	cwd: string,
	options?: { signal?: AbortSignal; timeout?: number },
): Promise<string> {
	const result = await pi.exec(command, args, { cwd, ...options });
	if (result.code !== 0) {
		throw new Error(result.stderr.trim() || `${command} exited with code ${result.code}`);
	}
	return result.stdout;
}

async function detectDefaultBranch(pi: ExtensionAPI, cwd: string, remote?: string): Promise<string> {
	if (remote) {
		const symRef = await pi.exec("git", ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], {
			cwd,
			timeout: 3_000,
		});
		if (symRef.code === 0) {
			const branch = symRef.stdout.trim().replace(new RegExp(`^${escapeRegex(remote)}/`), "");
			if (branch) return branch;
		}
	}

	const hasMain = await pi.exec("git", ["show-ref", "--verify", "--quiet", "refs/heads/main"], {
		cwd,
		timeout: 3_000,
	});
	if (hasMain.code === 0) return "main";

	const hasMaster = await pi.exec("git", ["show-ref", "--verify", "--quiet", "refs/heads/master"], {
		cwd,
		timeout: 3_000,
	});
	if (hasMaster.code === 0) return "master";

	const currentHead = await pi.exec("git", ["symbolic-ref", "--short", "HEAD"], {
		cwd,
		timeout: 3_000,
	});
	if (currentHead.code === 0 && currentHead.stdout.trim()) {
		return currentHead.stdout.trim();
	}

	return "main";
}

function readLastSessionName(content: string): string | undefined {
	let pos = content.length;
	while (pos > 0) {
		const idx = content.lastIndexOf('"type":"session_info"', pos - 1);
		if (idx === -1) break;
		const lineStart = content.lastIndexOf("\n", idx) + 1;
		const lineEnd = content.indexOf("\n", idx);
		const line = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);
		try {
			const entry = JSON.parse(line) as { type?: string; name?: string };
			if (entry.type === "session_info" && entry.name) {
				return entry.name;
			}
		} catch {
			// Ignore malformed lines or false positives inside message text
		}
		pos = lineStart;
	}
	return undefined;
}

async function scanIssueSessions(sessionDir: string, repoName: string): Promise<Map<number, string>> {
	const map = new Map<number, string>();
	if (!fs.existsSync(sessionDir)) return map;

	let entries: Array<{ file: string; mtimeMs: number }>;
	try {
		const files = await fs.promises.readdir(sessionDir);
		const stats = await Promise.all(
			files
				.filter((f) => f.endsWith(".jsonl"))
				.map(async (file) => {
					try {
						const stat = await fs.promises.stat(path.join(sessionDir, file));
						return { file, mtimeMs: stat.mtimeMs };
					} catch {
						return null;
					}
				}),
		);
		entries = stats.filter((item): item is { file: string; mtimeMs: number } => item !== null);
		entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return map;
	}

	const pattern = new RegExp(`^${escapeRegex(repoName)}-(\\d+)(?:: .*)?$`);

	for (const { file } of entries) {
		const filePath = path.join(sessionDir, file);
		try {
			const content = await fs.promises.readFile(filePath, "utf-8");
			if (!content.includes('"type":"session_info"')) continue;
			const lastSessionName = readLastSessionName(content);
			if (!lastSessionName) continue;
			const match = lastSessionName.match(pattern);
			if (!match) continue;
			const issueId = Number(match[1]);
			if (!map.has(issueId)) {
				map.set(issueId, filePath);
			}
		} catch {
			continue;
		}
	}

	return map;
}

async function findSessionByPrefix(sessionDir: string, targetPrefix: string): Promise<string | undefined> {
	if (!fs.existsSync(sessionDir)) return undefined;

	const files = fs.readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
	files.sort((a, b) => fs.statSync(path.join(sessionDir, b)).mtimeMs - fs.statSync(path.join(sessionDir, a)).mtimeMs);

	for (const file of files) {
		const filePath = path.join(sessionDir, file);
		try {
			const content = await fs.promises.readFile(filePath, "utf-8");
			if (!content.includes('"type":"session_info"')) continue;
			const lastSessionName = readLastSessionName(content);
			if (lastSessionName === targetPrefix || lastSessionName?.startsWith(`${targetPrefix}: `)) {
				return filePath;
			}
		} catch {
			continue;
		}
	}
	return undefined;
}

function extractBranchIssueIds(branchesOut: string): Set<number> {
	const ids = new Set<number>();
	for (const entry of parseGitBranches(branchesOut)) {
		const match = entry.branchName.match(/^issue\/(\d+)(?:-|$)/i);
		if (match) {
			ids.add(Number(match[1]));
		}
	}
	return ids;
}

function computePriorityBucket(params: {
	hasContinue: boolean;
	isAssignedToMe: boolean;
	isUnassigned: boolean;
	labelsLower: Set<string>;
}): number {
	const { hasContinue, isAssignedToMe, isUnassigned, labelsLower } = params;
	const isDoing =
		labelsLower.has("doing") ||
		labelsLower.has("in progress") ||
		labelsLower.has("status: in progress") ||
		labelsLower.has("wip");
	const isTodo = labelsLower.has("to do") || labelsLower.has("todo") || labelsLower.has("ready");
	const isDeferred = labelsLower.has("on hold") || labelsLower.has("blocked") || labelsLower.has("wontfix");
	const isDiscussion = labelsLower.has("to be discussed");

	if (hasContinue || (isDoing && (isAssignedToMe || isUnassigned))) return 0;
	if (isAssignedToMe && !isDeferred && isTodo) return 1;
	if (isAssignedToMe && !isDeferred && !isDiscussion) return 2;
	if (isAssignedToMe && !isDeferred && isDiscussion) return 3;
	if (isUnassigned && !isDeferred && isTodo) return 4;
	if (isUnassigned && !isDeferred) return 5;
	if (!isAssignedToMe && !isUnassigned) return 7;
	return 6;
}

function enrichAndSortIssues(
	rawIssues: NormalizedIssueSummary[],
	branchIssueIds: Set<number>,
	sessionIssueIds: Set<number>,
	currentUser: string | undefined,
): EnrichedIssue[] {
	const enriched = rawIssues.map((raw): EnrichedIssue => {
		const title = normalizeSingleLine(raw.title);
		const labels = raw.labels;
		const labelsLower = new Set(labels.map((l) => l.toLowerCase()));
		const assignees = raw.assignees;
		const isAssignedToMe =
			currentUser !== undefined && assignees.some((u) => u.toLowerCase() === currentUser.toLowerCase());
		const isUnassigned = assignees.length === 0;
		const hasContinue = branchIssueIds.has(raw.id) || sessionIssueIds.has(raw.id);

		const tags: string[] = [];
		if (hasContinue) tags.push("continue");
		if (!isAssignedToMe && !isUnassigned) {
			tags.push(...assignees.map((u) => `@${u}`));
		}
		tags.push(...labels);

		const updatedAtMs = raw.updatedAt ? Date.parse(raw.updatedAt) || 0 : 0;
		const priorityBucket = computePriorityBucket({
			hasContinue,
			isAssignedToMe,
			isUnassigned,
			labelsLower,
		});

		return {
			id: raw.id,
			title,
			labels,
			assignees,
			updatedAtMs,
			hasContinue,
			isAssignedToMe,
			tags,
			priorityBucket,
		};
	});

	enriched.sort((a, b) => {
		if (a.priorityBucket !== b.priorityBucket) {
			return a.priorityBucket - b.priorityBucket;
		}
		if (b.updatedAtMs !== a.updatedAtMs) {
			return b.updatedAtMs - a.updatedAtMs;
		}
		return b.id - a.id;
	});

	return enriched;
}

function getIssueSearchText(issue: EnrichedIssue): string {
	return `#${issue.id} ${issue.id} ${issue.title} ${issue.tags.join(" ")} ${issue.assignees.join(" ")}`;
}

function filterIssues(issues: EnrichedIssue[], rawQuery: string): EnrichedIssue[] {
	const query = rawQuery.trim();
	if (!query) return issues;

	const numericQuery = query.replace(/^#/, "");
	if (/^\d+$/.test(numericQuery)) {
		const exact = issues.filter((i) => String(i.id) === numericQuery);
		const prefix = issues.filter((i) => String(i.id) !== numericQuery && String(i.id).startsWith(numericQuery));
		const seen = new Set([...exact, ...prefix].map((i) => i.id));
		const fuzzyRest = fuzzyFilter(issues, numericQuery, getIssueSearchText).filter((i) => !seen.has(i.id));
		return [...exact, ...prefix, ...fuzzyRest];
	}

	return fuzzyFilter(issues, query, getIssueSearchText);
}

function formatPlainIssueOption(issue: EnrichedIssue, idWidth: number): string {
	const idCol = `#${issue.id}`.padEnd(idWidth + 2, " ");
	const suffix = issue.tags.length > 0 ? `  [${issue.tags.join(", ")}]` : "";
	return `${idCol}${issue.title}${suffix}`;
}

class IssuePickerComponent extends Container implements Focusable {
	capturesViewportInput = true;
	private _focused = false;
	private readonly searchInput: Input;
	private readonly listContainer: Container;
	private readonly issues: EnrichedIssue[];
	private filtered: EnrichedIssue[];
	private directUrlTarget: ParsedIssueUrl | undefined;
	private selectedIndex = 0;
	private readonly idWidth: number;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly onDone: (issueSelection: string | null) => void;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(params: {
		tui: TUI;
		theme: Theme;
		keybindings: KeybindingsManager;
		forgeLabel: string;
		issues: EnrichedIssue[];
		initialQuery?: string;
		onDone: (issueSelection: string | null) => void;
	}) {
		super();
		this.tui = params.tui;
		this.theme = params.theme;
		this.keybindings = params.keybindings;
		this.issues = params.issues;
		this.filtered = params.issues;
		this.onDone = params.onDone;
		this.idWidth = Math.max(3, ...params.issues.map((i) => `#${i.id}`.length));

		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(this.theme.fg("accent", this.theme.bold(`Select ${params.forgeLabel} issue to work on`)), 1, 0),
		);

		this.searchInput = new Input({
			prompt: "  > ",
			placeholder: "Filter by #id, title, label, status, or paste an issue URL...",
			placeholderStyle: (text) => this.theme.fg("dim", text),
		});
		if (params.initialQuery) {
			this.searchInput.setValue(params.initialQuery);
			this.filtered = filterIssues(this.issues, params.initialQuery);
			this.directUrlTarget = parseIssueUrl(params.initialQuery);
		}
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));

		this.addChild(
			new Text(this.theme.fg("dim", "  ↑↓ navigate • type to filter or paste URL • enter select • esc cancel"), 0, 0),
		);
		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));

		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		if (this.filtered.length === 0) {
			if (this.directUrlTarget) {
				const target = this.directUrlTarget;
				const theme = this.theme;
				this.listContainer.addChild({
					render(width: number): string[] {
						const line = `${theme.fg("accent", "→ ")}${theme.fg("accent", theme.bold(`Open linked issue: ${target.repoPath}#${target.issueId}`))}${theme.fg("muted", `  [${target.host}]`)}`;
						return [truncateToWidth(line, width)];
					},
					invalidate(): void {},
				});
				this.listContainer.addChild(new Spacer(1));
				this.listContainer.addChild(new Text(this.theme.fg("muted", `  ${target.canonicalUrl}`), 0, 0));
				return;
			}
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching open issues"), 0, 0));
			return;
		}

		const startIndex = Math.max(
			0,
			Math.min(
				this.selectedIndex - Math.floor(MAX_PICKER_VISIBLE / 2),
				this.filtered.length - MAX_PICKER_VISIBLE,
			),
		);
		const endIndex = Math.min(startIndex + MAX_PICKER_VISIBLE, this.filtered.length);

		for (let i = startIndex; i < endIndex; i++) {
			const issue = this.filtered[i];
			if (!issue) continue;
			const isSelected = i === this.selectedIndex;
			this.listContainer.addChild(this.createRowComponent(issue, isSelected));
		}

		if (startIndex > 0 || endIndex < this.filtered.length) {
			this.listContainer.addChild(
				new Text(this.theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filtered.length})`), 0, 0),
			);
		}

		const selected = this.filtered[this.selectedIndex];
		if (selected) {
			this.listContainer.addChild(new Spacer(1));
			const meta = selected.tags.length > 0 ? ` (${selected.tags.join(" · ")})` : "";
			this.listContainer.addChild(
				new Text(this.theme.fg("muted", `  #${selected.id}: ${selected.title}${meta}`), 0, 0),
			);
		}
	}

	private createRowComponent(issue: EnrichedIssue, isSelected: boolean) {
		const theme = this.theme;
		const idText = `#${issue.id}`.padEnd(this.idWidth + 2, " ");
		const suffix = issue.tags.length > 0 ? `  [${issue.tags.join(", ")}]` : "";

		return {
			render(width: number): string[] {
				const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
				const idPart = isSelected ? theme.fg("accent", theme.bold(idText)) : theme.fg("accent", idText);
				const titlePart = isSelected ? theme.fg("accent", issue.title) : theme.fg("text", issue.title);
				const tagPart = suffix ? theme.fg("muted", suffix) : "";
				return [truncateToWidth(`${prefix}${idPart}${titlePart}${tagPart}`, width)];
			},
			invalidate(): void {},
		};
	}

	override invalidate(): void {
		this.updateList();
		super.invalidate();
	}

	handleInput(data: string): void {
		const kb = this.keybindings;

		if (kb.matches(data, "tui.select.up")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
			this.updateList();
			this.tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.select.down")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
			this.tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.select.pageUp")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = Math.max(0, this.selectedIndex - MAX_PICKER_VISIBLE);
			this.updateList();
			this.tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.select.pageDown")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = Math.min(this.filtered.length - 1, this.selectedIndex + MAX_PICKER_VISIBLE);
			this.updateList();
			this.tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.select.confirm")) {
			if (this.filtered.length === 0 && this.directUrlTarget) {
				this.onDone(this.directUrlTarget.canonicalUrl);
				return;
			}
			const selected = this.filtered[this.selectedIndex];
			if (selected) {
				this.onDone(String(selected.id));
			}
			return;
		}

		if (kb.matches(data, "tui.select.cancel")) {
			this.onDone(null);
			return;
		}

		if (kb.matches(data, "tui.input.tab")) {
			return;
		}

		const prevQuery = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const nextQuery = this.searchInput.getValue();
		if (nextQuery !== prevQuery) {
			this.filtered = filterIssues(this.issues, nextQuery);
			this.directUrlTarget = parseIssueUrl(nextQuery);
			this.selectedIndex = 0;
			this.updateList();
		}
		this.tui.requestRender();
	}
}

export default function issueWorkflowExtension(pi: ExtensionAPI) {
	let currentCwd = process.cwd();
	let currentSessionDir: string | undefined;
	const forgeCache = new Map<string, ForgeInfo>();
	const usernameCache = new Map<string, string | null>();
	let issueCache: IssueCache | undefined;
	let inflightLoad: { cwd: string; promise: Promise<IssueCache> } | undefined;
	let backgroundAbort: AbortController | undefined;

	async function listGitRemotes(cwd: string, signal?: AbortSignal): Promise<GitRemoteEntry[]> {
		const remotesOut = await execCmd(pi, "git", ["remote", "-v"], cwd, { signal, timeout: 5_000 });
		return parseGitRemotesOutput(remotesOut);
	}

	async function detectForge(cwd: string, signal?: AbortSignal): Promise<ForgeInfo> {
		const cached = forgeCache.get(cwd);
		if (cached) return cached;

		const remotes = await listGitRemotes(cwd, signal);
		const preferred = selectPreferredRemote(remotes);
		if (!preferred) {
			throw new Error("No git remotes configured in this repository");
		}
		const host = extractRemoteHost(preferred.url) ?? "unknown";

		let forge: ForgeInfo | undefined;
		if (host === "github.com" || host.includes("github")) {
			forge = { kind: "github", label: "GitHub", host, remote: preferred.name };
		} else if (host === "gitlab.com" || host.includes("gitlab")) {
			forge = { kind: "gitlab", label: "GitLab", host, remote: preferred.name };
		} else {
			const [glabProbe, ghProbe] = await Promise.all([
				pi.exec("glab", ["repo", "view", "-F", "json"], { cwd, signal, timeout: 6_000 }),
				pi.exec("gh", ["repo", "view", "--json", "name"], { cwd, signal, timeout: 6_000 }),
			]);
			if (glabProbe.code === 0) {
				forge = { kind: "gitlab", label: "GitLab", host, remote: preferred.name };
			} else if (ghProbe.code === 0) {
				forge = { kind: "github", label: "GitHub", host, remote: preferred.name };
			}
		}

		if (!forge) {
			throw new Error(`Unsupported git host "${host}" (neither glab nor gh recognized this repository)`);
		}

		forgeCache.set(cwd, forge);
		return forge;
	}

	async function resolveForgeForUrl(
		parsed: ParsedIssueUrl,
		cwd: string,
		remotes: GitRemoteEntry[],
	): Promise<{ kind: ForgeKind; label: "GitLab" | "GitHub" }> {
		if (parsed.hintedForge) {
			return {
				kind: parsed.hintedForge,
				label: parsed.hintedForge === "github" ? "GitHub" : "GitLab",
			};
		}

		const cachedLocalForge = forgeCache.get(cwd);
		if (cachedLocalForge && cachedLocalForge.host === parsed.host) {
			return { kind: cachedLocalForge.kind, label: cachedLocalForge.label };
		}

		const hasSameHostRemote = remotes.some((r) => extractRemoteHost(r.url) === parsed.host);
		if (hasSameHostRemote) {
			try {
				const localForge = await detectForge(cwd);
				if (localForge.host === parsed.host) {
					return { kind: localForge.kind, label: localForge.label };
				}
			} catch {
				// Fall through to probing external repo directly
			}
		}

		const ghRepo = `${parsed.host}/${parsed.repoPath}`;
		const [glabProbe, ghProbe] = await Promise.all([
			pi.exec("glab", ["repo", "view", parsed.repoUrl, "-F", "json"], { cwd, timeout: 6_000 }),
			pi.exec("gh", ["repo", "view", ghRepo, "--json", "name"], { cwd, timeout: 6_000 }),
		]);
		if (glabProbe.code === 0) {
			return { kind: "gitlab", label: "GitLab" };
		}
		if (ghProbe.code === 0) {
			return { kind: "github", label: "GitHub" };
		}

		throw new Error(
			`Unsupported git host "${parsed.host}" (neither glab nor gh recognized "${parsed.repoPath}")`,
		);
	}

	async function resolveIssueTarget(
		input: { issueId: string } | { parsedUrl: ParsedIssueUrl },
		cwd: string,
	): Promise<{ target: IssueWorkflowTarget; gitRemote?: string }> {
		if ("issueId" in input) {
			const forge = await detectForge(cwd);
			return {
				target: {
					id: input.issueId,
					forgeKind: forge.kind,
					forgeLabel: forge.label,
					host: forge.host,
					isExternal: false,
				},
				gitRemote: forge.remote,
			};
		}

		const { parsedUrl } = input;
		const remotes = await listGitRemotes(cwd);
		const preferredRemote = selectPreferredRemote(remotes);
		const forge = await resolveForgeForUrl(parsedUrl, cwd, remotes);
		const sameRepo = isSameRepoAsRemotes(parsedUrl, remotes);
		const repoName = path.basename(cwd);
		const externalRepoSlug = sameRepo ? undefined : computeExternalRepoSlug(parsedUrl, repoName, remotes);

		return {
			target: {
				id: parsedUrl.issueId,
				forgeKind: forge.kind,
				forgeLabel: forge.label,
				host: parsedUrl.host,
				repoPath: parsedUrl.repoPath,
				repoUrl: parsedUrl.repoUrl,
				canonicalUrl: parsedUrl.canonicalUrl,
				isExternal: !sameRepo,
				externalRepoSlug,
			},
			gitRemote: preferredRemote?.name,
		};
	}

	async function getCurrentUsername(forge: ForgeInfo, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
		const cacheKey = `${forge.kind}:${forge.host}`;
		if (usernameCache.has(cacheKey)) {
			return usernameCache.get(cacheKey) ?? undefined;
		}

		const res =
			forge.kind === "github"
				? await pi.exec("gh", ["api", "user"], { cwd, signal, timeout: 8_000 })
				: await pi.exec("glab", ["api", "user"], { cwd, signal, timeout: 8_000 });

		if (res.code !== 0) {
			usernameCache.set(cacheKey, null);
			return undefined;
		}

		try {
			if (forge.kind === "github") {
				const parsed = JSON.parse(res.stdout) as { login?: string };
				const login = parsed.login ?? null;
				usernameCache.set(cacheKey, login);
				return login ?? undefined;
			}
			const parsed = JSON.parse(res.stdout) as { username?: string };
			const username = parsed.username ?? null;
			usernameCache.set(cacheKey, username);
			return username ?? undefined;
		} catch {
			usernameCache.set(cacheKey, null);
			return undefined;
		}
	}

	async function listOpenIssuesFromForge(
		forge: ForgeInfo,
		cwd: string,
		signal?: AbortSignal,
	): Promise<NormalizedIssueSummary[]> {
		if (forge.kind === "github") {
			const out = await execCmd(
				pi,
				"gh",
				[
					"issue",
					"list",
					"--state",
					"open",
					"--limit",
					String(MAX_ISSUES),
					"--json",
					"number,title,labels,assignees,updatedAt",
				],
				cwd,
				{ signal, timeout: 15_000 },
			);
			const raw = JSON.parse(out) as GitHubIssueSummary[];
			return raw.map((item) => ({
				id: item.number,
				title: item.title,
				labels: (item.labels ?? []).map((l) => l.name).filter(Boolean),
				assignees: (item.assignees ?? []).map((a) => a.login).filter(Boolean),
				updatedAt: item.updatedAt,
			}));
		}

		const out = await execCmd(pi, "glab", ["issue", "list", "-O", "json", "-P", String(MAX_ISSUES)], cwd, {
			signal,
			timeout: 15_000,
		});
		const raw = JSON.parse(out) as GitLabIssueSummary[];
		return raw.map((item) => ({
			id: item.iid,
			title: item.title,
			labels: item.labels ?? [],
			assignees: (item.assignees ?? []).map((a) => a.username).filter(Boolean),
			updatedAt: item.updated_at,
		}));
	}

	async function viewIssueDetailFromForge(
		target: IssueWorkflowTarget,
		cwd: string,
	): Promise<NormalizedIssueDetail> {
		const { command, args } = buildForgeIssueViewArgs(target);
		const out = await execCmd(pi, command, args, cwd, { timeout: 15_000 });

		if (target.forgeKind === "github") {
			const data = JSON.parse(out) as GitHubIssueDetail;
			return {
				title: data.title.trim(),
				description: data.body ?? "",
				comments: (data.comments ?? []).map((c) => ({
					author: c.author?.login ?? "ghost",
					createdAt: c.createdAt,
					body: c.body,
				})),
			};
		}

		const data = JSON.parse(out) as GitLabIssueDetail;
		return {
			title: data.title.trim(),
			description: data.description ?? "",
			comments: (data.Notes ?? [])
				.filter((note) => !note.system)
				.map((note) => ({
					author: note.author?.username ?? "unknown",
					createdAt: note.created_at,
					body: note.body,
				})),
		};
	}

	async function assignIssueToSelf(target: IssueWorkflowTarget, cwd: string): Promise<void> {
		const { command, args } = buildForgeIssueAssignArgs(target);
		await execCmd(pi, command, args, cwd).catch(() => {});
	}

	async function fetchIssues(
		cwd: string,
		sessionDir: string | undefined,
		signal?: AbortSignal,
	): Promise<IssueCache> {
		const repoName = path.basename(cwd);
		const forge = await detectForge(cwd, signal);

		const [rawIssues, branchesRes, username, sessionMap] = await Promise.all([
			listOpenIssuesFromForge(forge, cwd, signal),
			pi.exec("git", ["branch", "-a"], { cwd, signal, timeout: 5_000 }),
			getCurrentUsername(forge, cwd, signal),
			sessionDir ? scanIssueSessions(sessionDir, repoName) : Promise.resolve(new Map<number, string>()),
		]);

		const branchIds = branchesRes.code === 0 ? extractBranchIssueIds(branchesRes.stdout) : new Set<number>();
		const sessionIds = new Set(sessionMap.keys());
		const issues = enrichAndSortIssues(rawIssues, branchIds, sessionIds, username);

		const entry: IssueCache = {
			cwd,
			forge,
			fetchedAt: Date.now(),
			issues,
		};
		issueCache = entry;
		return entry;
	}

	function loadIssuesWithCache(
		cwd: string,
		sessionDir: string | undefined,
		options?: { force?: boolean; signal?: AbortSignal },
	): Promise<IssueCache> {
		if (!options?.force && issueCache && issueCache.cwd === cwd && Date.now() - issueCache.fetchedAt < CACHE_TTL_MS) {
			return Promise.resolve(issueCache);
		}
		if (!options?.force && inflightLoad && inflightLoad.cwd === cwd) {
			return inflightLoad.promise;
		}

		const promise = fetchIssues(cwd, sessionDir, options?.signal).finally(() => {
			if (inflightLoad?.promise === promise) {
				inflightLoad = undefined;
			}
		});

		if (!options?.signal) {
			inflightLoad = { cwd, promise };
		}
		return promise;
	}

	function triggerBackgroundPreload(cwd: string, sessionDir: string | undefined): void {
		backgroundAbort?.abort();
		const controller = new AbortController();
		backgroundAbort = controller;
		void fetchIssues(cwd, sessionDir, controller.signal).catch(() => {
			// Silently ignore in unsupported repositories or when offline
		});
	}

	async function getIssueAutocompleteItems(argumentPrefix: string): Promise<AutocompleteItem[] | null> {
		if (/^#?\d+\s/.test(argumentPrefix) || looksLikeUrl(argumentPrefix)) {
			return null;
		}

		let issues: EnrichedIssue[];
		if (issueCache && issueCache.cwd === currentCwd) {
			issues = issueCache.issues;
			if (Date.now() - issueCache.fetchedAt >= CACHE_TTL_MS && !inflightLoad) {
				triggerBackgroundPreload(currentCwd, currentSessionDir);
			}
		} else {
			try {
				const loaded = await loadIssuesWithCache(currentCwd, currentSessionDir);
				issues = loaded.issues;
			} catch {
				return null;
			}
		}

		if (issues.length === 0) return null;

		const filtered = filterIssues(issues, argumentPrefix);
		if (filtered.length === 0) return null;

		const idWidth = Math.max(3, ...issues.map((i) => `#${i.id}`.length));
		return filtered.map((issue) => ({
			value: String(issue.id),
			label: formatPlainIssueOption(issue, idWidth),
		}));
	}

	pi.on("session_start", async (_event, ctx) => {
		currentCwd = ctx.sessionManager.getCwd();
		currentSessionDir = ctx.sessionManager.getSessionDir();
		if (ctx.mode !== "tui") return;

		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: ["#"],
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
				const match = textBeforeCursor.match(/^\s*\/workon\s(.*)$/);
				if (match) {
					const prefix = match[1] ?? "";
					const items = await getIssueAutocompleteItems(prefix);
					if (options.signal.aborted || !items || items.length === 0) {
						return null;
					}
					return { items, prefix };
				}
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
				if (/^\s*\/workon\s/.test(textBeforeCursor)) {
					return true;
				}
				return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));

		const gitCheck = await pi.exec("git", ["rev-parse", "--is-inside-work-tree"], {
			cwd: currentCwd,
			timeout: 2_000,
		});
		if (gitCheck.code === 0) {
			triggerBackgroundPreload(currentCwd, currentSessionDir);
		}
	});

	pi.on("session_shutdown", () => {
		backgroundAbort?.abort();
		backgroundAbort = undefined;
	});

	async function selectIssueInteractively(
		ctx: ExtensionCommandContext,
		initialQuery?: string,
	): Promise<string | undefined> {
		const cwd = ctx.sessionManager.getCwd();
		const sessionDir = ctx.sessionManager.getSessionDir();

		if (!ctx.hasUI) {
			ctx.ui.notify("Please provide an issue number", "error");
			return undefined;
		}

		if (ctx.mode !== "tui") {
			try {
				const { forge, issues } = await loadIssuesWithCache(cwd, sessionDir, { force: true });
				if (issues.length === 0) {
					ctx.ui.notify(`No open ${forge.label} issues found.`, "info");
					return undefined;
				}
				const filtered = initialQuery ? filterIssues(issues, initialQuery) : issues;
				if (filtered.length === 0) {
					ctx.ui.notify(`No open ${forge.label} issues matching "${initialQuery}".`, "info");
					return undefined;
				}
				const idWidth = Math.max(3, ...filtered.map((i) => `#${i.id}`.length));
				const options = filtered.map((i) => formatPlainIssueOption(i, idWidth));
				const choice = await ctx.ui.select(`Select ${forge.label} issue to work on`, options);
				const match = choice?.match(/^#(\d+)\b/);
				return match?.[1];
			} catch (err) {
				ctx.ui.notify(`Failed to load issues: ${getErrorMessage(err)}`, "error");
				return undefined;
			}
		}

		type LoadOutcome =
			| { status: "ok"; data: IssueCache }
			| { status: "cancelled" }
			| { status: "error"; message: string };

		const cachedForgeLabel = forgeCache.get(cwd)?.label;
		const loaderText = cachedForgeLabel ? `Loading ${cachedForgeLabel} issues...` : "Loading issues...";

		const outcome = await ctx.ui.custom<LoadOutcome>((tui, theme, _kb, done) => {
			const loader = new BorderedLoader(tui, theme, loaderText);
			loader.onAbort = () => done({ status: "cancelled" });

			loadIssuesWithCache(cwd, sessionDir, { force: true, signal: loader.signal })
				.then((data) => done({ status: "ok", data }))
				.catch((err) => {
					if (loader.signal.aborted) {
						done({ status: "cancelled" });
					} else {
						done({ status: "error", message: getErrorMessage(err) });
					}
				});

			return loader;
		});

		if (!outcome || outcome.status === "cancelled") {
			return undefined;
		}
		if (outcome.status === "error") {
			ctx.ui.notify(`Failed to load issues: ${outcome.message}`, "error");
			return undefined;
		}

		const { forge, issues } = outcome.data;
		if (issues.length === 0) {
			ctx.ui.notify(`No open ${forge.label} issues found.`, "info");
			return undefined;
		}

		const picked = await ctx.ui.custom<string | null>(
			(tui, theme, keybindings, done) =>
				new IssuePickerComponent({
					tui,
					theme,
					keybindings,
					forgeLabel: forge.label,
					issues,
					initialQuery,
					onDone: done,
				}),
			{
				blocked: { kind: "question", message: `Select ${forge.label} issue to work on` },
			},
		);

		return picked ?? undefined;
	}

	async function runWorkOnIssue(
		input: { issueId: string } | { parsedUrl: ParsedIssueUrl },
		ctx: ExtensionCommandContext,
	): Promise<void> {
		const cwd = ctx.sessionManager.getCwd();
		const repoName = path.basename(cwd);
		const initialRef = "issueId" in input ? `#${input.issueId}` : `${input.parsedUrl.repoPath}#${input.parsedUrl.issueId}`;

		ctx.ui.notify(`Evaluating workspace for issue ${initialRef}...`, "info");

		try {
			const { target, gitRemote } = await resolveIssueTarget(input, cwd);

			// 1. Fetch issue details + comments via gh or glab
			const issueData = await viewIssueDetailFromForge(target, cwd);
			const naming = buildIssueNaming(target, repoName, issueData.title);

			// 2. Format issue body and comments
			const formattedIssue = formatIssueContext({
				target,
				title: issueData.title,
				description: issueData.description,
				comments: issueData.comments,
			});

			// 3. Fetch latest remote refs, then check if a branch already exists for this issue
			if (gitRemote) {
				await execCmd(pi, "git", ["fetch", "--prune", gitRemote], cwd);
			}
			const branchesOut = await execCmd(pi, "git", ["branch", "-a"], cwd);
			const matchedBranch = findMatchingIssueBranch(branchesOut, naming.branchBase);

			let contextText = "";

			if (matchedBranch) {
				// --- CONTINUE FLOW ---
				ctx.ui.notify(`Found existing branch: ${matchedBranch.branchName}`, "info");

				if (matchedBranch.hasLocal) {
					await execCmd(pi, "git", ["checkout", matchedBranch.branchName], cwd);
				} else if (matchedBranch.remoteName) {
					await execCmd(pi, "git", ["checkout", "-t", `${matchedBranch.remoteName}/${matchedBranch.branchName}`], cwd);
				} else {
					await execCmd(pi, "git", ["checkout", matchedBranch.branchName], cwd);
				}

				if (matchedBranch.remoteName) {
					await execCmd(pi, "git", ["pull", "--ff-only", matchedBranch.remoteName, matchedBranch.branchName], cwd);
				}
				await assignIssueToSelf(target, cwd);

				const gitStatus = await execCmd(pi, "git", ["status"], cwd);
				const gitLog = await execCmd(pi, "git", ["log", "-n", "3", "--oneline"], cwd).catch(
					() => "No commits yet.",
				);

				contextText = `${formattedIssue}\n\n#### Current Git Status\n\`\`\`\n${gitStatus}\n\`\`\`\n\n#### Recent Commits\n\`\`\`\n${gitLog}\n\`\`\``;
			} else {
				// --- START FLOW ---
				const defaultBranch = await detectDefaultBranch(pi, cwd, gitRemote);

				ctx.ui.notify(
					gitRemote
						? `Updating ${defaultBranch} and starting ${naming.newBranchName}...`
						: `Starting ${naming.newBranchName} from ${defaultBranch}...`,
					"info",
				);

				await execCmd(pi, "git", ["checkout", defaultBranch], cwd);
				if (gitRemote) {
					await execCmd(pi, "git", ["pull", "--ff-only", gitRemote, defaultBranch], cwd);
				}
				await execCmd(pi, "git", ["checkout", "-b", naming.newBranchName], cwd);

				await assignIssueToSelf(target, cwd);

				contextText = formattedIssue;
			}

			// 4. Resolve the Session
			const sessionDir = ctx.sessionManager.getSessionDir();
			const sessionPath = await findSessionByPrefix(sessionDir, naming.sessionPrefix);

			if (sessionPath) {
				await ctx.switchSession(sessionPath, {
					withSession: async (sessionCtx) => {
						const currentName = sessionCtx.sessionManager.getSessionName();
						if (currentName !== naming.fullSessionName) {
							(sessionCtx.sessionManager as SessionManager).appendSessionInfo(naming.fullSessionName);
						}

						await sessionCtx.sendMessage({
							customType: "issue_setup",
							content: contextText,
							display: true,
						});
					},
				});
			} else {
				await ctx.newSession({
					setup: async (sm) => {
						sm.appendSessionInfo(naming.fullSessionName);
					},
					withSession: async (sessionCtx) => {
						await sessionCtx.sendMessage({
							customType: "issue_setup",
							content: contextText,
							display: true,
						});
					},
				});
			}
		} catch (err) {
			ctx.ui.notify(`Workflow failed: ${getErrorMessage(err)}`, "error");
		}
	}

	pi.registerCommand("workon", {
		description: "Start or continue working on a GitHub or GitLab issue (by number, filter, or URL)",
		getArgumentCompletions: (argumentPrefix) => getIssueAutocompleteItems(argumentPrefix),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const parsedUrl = parseIssueUrl(trimmed);
			if (parsedUrl) {
				await runWorkOnIssue({ parsedUrl }, ctx);
				return;
			}

			if (looksLikeUrl(trimmed)) {
				ctx.ui.notify(
					"Unsupported issue URL. Expected a GitHub (.../issues/<id>) or GitLab (.../-/issues/<id> or .../-/work_items/<id>) link.",
					"error",
				);
				return;
			}

			const directMatch = trimmed.match(/^#?(\d+)$/);
			if (directMatch?.[1]) {
				await runWorkOnIssue({ issueId: directMatch[1] }, ctx);
				return;
			}

			const picked = await selectIssueInteractively(ctx, trimmed || undefined);
			if (!picked) return;

			const pickedUrl = parseIssueUrl(picked);
			if (pickedUrl) {
				await runWorkOnIssue({ parsedUrl: pickedUrl }, ctx);
				return;
			}

			await runWorkOnIssue({ issueId: picked }, ctx);
		},
	});
}
