/** Background tasks: an un-awaited backend run whose stdin is a lifeline (see taskScript). */
import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Backend } from "./backends.js";
import { renderEnvironmentMessage } from "./presentation.js";
import { shellQuote as q } from "./process.js";

export const TASK_MESSAGE = "environment-task";
export const TASK_TOOLS = ["bash_background", "task_stop"];
/** pi.events channel with `{ running }` whenever the running set changes (goal waits on it). */
export const TASKS_EVENT = "environment:tasks";
const MAX_TASKS = 8, TAIL_LINES = 20, TAIL_BYTES = 4000, HARD_STOP_MS = 10_000;

/**
 * Runs on the execution target. The command gets its own process group and writes its log
 * next to itself. When stdin closes (task_stop, Pi exiting or crashing, a dropped SSH
 * connection) the guard TERMs that group and KILLs it 3 s later. Prints the log tail on exit,
 * bounded in bytes too: a progress bar without newlines is one huge line.
 */
export function taskScript(log: string, command: string): string {
	return [
		`log=${q(log)} cmd=${q(command)}`,
		"umask 077",
		"set -m",
		'bash -c "$cmd" >"$log" 2>&1 </dev/null &',
		"job=$!",
		'{ cat >/dev/null; kill -TERM -- -"$job"; sleep 3; kill -KILL -- -"$job"; } >/dev/null 2>&1 &',
		"guard=$!",
		'wait "$job"; code=$?',
		'kill -- -"$guard" 2>/dev/null',
		`tail -n ${TAIL_LINES} "$log" | tail -c ${TAIL_BYTES}`,
		'exit "$code"',
	].join("\n");
}

export function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
	return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
}
function short(command: string): string {
	const line = command.trim().split("\n")[0].replace(/\s+/g, " ");
	return line.length > 80 || command.trim().includes("\n") ? `${line.slice(0, 79)}…` : line;
}
/** The PI_* variables Pi's bash tool exposes, so a task sees the same session metadata. */
function sessionEnvironment(ctx: ExtensionContext): Record<string, string> {
	const env: Record<string, string> = { PI_SESSION_ID: ctx.sessionManager.getSessionId() };
	const file = ctx.sessionManager.getSessionFile();
	if (file) env.PI_SESSION_FILE = file;
	if (ctx.model) { env.PI_PROVIDER = ctx.model.provider; env.PI_MODEL = ctx.model.id; }
	if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	return env;
}

interface Outcome { code: number | null; output: string }
interface Task {
	id: string; command: string; target: string; log: string; started: number;
	release: AbortController; kill: AbortController; result: Promise<Outcome>; stopped?: boolean;
}
export interface TaskHost {
	/** Same routing and policy snapshot as the bash tool. */
	backend(command: string): Backend;
	/** The running set changed: refresh the footer. */
	changed(): void;
}
export interface Tasks {
	count(): number;
	panel(ctx: ExtensionContext): Promise<void>;
	/** Stop everything without notifying the model; returns how many were running. */
	shutdown(): number;
}

export function registerTasks(pi: ExtensionAPI, host: TaskHost): Tasks {
	const tasks = new Map<string, Task>();
	let generation = 0;
	const key = () => [...tasks.keys()].sort().join(",");
	const changed = () => { host.changed(); pi.events.emit(TASKS_EVENT, { running: tasks.size }); };
	const describe = (t: Task) => `${t.id} (${short(t.command)}; ${duration(Date.now() - t.started)}; log ${t.log} on ${t.target})`;
	const running = () => tasks.size ? `Running background tasks: ${[...tasks.values()].map(describe).join("; ")}.` : "No background tasks are running.";

	const finish = (task: Task, { code, output }: Outcome, taskGeneration: number) => {
		tasks.delete(task.id);
		if (taskGeneration !== generation) return;
		changed();
		if (task.stopped) return;
		const elapsed = duration(Date.now() - task.started);
		const tail = code === null ? "" : output.trimEnd() ? `\nLast output:\n${output.trimEnd()}` : "\nNo output.";
		pi.sendMessage({
			customType: TASK_MESSAGE, display: true,
			content: `Background task ${task.id} ${code === null ? `failed: ${output.trim()}` : `exited with code ${code}`} after ${elapsed}: ${short(task.command)}${tail}`
				+ `\nFull log: ${task.log} on ${task.target}${tasks.size ? `\n${running()}` : ""}`,
			details: { summary: `⏵ ${task.id} ${code === null ? "failed" : `exit ${code}`} · ${elapsed} · ${short(task.command)}`, tasks: key() },
		}, { triggerTurn: true, deliverAs: "steer" });
	};
	const stop = async (task: Task): Promise<Outcome> => {
		task.stopped = true;
		task.release.abort();
		const timer = setTimeout(() => task.kill.abort(), HARD_STOP_MS);
		try { return await task.result; } finally { clearTimeout(timer); tasks.delete(task.id); }
	};
	/** The task set the model last saw on this branch; compaction may have dropped it. */
	const knownKey = (branch: readonly any[]) => {
		let known = "";
		for (const entry of branch) {
			if (entry.type === "compaction" || entry.type === "branch_summary") known = "";
			const details = entry.type === "custom_message" && entry.customType === TASK_MESSAGE ? entry.details
				: entry.type === "message" && entry.message.role === "toolResult" && TASK_TOOLS.includes(entry.message.toolName) ? entry.message.details : undefined;
			const seen = (details as { tasks?: unknown } | undefined)?.tasks;
			if (typeof seen === "string") known = seen;
		}
		return known;
	};

	pi.registerMessageRenderer(TASK_MESSAGE, (message, { expanded }, theme) => renderEnvironmentMessage(message, expanded, theme));
	pi.registerTool({
		name: "bash_background", label: "Background bash",
		description: "Start a long-running shell command (dev server, watcher, long build or test suite) in the background and return at once with a task id. "
			+ "It runs on the current execution target with the same routing and access as bash. Combined stdout/stderr goes to a log file on that target; inspect it with bash (e.g. `tail -n 50 LOG`) or read. "
			+ "When the command exits you receive a message with its exit code and last output: do not poll. "
			+ "To wait for a condition, start a background `until CHECK; do sleep 2; done` loop. "
			+ "Use this instead of `&` or `nohup` in bash. Tasks stop when the session ends or reloads; stop one earlier with task_stop.",
		promptSnippet: "Run a long-running command in the background; you are notified when it exits",
		parameters: Type.Object({ command: Type.String({ description: "Shell command to run in the background" }) }),
		outputSchema: Type.Object({ id: Type.String(), log: Type.String(), target: Type.String() }),
		// Not bound to the turn's abort signal: Esc does not stop background tasks.
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (tasks.size >= MAX_TASKS) throw new Error(`Too many background tasks (${MAX_TASKS}); stop one with task_stop first. ${running()}`);
			const backend = host.backend(params.command);
			let id: string;
			do id = randomBytes(3).toString("hex"); while (tasks.has(id));
			const log = `/tmp/pi-task-${id}.log`, release = new AbortController(), kill = new AbortController(), taskGeneration = generation;
			const result = backend.run(taskScript(log, params.command), { release: release.signal, signal: kill.signal, env: sessionEnvironment(ctx) })
				.then((r): Outcome => ({ code: r.exitCode, output: r.stdout.toString() }), (e): Outcome => ({ code: null, output: e instanceof Error ? e.message : String(e) }));
			const task: Task = { id, command: params.command, target: backend.key, log, started: Date.now(), release, kill, result };
			tasks.set(id, task);
			changed();
			void result.then((outcome) => finish(task, outcome, taskGeneration));
			return {
				content: [{ type: "text", text: `Started background task ${id} on ${backend.key}. Log: ${log} (on that target). You will get a message when it exits.` }],
				structuredContent: { id, log, target: backend.key },
				// Session records keep details, not structuredContent: renderers read the id here.
				details: { id, tasks: key() },
			};
		},
		renderCall(args, theme) { return new Text(theme.fg("toolTitle", "bash_background ") + theme.fg("muted", args.command ?? ""), 0, 0); },
	});
	pi.registerTool({
		name: "task_stop", label: "Stop task",
		description: "Stop a background task started with bash_background: SIGTERM to its process group, then SIGKILL after 3 seconds. Returns its exit code and last output. An unknown id lists the running tasks.",
		promptSnippet: "Stop a background task started with bash_background",
		parameters: Type.Object({ id: Type.String({ description: "Task id returned by bash_background" }) }),
		outputSchema: Type.Object({ id: Type.String(), exit_code: Type.Union([Type.Number(), Type.Null()]), output: Type.String() }),
		async execute(_id, params) {
			const task = tasks.get(params.id);
			if (!task) throw new Error(`No running background task ${params.id}. ${running()}`);
			const { code, output } = await stop(task);
			const tail = code !== null && output.trimEnd() ? `\nLast output:\n${output.trimEnd()}` : "";
			return {
				content: [{ type: "text", text: `Stopped background task ${task.id} (${code === null ? output.trim() : `exit code ${code}`}).${tail}` }],
				structuredContent: { id: task.id, exit_code: code, output: code === null ? "" : output },
				details: { id: task.id, exit_code: code, tasks: key() },
			};
		},
		renderCall(args, theme) { return new Text(theme.fg("toolTitle", "task_stop ") + theme.fg("muted", args.id ?? ""), 0, 0); },
	});
	// Re-announce only when the model may have lost track: compaction, tree navigation,
	// codemode launches (no transcript entry), user stops, or tasks killed by a reload.
	pi.on("before_agent_start", (_event, ctx) => {
		const current = key();
		if (knownKey(ctx.sessionManager.getBranch()) === current) return;
		return { message: { customType: TASK_MESSAGE, content: running(), display: false, details: { summary: `⏵ ${tasks.size} running`, tasks: current } } };
	});

	return {
		count: () => tasks.size,
		async panel(ctx) {
			const rows = [...tasks.values()];
			const labels = rows.map((t) => `${t.id} · ${duration(Date.now() - t.started)} · ${short(t.command)} · ${t.target}`);
			if (!rows.length || !ctx.hasUI) { ctx.ui.notify(labels.join("\n") || "No background tasks are running.", "info"); return; }
			const choice = await ctx.ui.select("Background tasks — select one to stop", ["Back", ...labels]);
			const task = rows[choice ? labels.indexOf(choice) : -1];
			if (!task || !await ctx.ui.confirm("Stop task?", `${task.command}\nSIGTERM to its process group, SIGKILL after 3 s.`)) return;
			if (!tasks.has(task.id)) { ctx.ui.notify(`Task ${task.id} already finished.`, "info"); return; }
			const { code } = await stop(task);
			ctx.ui.notify(`Stopped task ${task.id} (exit ${code ?? "unknown"}).`, "info");
		},
		shutdown() {
			generation++;
			const count = tasks.size;
			for (const task of tasks.values()) { task.stopped = true; task.release.abort(); }
			tasks.clear();
			if (count) pi.events.emit(TASKS_EVENT, { running: 0 });
			return count;
		},
	};
}
