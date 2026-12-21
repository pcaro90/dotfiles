import { expect, test } from "bun:test";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import goalExtension, { replyTokens } from "../goal.js";

const usage = {
	input: 10, output: 5, cacheRead: 100, cacheWrite: 2, totalTokens: 117,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function setup() {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const sent: { message: any; options: any }[] = [];
	const listeners = new Map<string, Function[]>();
	const events = {
		emit: (name: string, data?: unknown) => { for (const listener of listeners.get(name) ?? []) listener(data); },
		on: (name: string, listener: Function) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
	};
	const sm = SessionManager.inMemory("/tmp");
	let busy = false;
	const ctx: any = {
		hasUI: false,
		isIdle: () => !busy,
		sessionManager: sm,
		ui: { notify() {} },
	};
	goalExtension({
		on: (event: string, handler: Function) => handlers.set(event, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerEntryRenderer() {},
		registerMessageRenderer() {},
		appendEntry: (type: string, data: any) => sm.appendCustomEntry(type, data),
		sendMessage: (message: any, options: any) => sent.push({ message, options }),
		events,
	} as any);
	const emit = async (event: string, data: any = {}) => handlers.get(event)!({ type: event, ...data }, ctx);
	const command = (args: string) => commands.get("goal").handler(args, ctx);
	const current = () => (sm.getBranch().filter((e) => e.type === "custom" && e.customType === "goal").at(-1) as any).data.goal;
	const preview = () => {
		const projection = sm.buildSessionProjection();
		const llmMessages = convertToLlm(projection.messages);
		return {
			contextEntries: projection.entries, contextMessages: projection.messages, llmMessages,
			pendingMessages: [],
			canContinue: llmMessages.some((m) => m.role !== "system") && llmMessages.at(-1)?.role !== "assistant",
		};
	};
	const commit = (result: any) => {
		for (const e of result?.entries ?? []) {
			if (e.type === "custom") sm.appendCustomEntry(e.customType, e.data);
			else if (e.type === "custom_message") sm.appendCustomMessageEntry(e.customType, e.content, e.display, e.details);
		}
	};
	const boundary = async (extra: any = {}) => {
		const result = await emit("agent_before_settle", { outcome: "completed", entries: [], continue: false, context: preview(), ...extra });
		commit(result);
		return result;
	};
	const start = async () => {
		busy = true;
		const systemPromptOptions = { sections: {}, selectedTools: ["read"] };
		await emit("before_agent_start", { messageType: "user", systemPromptOptions });
		await emit("agent_start");
		return systemPromptOptions;
	};
	const reply = async (withTools = true, stopReason = "stop", errorMessage?: string) => {
		const message = (content: any[], reason: string): any => ({
			role: "assistant", content, api: "openai-completions", provider: "test", model: "test",
			usage, stopReason: reason, errorMessage, timestamp: Date.now(),
		});
		if (withTools) {
			const call = message([{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "README.md" } }], "toolUse");
			sm.appendMessage(call);
			await emit("message_end", { message: call });
			sm.appendMessage({ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() });
		}
		const final = message([{ type: "text", text: "There is more work to do." }], stopReason);
		sm.appendMessage(final);
		await emit("message_end", { message: final });
		await emit("agent_end");
	};
	const settled = async (aborted = false) => {
		busy = false;
		await emit("agent_settled", { aborted });
	};
	return { handlers, tools, sent, sm, events, emit, command, current, preview, boundary, start, reply, settled };
}

async function active() {
	const app = setup();
	await app.command("Finish the documentation and verify the examples.");
	await app.start();
	return app;
}

test("goal command starts an idle run with a custom message", async () => {
	const app = await active();
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].message.customType).toBe("goal-continuation");
	expect(app.sent[0].options.triggerTurn).toBe(true);
});

test("normal assistant stop continues even when the pre-draft context cannot continue", async () => {
	const app = await active();
	await app.reply();
	expect(app.preview().canContinue).toBe(false);
	const result = await app.boundary();
	expect(result?.continue).toBe(true);
	expect(result.entries.at(-1).customType).toBe("goal-continuation");
	expect(app.preview().llmMessages.at(-1)?.role).toBe("user");
	expect(app.preview().canContinue).toBe(true);
	expect(app.current()).toMatchObject({ status: "active", tokensUsed: 34 });
});

test("successive low-level runs continue without rebuilding or filtering the prompt", async () => {
	const app = await active();
	for (let i = 0; i < 2; i++) {
		await app.reply();
		expect((await app.boundary())?.continue).toBe(true);
		await app.emit("agent_start");
	}
	expect(app.handlers.has("context")).toBe(false);
	expect(app.current().tokensUsed).toBe(68);
});

test("queued messages avoid a redundant goal continuation and preserve earlier drafts", async () => {
	const app = await active();
	await app.reply();
	const earlier = { type: "custom", customType: "other-extension", data: { ok: true } };
	const result = await app.boundary({ entries: [earlier], context: { ...app.preview(), pendingMessages: [{ role: "user", content: "Review this first." }], canContinue: true } });
	expect(result?.continue).not.toBe(true);
	expect(result.entries[0]).toEqual(earlier);
	expect(result.entries.some((e: any) => e.customType === "goal-continuation")).toBe(false);
	expect(app.current().status).toBe("active");
});

test("three consecutive runs without tools pause instead of looping forever", async () => {
	const app = await active();
	for (let i = 0; i < 3; i++) {
		await app.reply(false);
		const result = await app.boundary();
		expect(result?.continue === true).toBe(i < 2);
		await app.emit("agent_start");
	}
	expect(app.current().status).toBe("paused");
});

test("runs without tools wait for running background tasks instead of continuing or pausing", async () => {
	const app = await active();
	app.events.emit("environment:tasks", { running: 1 });
	await app.reply();
	expect((await app.boundary())?.continue).toBe(true);
	for (let i = 0; i < 4; i++) {
		await app.emit("agent_start");
		await app.reply(false);
		expect((await app.boundary())?.continue).not.toBe(true);
	}
	expect(app.current().status).toBe("active");
	// The task's exit message starts the next run; without tasks, idle runs count again.
	app.events.emit("environment:tasks", { running: 0 });
	await app.emit("agent_start");
	await app.reply(false);
	expect((await app.boundary())?.continue).toBe(true);
});

test("stopping the last task a goal waits for continues it; an exit leaves that to its message", async () => {
	const waitingGoal = async () => {
		const app = await active();
		app.events.emit("environment:tasks", { running: 2 });
		await app.reply(false);
		expect((await app.boundary())?.continue).not.toBe(true);
		await app.settled();
		app.sent.length = 0;
		return app;
	};
	const stopped = await waitingGoal();
	stopped.events.emit("environment:tasks", { running: 1, stopped: true });
	expect(stopped.sent).toHaveLength(0);
	stopped.events.emit("environment:tasks", { running: 0, stopped: true });
	expect(stopped.sent.map((s) => s.message.details.kind)).toEqual(["continue"]);

	const exited = await waitingGoal();
	exited.events.emit("environment:tasks", { running: 0 });
	expect(exited.sent).toHaveLength(0);
});

test("/goal resume continues an active goal that sits idle, but not one that is running", async () => {
	const app = await active();
	app.sent.length = 0;
	await app.command("resume");
	await app.settled();
	expect(app.sent).toHaveLength(0);
	await app.emit("session_start"); // reload: the goal is restored as active and nothing runs
	await app.command("resume");
	expect(app.sent.map((s) => s.message.details.kind)).toEqual(["continue"]);
});

test("token budget exhaustion stops continuation", async () => {
	const app = await active();
	await app.command("budget 20");
	await app.reply();
	expect((await app.boundary())?.continue).not.toBe(true);
	expect(app.current().status).toBe("budgetLimited");
});

for (const error of ["429 Too Many Requests", "Connection failed"]) {
	test(`a failed run (${error}) stops the goal as failed, whatever the cause`, async () => {
		const app = await active();
		await app.reply(false, "error", error);
		expect((await app.boundary({ outcome: "error" }))?.continue).not.toBe(true);
		expect(app.current().status).toBe("failed");
	});
}

const autoResume = (app: ReturnType<typeof setup>) => app.emit("before_agent_start", {
	messageType: "custom", message: { customType: "auto-resume" }, systemPromptOptions: { sections: {}, selectedTools: [] },
});

test("an auto-resume message reactivates a failed goal, never a paused or model-blocked one", async () => {
	const failed = await active();
	await failed.reply(false, "error", "usage limit reached");
	await failed.boundary({ outcome: "error" });
	await failed.settled();
	await autoResume(failed);
	expect(failed.current().status).toBe("active");

	const paused = await active();
	await paused.command("pause");
	await autoResume(paused);
	expect(paused.current().status).toBe("paused");

	const blocked = await active();
	await blocked.tools.get("update_goal").execute("update", { status: "blocked" }, undefined, undefined, { ...blocked, hasUI: false });
	await autoResume(blocked);
	expect(blocked.current().status).toBe("blocked");
});

test("goals saved as usageLimited by earlier versions restore as failed", async () => {
	const app = setup();
	app.sm.appendCustomEntry("goal", { version: 1, goal: { id: "legacy", objective: "Finish it.", status: "usageLimited", tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 } });
	await app.emit("session_start");
	await autoResume(app);
	expect(app.current()).toMatchObject({ id: "legacy", status: "active" });
});

for (const status of ["complete", "blocked"]) {
	test(`update_goal ${status} stops continuation`, async () => {
		const app = await active();
		await app.tools.get("update_goal").execute("update", { status }, undefined, undefined, { ...app, hasUI: false });
		await app.reply();
		expect(await app.boundary()).toBeUndefined();
		expect(app.current().status).toBe(status);
	});
}

test("user pause and abort never request continuation", async () => {
	for (const abort of [false, true]) {
		const app = await active();
		await app.reply(false, abort ? "aborted" : "stop");
		if (!abort) await app.command("pause");
		expect(await app.boundary({ outcome: abort ? "aborted" : "completed" })).toBeUndefined();
		await app.settled(abort);
		expect(app.current().status).toBe("paused");
	}
});

test("a goal set during a busy non-goal run starts fresh after settlement", async () => {
	const app = setup();
	await app.start();
	await app.command("Finish the documentation.");
	expect(app.sent).toHaveLength(0);
	await app.reply();
	expect((await app.boundary())?.continue).not.toBe(true);
	await app.settled();
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].message.details.kind).toBe("start");
});

test("reply accounting excludes cache reads", () => {
	expect(replyTokens(usage)).toBe(17);
	expect(replyTokens(undefined)).toBe(0);
});
