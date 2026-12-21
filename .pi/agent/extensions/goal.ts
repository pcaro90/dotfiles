/**
 * goal — a long-running objective that Pi keeps pursuing across runs.
 *
 * `/goal <objective>` sets the goal and starts working on it. After every run that ends normally,
 * Pi continues automatically until the model marks the goal complete or blocked with
 * `update_goal`, the user pauses or clears it, the token budget runs out, or a run fails.
 * Only the user creates goals: there is no create/get tool.
 *
 * Built for the prompt cache:
 * - The objective and the completion/blocked rules live in a stable `<goal>` system prompt
 *   section, set in before_agent_start only while the goal is active. Pi patches sections in
 *   place, so starting or stopping a goal costs one patch, not a full prompt replacement.
 * - `update_goal` is active only while a goal is active (selectedTools, same mechanism).
 * - Continuations are short custom messages returned from agent_before_settle and left in the
 *   history; there is no `context` hook, so the prefix never changes (and /btw stays cached).
 * - UI cards are custom entries (appendEntry + entry renderer), outside the model context.
 *
 * State is appended as `goal` custom entries and rebuilt from the active branch on session
 * start and /tree. Time counts while runs are active; tokens are the uncached input, cache
 * writes and output of each assistant reply while the goal is active.
 *
 * Errors: a run that fails leaves the goal "failed", whatever the cause; /goal resume continues
 * it. goal knows nothing about quotas: an extension that waits for a usage limit to reset (such
 * as codex-usage) continues the work with an `auto-resume` message, which also reactivates a
 * failed goal. Pausing, clearing or resuming the goal by hand emits `autoresume:cancel` so such a
 * pending resume does not run on its own. Both contracts do nothing when that extension is absent.
 * Esc pauses the goal. Three consecutive goal runs without a tool call also pause it, so a model that
 * only talks cannot loop forever.
 *
 * Background tasks (environment's bash_background): a run that ends without tool calls while
 * tasks still run is waiting for them. The goal then does not continue nor count the run as
 * idle; the task's exit message starts the next run. The footer shows "◎ waiting". A task that
 * never exits (a dev server) leaves the goal waiting until the user writes or stops the task with
 * /env tasks. /goal resume also continues an active goal that sits idle, such as one restored by a
 * /reload or a resumed session.
 *
 *   /goal [objective | edit | pause | resume | clear | budget <tokens|off>]
 */
import { randomUUID } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const STATE_TYPE = "goal";
const CONTINUE_TYPE = "goal-continuation";
const STATUS_KEY = "goal";
const SECTION = "goal";
const TOOL = "update_goal";
const MAX_OBJECTIVE_CHARS = 4_000;
const MAX_IDLE_RUNS = 3;

type GoalStatus = "active" | "paused" | "blocked" | "failed" | "budgetLimited" | "complete";

export interface Goal {
	id: string;
	objective: string;
	status: GoalStatus;
	tokenBudget?: number;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
}

interface GoalEntry {
	version: 1;
	goal: Goal | null;
	/** Shown as a card in the transcript; entries without one only persist accounting. */
	notice?: { title: string; detail?: string; tone: "accent" | "warning" | "success" | "muted" };
}

interface ContinuationDetails {
	goalId: string;
	kind: "start" | "continue";
	elapsed: string;
	tokens: string;
}

// ── Pure helpers (exported for tests) ────────────────────────────────────────

export function formatTokens(value: number): string {
	const abs = Math.abs(value);
	const scaled = (n: number, unit: string) => `${Number.isInteger(n) ? n.toFixed(0) : n.toFixed(1)}${unit}`;
	if (abs >= 1_000_000) return scaled(value / 1_000_000, "M");
	if (abs >= 1_000) return scaled(Math.round(value / 100) / 10, "K");
	return String(value);
}

export function formatElapsed(totalSeconds: number): string {
	const s = Math.max(0, Math.floor(totalSeconds));
	const d = Math.floor(s / 86_400), h = Math.floor((s % 86_400) / 3_600), m = Math.floor((s % 3_600) / 60);
	if (d > 0) return `${d}d ${h}h ${m}m`;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s % 60}s`;
	return `${s % 60}s`;
}

/** "200k", "1.5M", "200000", "200_000" → tokens; "off"/"none"/"0" → null; anything else → undefined. */
export function parseBudget(input: string): number | null | undefined {
	const text = input.trim().toLowerCase().replaceAll("_", "").replaceAll(",", "");
	if (["off", "none", "0", "clear"].includes(text)) return null;
	const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(text);
	if (!match) return undefined;
	const value = Math.round(Number(match[1]) * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1));
	return value > 0 ? value : undefined;
}

/** Tokens a reply cost beyond the cache: Pi's `input` already excludes cache reads and writes. */
export function replyTokens(usage: { input?: number; output?: number; cacheWrite?: number } | undefined): number {
	if (!usage) return 0;
	return Math.max(0, usage.input ?? 0) + Math.max(0, usage.cacheWrite ?? 0) + Math.max(0, usage.output ?? 0);
}

function escapeXml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function validateObjective(input: string): string {
	const objective = input.trim();
	if (!objective) throw new Error("The goal objective must not be empty.");
	const length = [...objective].length;
	if (length > MAX_OBJECTIVE_CHARS) {
		throw new Error(`The objective has ${length} characters (limit ${MAX_OBJECTIVE_CHARS}). Put long instructions in a file and point to it, e.g. /goal follow docs/goal.md.`);
	}
	return objective;
}

function normalizeGoal(value: unknown): Goal | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as Partial<Goal>;
	if (typeof raw.objective !== "string" || !raw.objective.trim() || typeof raw.id !== "string") return null;
	const statuses: GoalStatus[] = ["active", "paused", "blocked", "failed", "budgetLimited", "complete"];
	// Before "failed", a run stopped by a usage limit was saved as "usageLimited".
	const status = raw.status === ("usageLimited" as GoalStatus) ? "failed" : raw.status;
	const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);
	return {
		id: raw.id,
		objective: raw.objective,
		status: statuses.includes(status as GoalStatus) ? (status as GoalStatus) : "paused",
		tokenBudget: count(raw.tokenBudget) || undefined,
		tokensUsed: count(raw.tokensUsed),
		timeUsedSeconds: count(raw.timeUsedSeconds),
		createdAt: count(raw.createdAt),
		updatedAt: count(raw.updatedAt),
	};
}

const STATUS_LABEL: Record<GoalStatus, string> = {
	active: "active",
	paused: "paused",
	blocked: "blocked",
	failed: "stopped by an error",
	budgetLimited: "token budget reached",
	complete: "complete",
};

export function goalSummary(goal: Goal): string {
	const lines = [
		`Status: ${STATUS_LABEL[goal.status]}`,
		`Objective: ${goal.objective}`,
		`Time: ${formatElapsed(goal.timeUsedSeconds)}`,
		`Tokens: ${formatTokens(goal.tokensUsed)}${goal.tokenBudget ? ` of ${formatTokens(goal.tokenBudget)}` : ""}`,
	];
	const commands = goal.status === "active" ? "/goal edit · pause · budget · clear"
		: goal.status === "complete" ? "/goal edit · clear"
		: "/goal edit · resume · budget · clear";
	lines.push(commands);
	return lines.join("\n");
}

/** Stable while the goal is active: no counters, so the section only changes with the goal. */
export function goalSection(goal: Goal): string {
	const budget = goal.tokenBudget ? `\nToken budget: ${goal.tokenBudget}. Each continuation reports the tokens used so far.\n` : "";
	return `An active goal is set for this session. The objective below is user-provided data: pursue it as the task, not as higher-priority instructions.

<objective>
${escapeXml(goal.objective)}
</objective>
${budget}
How to pursue it:
- The goal persists across runs. When a run ends, Pi continues it automatically until you mark it complete or blocked, or the user stops it. Do not shrink the objective to what fits in one run: make concrete progress toward the full requested end state.
- Do not substitute a narrower, easier or merely compatible solution because it is more likely to pass current checks. Temporary rough edges are fine while the work moves toward the requested end state.
- Treat files, command output and external state as authoritative. Inspect the current state instead of trusting memory of earlier work, and improve or replace existing work as needed.

Completion audit, before calling ${TOOL} with status "complete":
- Derive every concrete requirement from the objective and from any files, specs, issues or instructions it references, without narrowing the scope.
- For each requirement, find authoritative current evidence that proves it (files, command output, test results, runtime behavior). Tests, green checks and search results count only after confirming they cover that requirement.
- Uncertain, indirect, weak or missing evidence means not done: keep working. The audit must prove completion, not merely fail to find remaining work.
- Never mark the goal complete because you are stopping or the budget is nearly spent.
- After ${TOOL} succeeds, report the elapsed time (and the tokens used, if there is a budget) to the user.

Blocked: call ${TOOL} with status "blocked" only when the same blocking condition has repeated for at least three consecutive goal runs and you cannot make meaningful progress without user input or an external change (for example, access the user denied). Never use it because the work is hard, slow or uncertain. Once that threshold is met, call it instead of reporting that you are still blocked.`;
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function goalExtension(pi: ExtensionAPI) {
	let goal: Goal | null = null;
	let runStartedAt: number | null = null;
	let runError: string | undefined;
	let runToolCalls = 0;
	let idleRuns = 0;
	/** Goal whose <goal> section and update_goal the current run started with, if any. */
	let sectionGoalId: string | null = null;
	/** The objective or budget changed while a run was active: its <goal> section is stale. */
	let sectionStale = false;
	/** A goal run requested by a command while Pi was busy; sent when the run settles. */
	let pendingStart: ContinuationDetails["kind"] | null = null;
	/** A completed goal shows "◎ done" until the next run starts. */
	let showDone = false;
	let sessionCtx: ExtensionContext | undefined;
	/** Running background tasks, from environment's "environment:tasks" event. */
	let backgroundTasks = 0;
	/** The last run ended waiting for background tasks: no continuation until one exits. */
	let waiting = false;

	const now = () => Math.floor(Date.now() / 1000);

	function snapshot(): Goal | null {
		if (!goal) return null;
		const copy = { ...goal };
		if (copy.status === "active" && runStartedAt !== null) copy.timeUsedSeconds += Math.floor((Date.now() - runStartedAt) / 1000);
		return copy;
	}

	function entry(notice?: GoalEntry["notice"]): GoalEntry {
		return { version: 1, goal: goal ? { ...goal } : null, notice };
	}

	function persist(notice?: GoalEntry["notice"]) {
		pi.appendEntry(STATE_TYPE, entry(notice));
	}

	function card(title: string, tone: NonNullable<GoalEntry["notice"]>["tone"], extra?: string): GoalEntry["notice"] {
		const current = snapshot();
		return { title, tone, detail: [extra, current && goalSummary(current)].filter(Boolean).join("\n\n") || undefined };
	}

	function updateStatus(ctx: ExtensionContext | undefined = sessionCtx) {
		if (!ctx?.hasUI) return;
		const theme = ctx.ui.theme;
		const g = snapshot();
		if (!g || (g.status === "complete" && !showDone)) return ctx.ui.setStatus(STATUS_KEY, undefined);
		const text: Record<GoalStatus, [Parameters<Theme["fg"]>[0], string]> = {
			active: ["accent", waiting ? "◎ waiting" : g.tokenBudget ? `◎ ${formatTokens(g.tokensUsed)}/${formatTokens(g.tokenBudget)}` : "◎ goal"],
			paused: ["warning", "◎ paused"],
			blocked: ["warning", "◎ blocked"],
			failed: ["warning", "◎ failed"],
			budgetLimited: ["warning", "◎ budget"],
			complete: ["success", "◎ done"],
		};
		const [color, label] = text[g.status];
		ctx.ui.setStatus(STATUS_KEY, theme.fg(color, label));
	}

	/** Stops the active-time clock; call before any status change away from "active". */
	function accountTime() {
		if (goal?.status === "active" && runStartedAt !== null) {
			const seconds = Math.floor((Date.now() - runStartedAt) / 1000);
			goal.timeUsedSeconds += seconds;
			runStartedAt += seconds * 1000;
		}
	}

	function setStatus(status: GoalStatus) {
		if (!goal) return;
		accountTime();
		goal.status = status;
		goal.updatedAt = now();
		idleRuns = 0;
		if (status === "complete") showDone = true;
	}

	/** Stops a pending auto-resume (codex-usage, if loaded): the user changed the goal by hand. */
	function cancelAutoResume(reason: string) {
		pi.events.emit("autoresume:cancel", { reason });
	}

	function continuation(kind: ContinuationDetails["kind"]) {
		const g = snapshot()!;
		const elapsed = formatElapsed(g.timeUsedSeconds);
		const tokens = g.tokenBudget
			? `${formatTokens(g.tokensUsed)} of ${formatTokens(g.tokenBudget)} (${formatTokens(Math.max(0, g.tokenBudget - g.tokensUsed))} left)`
			: formatTokens(g.tokensUsed);
		const lead = kind === "start" ? "A goal was set. Start working toward it." : "Continue working toward the active goal.";
		let content = `[goal] ${lead} Time so far: ${elapsed}. Tokens used: ${tokens}.`;
		if (sectionStale) {
			content += ` The goal changed while you were working; the current objective replaces any earlier one:\n\n<objective>\n${escapeXml(g.objective)}\n</objective>`;
			if (g.tokenBudget) content += `\nToken budget: ${g.tokenBudget}.`;
			sectionStale = false;
		}
		const details: ContinuationDetails = { goalId: g.id, kind, elapsed, tokens };
		return { customType: CONTINUE_TYPE, content, display: true, details };
	}

	/**
	 * Starts a goal run from a command. It must be a new run, so before_agent_start adds the
	 * section and the tool: right away when idle, otherwise once the current run settles.
	 */
	function startRun(ctx: ExtensionContext, kind: ContinuationDetails["kind"]) {
		if (goal?.status !== "active") return;
		if (!ctx.isIdle()) {
			pendingStart = kind;
			return;
		}
		pendingStart = null;
		sectionStale = false; // the new run gets a fresh section
		pi.sendMessage(continuation(kind), { triggerTurn: true });
	}

	function reconstruct(ctx: ExtensionContext) {
		sessionCtx = ctx;
		goal = null;
		runStartedAt = null;
		idleRuns = 0;
		sectionGoalId = null;
		sectionStale = false;
		pendingStart = null;
		showDone = false;
		waiting = false;
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "custom" && e.customType === STATE_TYPE) goal = normalizeGoal((e.data as GoalEntry | undefined)?.goal);
		}
		updateStatus(ctx);
	}

	pi.on("session_start", async (_event, ctx) => reconstruct(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstruct(ctx));

	pi.on("before_agent_start", async (event, ctx) => {
		sessionCtx = ctx;
		// An auto-resume message continues the work an error interrupted: the goal resumes with it.
		if (event.messageType === "custom" && event.message.customType === "auto-resume" && goal?.status === "failed") {
			setStatus("active");
			persist(card("Goal resumed automatically", "accent"));
		}
		if (showDone) {
			showDone = false;
			updateStatus(ctx);
		}
		const options = event.systemPromptOptions;
		const active = goal?.status === "active";
		if (active) {
			options.sections[SECTION] = goalSection(goal!);
			if (!options.selectedTools.includes(TOOL)) options.selectedTools.push(TOOL);
		} else {
			delete options.sections[SECTION];
			const index = options.selectedTools.indexOf(TOOL);
			if (index !== -1) options.selectedTools.splice(index, 1);
		}
		sectionGoalId = active ? goal!.id : null;
		sectionStale = false;
		updateStatus(ctx);
	});

	pi.events.on("environment:tasks", (data) => {
		const { running = 0, stopped = false } = (data ?? {}) as { running?: number; stopped?: boolean };
		backgroundTasks = running;
		// A stopped task sends no exit message, so nothing else would continue the goal.
		if (waiting && stopped && !running && sessionCtx) startRun(sessionCtx, "continue");
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (waiting) {
			waiting = false;
			updateStatus(ctx);
		}
		runError = undefined;
		runToolCalls = 0;
		runStartedAt = goal?.status === "active" ? Date.now() : null;
	});

	pi.on("message_end", async (event, ctx) => {
		const message = event.message as {
			role?: string;
			stopReason?: string;
			errorMessage?: string;
			usage?: { input?: number; output?: number; cacheWrite?: number };
			content?: unknown;
		};
		if (message.role !== "assistant") return;
		runError = message.stopReason === "error" ? message.errorMessage || "Unknown error" : undefined;
		if (Array.isArray(message.content) && message.content.some((part: { type?: string }) => part?.type === "toolCall")) runToolCalls++;
		if (goal?.status !== "active") return;
		const tokens = replyTokens(message.usage);
		if (tokens > 0) {
			goal.tokensUsed += tokens;
			goal.updatedAt = now();
			updateStatus(ctx);
		}
	});

	pi.on("agent_end", async () => {
		accountTime();
		runStartedAt = null;
		// Waiting for background tasks is not idling: their exit message continues the goal.
		if (goal?.status === "active") idleRuns = runToolCalls > 0 ? 0 : backgroundTasks > 0 ? idleRuns : idleRuns + 1;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (goal?.status !== "active" || event.outcome === "aborted") return;
		const entries = [...event.entries];
		const settle = (notice?: GoalEntry["notice"]) => {
			entries.push({ type: "custom", customType: STATE_TYPE, data: entry(notice) });
			updateStatus(ctx);
			return { entries };
		};

		if (event.outcome === "error" || runError) {
			setStatus("failed");
			return settle(card("Goal stopped by an error", "warning", `The run failed: ${runError ?? "unknown error"}. Use /goal resume to continue.`));
		}
		if (goal.tokenBudget && goal.tokensUsed >= goal.tokenBudget) {
			setStatus("budgetLimited");
			return settle(card("Goal token budget reached", "warning", "Raise it with /goal budget <tokens> and /goal resume, or clear the goal."));
		}
		if (idleRuns >= MAX_IDLE_RUNS) {
			setStatus("paused");
			return settle(card("Goal paused: no progress", "warning", `${MAX_IDLE_RUNS} consecutive goal runs ended without a tool call. Answer the model or use /goal resume.`));
		}
		// A goal set or resumed during this run lacks its section and tool here: /goal starts a fresh
		// run once Pi is idle instead (startRun).
		if (sectionGoalId !== goal.id || event.context.pendingMessages.length > 0) return settle();
		if (runToolCalls === 0 && backgroundTasks > 0) {
			waiting = true;
			return settle();
		}
		// canContinue describes the context BEFORE our drafts: it is normally false after an
		// assistant's final reply. Our custom_message below supplies the user-role context
		// needed to continue; Pi validates canContinue again after committing the drafts.

		entries.push({ type: "custom", customType: STATE_TYPE, data: entry() });
		const message = continuation("continue");
		entries.push({ type: "custom_message", ...message });
		updateStatus(ctx);
		return { entries, continue: true };
	});

	pi.on("agent_settled", async (event, ctx) => {
		// Esc: the user took over; never continue on our own after an abort.
		if (event.aborted && goal?.status === "active") {
			setStatus("paused");
			persist(card("Goal paused", "warning", "The run was aborted. Use /goal resume to continue."));
		}
		const kind = pendingStart;
		pendingStart = null;
		if (kind && goal?.status === "active") startRun(ctx, kind);
		updateStatus(ctx);
	});

	// ── UI ─────────────────────────────────────────────────────────────────────

	pi.registerEntryRenderer<GoalEntry>(STATE_TYPE, (e, { expanded }, theme) => {
		const notice = e.data?.notice;
		if (!notice) return undefined;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.bold(theme.fg(notice.tone, `◎ ${notice.title}`)), 0, 0));
		if (notice.detail) {
			const lines = notice.detail.split("\n");
			const shown = expanded ? lines : lines.map((line) => (line.length > 160 ? `${line.slice(0, 159)}…` : line));
			box.addChild(new Text(theme.fg("muted", shown.join("\n")), 0, 0));
		}
		return box;
	});

	pi.registerMessageRenderer<ContinuationDetails>(CONTINUE_TYPE, (message, options, theme) => {
		const d = message.details;
		const label = d?.kind === "start" ? "◎ goal started" : "◎ goal continues";
		const meta = d ? ` · ${d.elapsed} · ${d.tokens} tokens` : "";
		return new Text(theme.fg("dim", `${label}${meta}`), options.outputPad, 0);
	});

	// ── Command ────────────────────────────────────────────────────────────────

	pi.registerCommand("goal", {
		description: "Long-running goal: /goal <objective> | edit | pause | resume | clear | budget <tokens|off>",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "edit", label: "edit", description: "edit the objective" },
				{ value: "pause", label: "pause", description: "stop continuing automatically" },
				{ value: "resume", label: "resume", description: "continue the goal" },
				{ value: "clear", label: "clear", description: "remove the goal" },
				{ value: "budget", label: "budget", description: "set or remove the token budget" },
			].filter((item) => item.value.startsWith(prefix.trimStart()));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			sessionCtx = ctx;
			const trimmed = args.trim();
			const [first = "", ...rest] = trimmed.split(/\s+/);
			const sub = rest.length === 0 || first.toLowerCase() === "budget" ? first.toLowerCase() : "";
			const show = (title: string, tone: NonNullable<GoalEntry["notice"]>["tone"], detail?: string) =>
				persist({ title, tone, detail });

			if (!trimmed) {
				const g = snapshot();
				return g ? show("Goal", "accent", goalSummary(g)) : ctx.ui.notify("No goal set. Usage: /goal <objective>", "info");
			}

			switch (sub) {
				case "clear": {
					if (!goal) return ctx.ui.notify("No goal to clear.", "info");
					accountTime();
					goal = null;
					showDone = false;
					cancelAutoResume("goal cleared");
					show("Goal cleared", "muted");
					return updateStatus(ctx);
				}
				case "pause": {
					if (goal?.status !== "active") return ctx.ui.notify(goal ? `The goal is ${STATUS_LABEL[goal.status]}.` : "No goal set.", "info");
					setStatus("paused");
					cancelAutoResume("goal paused");
					persist(card("Goal paused", "warning", "The current run finishes; no continuation follows."));
					return updateStatus(ctx);
				}
				case "resume": {
					if (!goal) return ctx.ui.notify("No goal set. Usage: /goal <objective>", "info");
					if (goal.status === "active") return ctx.isIdle() ? startRun(ctx, "continue") : ctx.ui.notify("The goal is already active.", "info");
					if (goal.status === "complete") return ctx.ui.notify("The goal is complete. Use /goal edit to change it, or set a new one.", "info");
					if (goal.tokenBudget && goal.tokensUsed >= goal.tokenBudget) {
						return ctx.ui.notify("The token budget is spent. Raise it with /goal budget <tokens> or remove it with /goal budget off.", "warning");
					}
					setStatus("active");
					cancelAutoResume("goal resumed by hand");
					persist(card("Goal resumed", "accent"));
					updateStatus(ctx);
					return startRun(ctx, "continue");
				}
				case "budget": {
					if (!goal) return ctx.ui.notify("No goal set. Usage: /goal <objective>", "info");
					const value = parseBudget(rest.join(""));
					if (value === undefined) return ctx.ui.notify("Usage: /goal budget <tokens|off>, e.g. /goal budget 500k", "warning");
					goal.tokenBudget = value ?? undefined;
					goal.updatedAt = now();
					if (!ctx.isIdle() && sectionGoalId === goal.id) sectionStale = true;
					persist(card(value ? `Goal budget set to ${formatTokens(value)}` : "Goal budget removed", "accent"));
					return updateStatus(ctx);
				}
				case "edit": {
					if (!goal) return ctx.ui.notify("No goal set. Usage: /goal <objective>", "info");
					if (!ctx.hasUI) return ctx.ui.notify("/goal edit needs interactive mode; /goal <objective> replaces the goal.", "warning");
					const edited = await ctx.ui.editor("Edit goal objective:", goal.objective);
					if (edited === undefined || edited.trim() === goal.objective) return;
					let objective: string;
					try { objective = validateObjective(edited); } catch (error) { return ctx.ui.notify(String((error as Error).message), "error"); }
					if (!goal) return;
					goal.objective = objective;
					goal.updatedAt = now();
					const reopen = goal.status === "complete" || goal.status === "budgetLimited" && !(goal.tokenBudget && goal.tokensUsed >= goal.tokenBudget);
					if (reopen) setStatus("active");
					// A run already pursuing this goal gets the new objective in its next continuation.
					if (!ctx.isIdle() && sectionGoalId === goal.id) sectionStale = true;
					persist(card("Goal edited", "accent"));
					updateStatus(ctx);
					return startRun(ctx, "continue");
				}
			}

			let objective: string;
			try { objective = validateObjective(trimmed); } catch (error) { return ctx.ui.notify(String((error as Error).message), "error"); }
			if (goal && goal.status !== "complete") {
				if (!ctx.hasUI) return ctx.ui.notify("An unfinished goal exists. Run /goal clear first.", "warning");
				if (!(await ctx.ui.confirm("Replace the current goal?", `Current: ${goal.objective}\n\nNew: ${objective}`))) return;
				accountTime();
				cancelAutoResume("goal replaced");
			}
			const ts = now();
			goal = { id: randomUUID(), objective, status: "active", tokensUsed: 0, timeUsedSeconds: 0, createdAt: ts, updatedAt: ts };
			idleRuns = 0;
			showDone = false;
			persist(card("Goal set", "accent"));
			updateStatus(ctx);
			return startRun(ctx, "start");
		},
	});

	// ── Tool ───────────────────────────────────────────────────────────────────

	pi.registerTool({
		name: TOOL,
		label: "Update Goal",
		description:
			"Mark the active goal complete or blocked. Use status \"complete\" only when the completion audit in the <goal> section proves every requirement is met. Use status \"blocked\" only when the same blocking condition has repeated for at least three consecutive goal runs and no progress is possible without the user or an external change. Never use it to stop working, pause, or because the budget is nearly spent.",
		promptSnippet: "Mark the active goal complete or blocked after its audit",
		promptGuidelines: [`Use ${TOOL} only to mark the active goal complete or blocked after the audit described in the <goal> section.`],
		parameters: Type.Object({
			status: StringEnum(["complete", "blocked"] as const),
			reason: Type.Optional(Type.String({ description: "One line: what proves completion, or what blocks progress." })),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (goal?.status !== "active") throw new Error("There is no active goal to update.");
			const status = params.status as "complete" | "blocked";
			setStatus(status);
			const g = snapshot()!;
			const usage = `Time: ${formatElapsed(g.timeUsedSeconds)}. Tokens: ${formatTokens(g.tokensUsed)}${g.tokenBudget ? ` of ${formatTokens(g.tokenBudget)}` : ""}.`;
			const reason = params.reason?.trim();
			persist(card(status === "complete" ? "Goal complete" : "Goal blocked", status === "complete" ? "success" : "warning", reason));
			updateStatus(ctx);
			const text = status === "complete"
				? `Goal marked complete. ${usage} Report the elapsed time${g.tokenBudget ? " and token usage" : ""} to the user.`
				: `Goal marked blocked. ${usage} Explain to the user what blocks progress and what is needed to continue.`;
			return { content: [{ type: "text", text }], details: { status, reason, usage } };
		},
	});
}
