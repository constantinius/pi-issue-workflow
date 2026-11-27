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

const CACHE_TTL_MS = 60_000;
const MAX_ISSUES = 100;
const MAX_PICKER_VISIBLE = 10;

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
		author: { username: string };
	}>;
}

interface EnrichedIssue {
	iid: number;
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
	for (const rawLine of branchesOut.split("\n")) {
		const normalized = rawLine
			.trim()
			.replace(/^\*\s*/, "")
			.replace(/^remotes\/[^/]+\//, "");
		const match = normalized.match(/^issue\/(\d+)-/i);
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
	const isDoing = labelsLower.has("doing") || labelsLower.has("in progress");
	const isTodo = labelsLower.has("to do") || labelsLower.has("todo");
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
	rawIssues: GitLabIssueSummary[],
	branchIssueIds: Set<number>,
	sessionIssueIds: Set<number>,
	currentUser: string | undefined,
): EnrichedIssue[] {
	const enriched = rawIssues.map((raw): EnrichedIssue => {
		const title = normalizeSingleLine(raw.title);
		const labels = raw.labels ?? [];
		const labelsLower = new Set(labels.map((l) => l.toLowerCase()));
		const assignees = (raw.assignees ?? []).map((a) => a.username).filter(Boolean);
		const isAssignedToMe = currentUser !== undefined && assignees.includes(currentUser);
		const isUnassigned = assignees.length === 0;
		const hasContinue = branchIssueIds.has(raw.iid) || sessionIssueIds.has(raw.iid);

		const tags: string[] = [];
		if (hasContinue) tags.push("continue");
		if (!isAssignedToMe && !isUnassigned) {
			tags.push(...assignees.map((u) => `@${u}`));
		}
		tags.push(...labels);

		const updatedAtMs = raw.updated_at ? Date.parse(raw.updated_at) || 0 : 0;
		const priorityBucket = computePriorityBucket({
			hasContinue,
			isAssignedToMe,
			isUnassigned,
			labelsLower,
		});

		return {
			iid: raw.iid,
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
		return b.iid - a.iid;
	});

	return enriched;
}

function getIssueSearchText(issue: EnrichedIssue): string {
	return `#${issue.iid} ${issue.iid} ${issue.title} ${issue.tags.join(" ")} ${issue.assignees.join(" ")}`;
}

function filterIssues(issues: EnrichedIssue[], rawQuery: string): EnrichedIssue[] {
	const query = rawQuery.trim();
	if (!query) return issues;

	const numericQuery = query.replace(/^#/, "");
	if (/^\d+$/.test(numericQuery)) {
		const exact = issues.filter((i) => String(i.iid) === numericQuery);
		const prefix = issues.filter((i) => String(i.iid) !== numericQuery && String(i.iid).startsWith(numericQuery));
		const seen = new Set([...exact, ...prefix].map((i) => i.iid));
		const fuzzyRest = fuzzyFilter(issues, numericQuery, getIssueSearchText).filter((i) => !seen.has(i.iid));
		return [...exact, ...prefix, ...fuzzyRest];
	}

	return fuzzyFilter(issues, query, getIssueSearchText);
}

function formatPlainIssueOption(issue: EnrichedIssue, idWidth: number): string {
	const idCol = `#${issue.iid}`.padEnd(idWidth + 2, " ");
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
	private selectedIndex = 0;
	private readonly idWidth: number;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly onDone: (issueId: string | null) => void;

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
		issues: EnrichedIssue[];
		initialQuery?: string;
		onDone: (issueId: string | null) => void;
	}) {
		super();
		this.tui = params.tui;
		this.theme = params.theme;
		this.keybindings = params.keybindings;
		this.issues = params.issues;
		this.filtered = params.issues;
		this.onDone = params.onDone;
		this.idWidth = Math.max(3, ...params.issues.map((i) => `#${i.iid}`.length));

		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		this.addChild(new Text(this.theme.fg("accent", this.theme.bold("Select GitLab issue to work on")), 1, 0));

		this.searchInput = new Input({
			prompt: "  > ",
			placeholder: "Filter by #id, title, label, or status...",
			placeholderStyle: (text) => this.theme.fg("dim", text),
		});
		if (params.initialQuery) {
			this.searchInput.setValue(params.initialQuery);
			this.filtered = filterIssues(this.issues, params.initialQuery);
		}
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));

		this.addChild(
			new Text(this.theme.fg("dim", "  ↑↓ navigate • type to filter • enter select • esc cancel"), 0, 0),
		);
		this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));

		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		if (this.filtered.length === 0) {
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
				new Text(this.theme.fg("muted", `  #${selected.iid}: ${selected.title}${meta}`), 0, 0),
			);
		}
	}

	private createRowComponent(issue: EnrichedIssue, isSelected: boolean) {
		const theme = this.theme;
		const idText = `#${issue.iid}`.padEnd(this.idWidth + 2, " ");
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
			const selected = this.filtered[this.selectedIndex];
			if (selected) {
				this.onDone(String(selected.iid));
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
			this.selectedIndex = 0;
			this.updateList();
		}
		this.tui.requestRender();
	}
}

export default function issueWorkflowExtension(pi: ExtensionAPI) {
	let currentCwd = process.cwd();
	let currentSessionDir: string | undefined;
	let cachedUsername: string | null | undefined;
	let issueCache: IssueCache | undefined;
	let inflightLoad: { cwd: string; promise: Promise<EnrichedIssue[]> } | undefined;
	let backgroundAbort: AbortController | undefined;

	async function getCurrentUsername(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
		if (cachedUsername !== undefined) {
			return cachedUsername ?? undefined;
		}
		const res = await pi.exec("glab", ["api", "user"], { cwd, signal, timeout: 8_000 });
		if (res.code !== 0) {
			cachedUsername = null;
			return undefined;
		}
		try {
			const parsed = JSON.parse(res.stdout) as { username?: string };
			cachedUsername = parsed.username ?? null;
			return cachedUsername ?? undefined;
		} catch {
			cachedUsername = null;
			return undefined;
		}
	}

	async function fetchIssues(
		cwd: string,
		sessionDir: string | undefined,
		signal?: AbortSignal,
	): Promise<EnrichedIssue[]> {
		const repoName = path.basename(cwd);

		const [issuesOut, branchesRes, username, sessionMap] = await Promise.all([
			execCmd(pi, "glab", ["issue", "list", "-O", "json", "-P", String(MAX_ISSUES)], cwd, {
				signal,
				timeout: 15_000,
			}),
			pi.exec("git", ["branch", "-a"], { cwd, signal, timeout: 5_000 }),
			getCurrentUsername(cwd, signal),
			sessionDir ? scanIssueSessions(sessionDir, repoName) : Promise.resolve(new Map<number, string>()),
		]);

		const rawIssues = JSON.parse(issuesOut) as GitLabIssueSummary[];
		const branchIds = branchesRes.code === 0 ? extractBranchIssueIds(branchesRes.stdout) : new Set<number>();
		const sessionIds = new Set(sessionMap.keys());
		const issues = enrichAndSortIssues(rawIssues, branchIds, sessionIds, username);

		issueCache = {
			cwd,
			fetchedAt: Date.now(),
			issues,
		};
		return issues;
	}

	function loadIssuesWithCache(
		cwd: string,
		sessionDir: string | undefined,
		options?: { force?: boolean; signal?: AbortSignal },
	): Promise<EnrichedIssue[]> {
		if (!options?.force && issueCache && issueCache.cwd === cwd && Date.now() - issueCache.fetchedAt < CACHE_TTL_MS) {
			return Promise.resolve(issueCache.issues);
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
			// Silently ignore in non-GitLab repositories or when offline
		});
	}

	async function getIssueAutocompleteItems(argumentPrefix: string): Promise<AutocompleteItem[] | null> {
		if (/^#?\d+\s/.test(argumentPrefix)) {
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
				issues = await loadIssuesWithCache(currentCwd, currentSessionDir);
			} catch {
				return null;
			}
		}

		if (issues.length === 0) return null;

		const filtered = filterIssues(issues, argumentPrefix);
		if (filtered.length === 0) return null;

		const idWidth = Math.max(3, ...issues.map((i) => `#${i.iid}`.length));
		return filtered.map((issue) => ({
			value: String(issue.iid),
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
				const issues = await loadIssuesWithCache(cwd, sessionDir, { force: true });
				if (issues.length === 0) {
					ctx.ui.notify("No open GitLab issues found.", "info");
					return undefined;
				}
				const filtered = initialQuery ? filterIssues(issues, initialQuery) : issues;
				if (filtered.length === 0) {
					ctx.ui.notify(`No open GitLab issues matching "${initialQuery}".`, "info");
					return undefined;
				}
				const idWidth = Math.max(3, ...filtered.map((i) => `#${i.iid}`.length));
				const options = filtered.map((i) => formatPlainIssueOption(i, idWidth));
				const choice = await ctx.ui.select("Select GitLab issue to work on", options);
				const match = choice?.match(/^#(\d+)\b/);
				return match?.[1];
			} catch (err) {
				ctx.ui.notify(`Failed to load GitLab issues: ${getErrorMessage(err)}`, "error");
				return undefined;
			}
		}

		type LoadOutcome =
			| { status: "ok"; issues: EnrichedIssue[] }
			| { status: "cancelled" }
			| { status: "error"; message: string };

		const outcome = await ctx.ui.custom<LoadOutcome>((tui, theme, _kb, done) => {
			const loader = new BorderedLoader(tui, theme, "Loading GitLab issues...");
			loader.onAbort = () => done({ status: "cancelled" });

			loadIssuesWithCache(cwd, sessionDir, { force: true, signal: loader.signal })
				.then((issues) => done({ status: "ok", issues }))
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
			ctx.ui.notify(`Failed to load GitLab issues: ${outcome.message}`, "error");
			return undefined;
		}
		if (outcome.issues.length === 0) {
			ctx.ui.notify("No open GitLab issues found.", "info");
			return undefined;
		}

		const picked = await ctx.ui.custom<string | null>(
			(tui, theme, keybindings, done) =>
				new IssuePickerComponent({
					tui,
					theme,
					keybindings,
					issues: outcome.issues,
					initialQuery,
					onDone: done,
				}),
			{
				blocked: { kind: "question", message: "Select GitLab issue to work on" },
			},
		);

		return picked ?? undefined;
	}

	async function runWorkOnIssue(issueId: string, ctx: ExtensionCommandContext): Promise<void> {
		const cwd = ctx.sessionManager.getCwd();
		const repoName = path.basename(cwd);
		const sessionPrefix = `${repoName}-${issueId}`;

		ctx.ui.notify(`Evaluating workspace for issue ${issueId}...`, "info");

		try {
			// 1. Fetch JSON info via glab
			const jsonOut = await execCmd(pi, "glab", ["issue", "view", issueId, "-c", "-F", "json"], cwd, {
				timeout: 15_000,
			});
			const issueData = JSON.parse(jsonOut) as GitLabIssueDetail;

			const issueTitle = issueData.title.trim();
			const slugifiedTitle = issueTitle
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "");
			const fullSessionName = `${sessionPrefix}: ${issueTitle}`;

			// 2. Format issue body and comments
			let formattedIssue = `### Issue #${issueId}: ${issueTitle}\n\n**Description:**\n${issueData.description ?? ""}\n`;

			if (issueData.Notes && issueData.Notes.length > 0) {
				formattedIssue += `\n**Comments:**\n`;
				for (const note of issueData.Notes) {
					if (!note.system) {
						formattedIssue += `\n---\n**@${note.author.username}** (${new Date(note.created_at).toLocaleString()}):\n${note.body}\n`;
					}
				}
			}

			// 3. Check if a branch already exists for this issue
			const branchesOut = await execCmd(pi, "git", ["branch", "-a"], cwd);
			const branches = branchesOut.split("\n").filter((b) => b.toLowerCase().includes(`issue/${issueId}-`));

			const isContinuing = branches.length > 0;
			let contextText = "";

			if (isContinuing) {
				// --- CONTINUE FLOW ---
				const branchName = branches[0].trim().replace(/^\*\s*/, "").replace("remotes/origin/", "");
				ctx.ui.notify(`Found existing branch: ${branchName}`, "info");

				await execCmd(pi, "git", ["checkout", branchName], cwd);
				await execCmd(pi, "git", ["pull"], cwd).catch(() => {});
				await execCmd(pi, "glab", ["issue", "update", issueId, "--assignee", "@me"], cwd).catch(() => {});

				const gitStatus = await execCmd(pi, "git", ["status"], cwd);
				const gitLog = await execCmd(pi, "git", ["log", "-n", "3", "--oneline"], cwd).catch(
					() => "No commits yet.",
				);

				contextText = `${formattedIssue}\n\n#### Current Git Status\n\`\`\`\n${gitStatus}\n\`\`\`\n\n#### Recent Commits\n\`\`\`\n${gitLog}\n\`\`\``;
			} else {
				// --- START FLOW ---
				ctx.ui.notify(`Starting new branch for issue ${issueId}...`, "info");

				const branchName = `issue/${issueId}-${slugifiedTitle}`;

				await execCmd(pi, "git", ["checkout", "main"], cwd);
				await execCmd(pi, "git", ["pull"], cwd).catch(() => {});
				await execCmd(pi, "git", ["checkout", "-b", branchName], cwd);

				await execCmd(pi, "glab", ["issue", "update", issueId, "--assignee", "@me"], cwd).catch(() => {});

				contextText = formattedIssue;
			}

			// 4. Resolve the Session
			const sessionDir = ctx.sessionManager.getSessionDir();
			const sessionPath = await findSessionByPrefix(sessionDir, sessionPrefix);

			if (sessionPath) {
				await ctx.switchSession(sessionPath, {
					withSession: async (sessionCtx) => {
						const currentName = sessionCtx.sessionManager.getSessionName();
						if (currentName !== fullSessionName) {
							(sessionCtx.sessionManager as SessionManager).appendSessionInfo(fullSessionName);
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
						sm.appendSessionInfo(fullSessionName);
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
		description: "Start or continue working on a GitLab issue",
		getArgumentCompletions: (argumentPrefix) => getIssueAutocompleteItems(argumentPrefix),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const directMatch = trimmed.match(/^#?(\d+)$/);

			let issueId = directMatch?.[1];
			if (!issueId) {
				issueId = await selectIssueInteractively(ctx, trimmed || undefined);
				if (!issueId) return;
			}

			await runWorkOnIssue(issueId, ctx);
		},
	});
}
