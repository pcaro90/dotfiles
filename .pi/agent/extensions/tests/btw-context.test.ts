import { expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Message, SystemMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import btw, { mainContext, omitsDocs, trimIncompleteTurn, withoutDocs } from "../btw.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const system = (sections: Record<string, string>): SystemMessage => ({ role: "system", content: "", sections, timestamp: 1 });
const assistant = (text: string, calls: string[] = []): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }, ...calls.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: id } }))],
	api: "openai-completions", provider: "test", model: "test", usage, stopReason: calls.length ? "toolUse" : "stop", timestamp: 1,
});
const result = (id: string): ToolResultMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 });

test("trimIncompleteTurn keeps finished turns and answered tool calls", () => {
	const done = [user("a"), assistant("", ["1", "2"]), result("1"), result("2"), assistant("done")];
	expect(trimIncompleteTurn(done)).toEqual(done);
	const answered = [user("a"), assistant("", ["1"]), result("1")];
	expect(trimIncompleteTurn(answered)).toEqual(answered);
});

test("trimIncompleteTurn drops an assistant turn whose tool calls are still running", () => {
	const head = [user("a"), assistant("", ["1"]), result("1")];
	expect(trimIncompleteTurn([...head, assistant("", ["2", "3"])])).toEqual(head);
	expect(trimIncompleteTurn([...head, assistant("", ["2", "3"]), result("2")])).toEqual(head);
	expect(trimIncompleteTurn([user("only")])).toEqual([user("only")]);
});

test("withoutDocs removes only the docs section from system messages", () => {
	const messages = [system({ tools: "<tools/>", docs: "<docs/>", cwd: "<cwd/>" }), user("a"), system({ cwd: "<cwd2/>" })];
	const filtered = withoutDocs(messages);
	expect((filtered[0] as SystemMessage).sections).toEqual({ tools: "<tools/>", cwd: "<cwd/>" });
	expect(filtered[1]).toBe(messages[1]);
	expect(filtered[2]).toBe(messages[2]);
	expect((messages[0] as SystemMessage).sections).toHaveProperty("docs");
});

test("omitsDocs follows the last Environment state on the branch", () => {
	const sm = SessionManager.inMemory("/tmp");
	expect(omitsDocs(sm.getBranch())).toBe(false);
	sm.appendCustomEntry("environment-state", { mode: "ssh", omitDocs: true });
	expect(omitsDocs(sm.getBranch())).toBe(true);
	sm.appendCustomEntry("environment-state", { mode: "bubble", omitDocs: false });
	expect(omitsDocs(sm.getBranch())).toBe(false);
});

test("mainContext is the session's model context, with system messages, trimmed and docs-filtered", () => {
	const sm = SessionManager.inMemory("/tmp");
	sm.appendMessage(system({ preamble: "You are pi", docs: "<docs/>", cwd: "<cwd/>" }));
	sm.appendMessage(user("read it"));
	sm.appendMessage(assistant("", ["1"]));
	sm.appendMessage(result("1"));
	sm.appendMessage(assistant("", ["2"]));

	const plain = mainContext(sm);
	expect(plain.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
	expect((plain[0] as SystemMessage).sections).toHaveProperty("docs");

	sm.appendCustomEntry("environment-state", { omitDocs: true });
	const ssh = mainContext(sm);
	expect((ssh[0] as SystemMessage).sections).not.toHaveProperty("docs");
	expect(ssh.slice(1)).toEqual(plain.slice(1));
});

test("a BTW answer records its usage for the footer and /session, outside the model context", async () => {
	const sm = SessionManager.inMemory("/tmp");
	sm.appendMessage(user("main question"));
	const commands = new Map<string, any>(), recorded: any[] = [];
	const spent = { ...usage, input: 120, output: 30, totalTokens: 150, cost: { ...usage.cost, total: 0.002 } };
	const answer: AssistantMessage = { ...assistant("side answer"), provider: "fixture", model: "fixture-model", usage: spent };
	btw({
		registerCommand: (name: string, command: any) => commands.set(name, command), on() {},
		appendEntry: (type: string, data: unknown) => sm.appendCustomEntry(type, data),
		appendUsage: (record: unknown) => recorded.push(record), getThinkingLevel: () => "off",
	} as any);
	const ctx: any = {
		mode: "print", hasUI: false, isIdle: () => true, sessionManager: sm, model: { provider: "fixture", id: "fixture-model" },
		modelRegistry: { streamSimple: () => ({ async *[Symbol.asyncIterator]() {}, result: async () => answer }) },
	};
	const log = console.log; console.log = () => {};
	try { await commands.get("btw").handler("what changed?", ctx); } finally { console.log = log; }
	expect(recorded).toEqual([{ kind: "btw", provider: "fixture", model: "fixture-model", usage: spent }]);
	expect(sm.getEntries().some((entry) => entry.type === "custom" && entry.customType === "btw-thread-entry")).toBe(true);
});

test("a question or summary in flight when the session changes ends without touching the stale ctx", async () => {
	for (const args of ["a question", "inject"]) {
		const sm = SessionManager.inMemory("/tmp");
		if (args === "inject") sm.appendCustomEntry("btw-thread-entry", { question: "q", answer: "a", messages: [], usage });
		const commands = new Map<string, any>(), handlers = new Map<string, Function>();
		btw({
			registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, handler: Function) => handlers.set(name, handler),
			appendEntry() {}, appendUsage() {}, getThinkingLevel: () => "off",
		} as any);
		let stale = false, started = false;
		// Like Pi's: every property of a ctx throws once its session has been replaced or reloaded.
		const ctx: any = new Proxy({
			mode: "print", hasUI: false, isIdle: () => true, sessionManager: sm, model: { provider: "fixture", id: "fixture-model" },
			modelRegistry: { streamSimple: (_model: unknown, _context: unknown, { signal }: { signal: AbortSignal }) => {
				started = true;
				const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(new Error("aborted")), 5)));
				return { async *[Symbol.asyncIterator]() { await aborted; }, result: () => aborted };
			} },
		}, { get: (target: any, key) => { if (stale) throw new Error("This extension ctx is stale"); return target[key]; } });
		handlers.get("session_start")!({}, ctx);
		const running = commands.get("btw").handler(args, ctx);
		expect(started).toBe(true);
		handlers.get("session_shutdown")!({}, ctx);
		stale = true;
		expect(await running).toBeUndefined();
	}
});
