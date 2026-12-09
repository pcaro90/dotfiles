import { afterEach, expect, test } from "bun:test";
import codexUsage, { blockingWindow, formatCountdown, isQuotaError, parseReport, parseResetFromHeaders, parseResetFromMessage } from "../codex-usage.js";

const NOW = new Date(2026, 9, 17, 12, 0, 0).getTime();
const originalFetch = globalThis.fetch;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	globalThis.fetch = originalFetch;
});

type Options = { activeProvider?: string; openaiOAuth?: boolean; legacyOAuth?: boolean; legacyAvailable?: boolean; authError?: string; payload?: unknown };

function setup(options: Options = {}) {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	const statuses = new Map<string, string | undefined>();
	const requests: { url: string; headers: Headers }[] = [];
	const authProviders: string[] = [];
	const sent: any[] = [];
	const notes: string[] = [];
	const active = { provider: options.activeProvider ?? "openai", id: "gpt-test", name: "GPT Test" };
	const legacy = { provider: "openai-codex", id: "gpt-test", name: "GPT Test (legacy)" };
	const ctx: any = {
		mode: "tui",
		model: active,
		isIdle: () => true,
		hasPendingMessages: () => false,
		waitForIdle: async () => {},
		ui: {
			setStatus: (key: string, value: string | undefined) => { statuses.set(key, value); },
			notify: (message: string) => { notes.push(message); },
			theme: { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text },
		},
		modelRegistry: {
			// Legacy models may be absent from the picker but still present in the full catalog.
			getAll: () => options.legacyAvailable === false ? [active] : [active, legacy],
			isUsingOAuth: (model: typeof active) => model.provider === "openai" ? options.openaiOAuth !== false : options.legacyOAuth !== false,
			getApiKeyAndHeaders: async (model: typeof active) => {
				authProviders.push(model.provider);
				if (options.authError) return { ok: false, error: options.authError };
				return { ok: true, apiKey: `${model.provider}-token`, headers: { "ChatGPT-Account-Id": "test-account" } };
			},
		},
	};
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		requests.push({ url, headers: new Headers(init.headers) });
		return new Response(JSON.stringify(options.payload ?? { rate_limit: {
			primary_window: { used_percent: 25 }, secondary_window: { used_percent: 50 },
		} }));
	}) as typeof fetch;
	codexUsage({
		on: (event: string, handler: Function) => handlers.set(event, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		sendMessage: (message: any, options: any) => sent.push({ message, options }),
		events: { on: () => () => {}, emit: () => {} },
	} as any);
	cleanups.push(() => handlers.get("session_shutdown")!({}, ctx));
	const fail = (errorMessage: string, headers?: Record<string, string>) => {
		handlers.get("agent_start")!({}, ctx);
		if (headers) handlers.get("after_provider_response")!({ status: 429, headers }, ctx);
		handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", errorMessage } }, ctx);
		handlers.get("agent_settled")!({ aborted: false }, ctx);
	};
	return {
		ctx, handlers, commands, requests, authProviders, sent, notes, fail,
		footer: () => statuses.get("aa-codex-usage"),
		resume: () => statuses.get("auto-resume"),
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

// ── Footer ────────────────────────────────────────────────────────────────

test("openai subscription reads global quota using only legacy OAuth", async () => {
	const app = setup();
	app.handlers.get("session_start")!({}, app.ctx);
	await flush();
	expect(app.requests).toHaveLength(1);
	expect(app.requests[0].url).toBe("https://chatgpt.com/backend-api/wham/usage");
	expect(app.requests[0].headers.get("authorization")).toBe("Bearer openai-codex-token");
	expect(app.requests[0].headers.get("chatgpt-account-id")).toBe("test-account");
	expect(app.authProviders).toEqual(["openai-codex"]);
	expect(app.footer()).toStartWith("openai ");
	expect(app.footer()).not.toContain("n/a");
});

for (const options of [{ legacyAvailable: false }, { legacyOAuth: false }]) {
	test(`missing legacy OAuth does not fall back to the incompatible openai token: ${JSON.stringify(options)}`, async () => {
		const app = setup(options);
		app.handlers.get("session_start")!({}, app.ctx);
		await flush();
		expect(app.requests).toHaveLength(0);
		expect(app.authProviders).toHaveLength(0);
		expect(app.footer()).toBe("openai login legacy");
	});
}

test("legacy openai-codex models show the same shared quota", async () => {
	const app = setup({ activeProvider: "openai-codex" });
	app.handlers.get("session_start")!({}, app.ctx);
	await flush();
	expect(app.requests).toHaveLength(1);
	expect(app.authProviders).toEqual(["openai-codex"]);
	expect(app.footer()).toStartWith("openai ");
});

test("other providers and openai API keys do not show subscription quota", async () => {
	for (const options of [{ activeProvider: "anthropic" }, { openaiOAuth: false }]) {
		const app = setup(options);
		app.handlers.get("session_start")!({}, app.ctx);
		await flush();
		expect(app.requests).toHaveLength(0);
		expect(app.authProviders).toHaveLength(0);
		expect(app.footer()).toBeUndefined();
	}
});

test("authentication errors: generic error vs. expired legacy login", async () => {
	for (const [authError, footer] of [["Refresh failed", "openai error"], ['token refresh failed (401): {"error":{"code":"refresh_token_expired"}}', "openai login legacy"]]) {
		const app = setup({ authError });
		app.handlers.get("session_start")!({}, app.ctx);
		await flush();
		expect(app.authProviders).toEqual(["openai-codex"]);
		expect(app.requests).toHaveLength(0);
		expect(app.footer()).toBe(footer);
	}
});

test("model_select refreshes for openai and clears for another provider", async () => {
	const app = setup();
	app.handlers.get("model_select")!({ model: app.ctx.model }, app.ctx);
	await flush();
	expect(app.requests).toHaveLength(1);
	app.ctx.model = { provider: "anthropic", id: "claude-test", name: "Claude Test" };
	app.handlers.get("model_select")!({ model: app.ctx.model }, app.ctx);
	expect(app.footer()).toBeUndefined();
});

test("countdown format", () => {
	expect(formatCountdown(2 * 3_600_000)).toBe("2h");
	expect(formatCountdown(2.04 * 3_600_000)).toBe("2.1h");
	expect(formatCountdown(3 * 86_400_000 + 1)).toBe("3.1d");
	expect(formatCountdown(42 * 60_000 + 5)).toBe("42m");
	expect(formatCountdown(-1)).toBe("0s");
});

// ── Auto-resume ───────────────────────────────────────────────────────────

test("detects resetting quota errors and ignores billing", () => {
	expect(isQuotaError("You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.")).toBe(true);
	expect(isQuotaError("The usage limit has been reached")).toBe(true);
	expect(isQuotaError("429 Too Many Requests")).toBe(true);
	expect(isQuotaError("insufficient_quota: check your billing details")).toBe(false);
	expect(isQuotaError("context length exceeded")).toBe(false);
});

test("codex headers pick the exhausted window, the later one when both are", () => {
	expect(parseResetFromHeaders({
		"x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "600",
		"x-codex-secondary-used-percent": "40", "x-codex-secondary-reset-after-seconds": "90000",
	}, NOW)).toBe(NOW + 600_000);
	expect(parseResetFromHeaders({
		"x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "600",
		"x-codex-secondary-used-percent": "100", "x-codex-secondary-reset-after-seconds": "90000",
	}, NOW)).toBe(NOW + 90_000_000);
});

test("anthropic, retry-after and openai duration headers", () => {
	expect(parseResetFromHeaders({ "anthropic-ratelimit-unified-reset": "1800000000" }, NOW)).toBe(1_800_000_000_000);
	expect(parseResetFromHeaders({ "Retry-After": "120" }, NOW)).toBe(NOW + 120_000);
	expect(parseResetFromHeaders({ "x-ratelimit-reset-tokens": "6m0s" }, NOW)).toBe(NOW + 360_000);
	expect(parseResetFromHeaders({ "x-ratelimit-reset-requests": "1h2m3s" }, NOW)).toBe(NOW + 3_723_000);
	expect(parseResetFromHeaders({}, NOW)).toBeUndefined();
});

test("reset times in error messages", () => {
	expect(parseResetFromMessage("Try again in ~42 min.", NOW)).toBe(NOW + 42 * 60_000);
	expect(parseResetFromMessage("limit reached, resets in 3 hours", NOW)).toBe(NOW + 3 * 3_600_000);
	expect(parseResetFromMessage("5-hour limit reached · resets 3pm", NOW)).toBe(new Date(2026, 9, 17, 15, 0).getTime());
	expect(parseResetFromMessage("weekly limit, resets at 9:30 am", NOW)).toBe(new Date(2026, 9, 18, 9, 30).getTime());
	expect(parseResetFromMessage("resets at 12 am", NOW)).toBe(new Date(2026, 9, 18, 0, 0).getTime());
	expect(parseResetFromMessage('{"resets_at": 1800000000}', NOW)).toBe(1_800_000_000_000);
	expect(parseResetFromMessage("The usage limit has been reached", NOW)).toBeUndefined();
});

test("codex usage report: the most used plan window decides, later reset on a tie", () => {
	const report = (primary: number, secondary: number) => parseReport({ rate_limit: {
		primary_window: { used_percent: primary, reset_at: 1_800_000_000, limit_window_seconds: 18_000 },
		secondary_window: { used_percent: secondary, reset_at: 1_800_500_000, limit_window_seconds: 604_800 },
	} });
	expect(blockingWindow(report(98, 40))).toEqual({ label: "5h", usedPercent: 98, resetAt: 1_800_000_000_000 });
	expect(blockingWindow(report(30, 99))).toEqual({ label: "7d", usedPercent: 99, resetAt: 1_800_500_000_000 });
	expect(blockingWindow(report(100, 100))).toMatchObject({ label: "7d", resetAt: 1_800_500_000_000 });
});

test("quota error arms a pending resume and /autoresume now continues", async () => {
	const app = setup({ activeProvider: "anthropic" });
	app.fail("Try again in ~42 min.");
	await flush();
	expect(app.resume()).toContain("⏸ quota");
	await app.commands.get("autoresume").handler("now", app.ctx);
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].options).toEqual({ triggerTurn: true });
	expect(app.sent[0].message.customType).toBe("auto-resume");
	expect(app.resume()).toBeUndefined();
});

test("user input cancels; aborted runs and other errors never arm", async () => {
	const app = setup({ activeProvider: "anthropic" });
	app.fail("usage limit reached");
	await flush();
	app.handlers.get("input")!({ source: "interactive", text: "hi" }, app.ctx);
	expect(app.resume()).toBeUndefined();

	app.fail("context length exceeded");
	await flush();
	expect(app.resume()).toBeUndefined();

	app.handlers.get("agent_start")!({}, app.ctx);
	app.handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", errorMessage: "usage limit" } }, app.ctx);
	app.handlers.get("agent_settled")!({ aborted: true }, app.ctx);
	await flush();
	expect(app.resume()).toBeUndefined();
	expect(app.sent).toHaveLength(0);
});

test("another run hitting the limit while a resume is pending keeps the schedule", async () => {
	const app = setup({ activeProvider: "anthropic" });
	app.fail("usage limit reached");
	await flush();
	const scheduled = app.resume();
	expect(scheduled).toContain("~");
	// For example a background task's exit message (triggerTurn) starts a run that fails again.
	app.fail("usage limit reached");
	await flush();
	expect(app.resume()).toBe(scheduled);
	expect(app.notes).toHaveLength(1);
});

test("a fresh 429 header arms even when the message is opaque", async () => {
	const app = setup({ activeProvider: "anthropic" });
	app.fail("Request failed", { "retry-after": "3600" });
	await flush();
	expect(app.resume()).toContain("⏸ quota");
	expect(app.resume()).not.toContain("~");
});

const codexPayload = (primary: number, secondary: number, primaryResetSec: number, secondaryResetSec: number) => {
	const nowSec = Math.floor(Date.now() / 1000);
	return { rate_limit: {
		primary_window: { used_percent: primary, reset_at: nowSec + primaryResetSec, limit_window_seconds: 18_000 },
		secondary_window: { used_percent: secondary, reset_at: nowSec + secondaryResetSec, limit_window_seconds: 604_800 },
	} };
};

test("codex: resumes at the reset read from the usage endpoint, also just below 100%", async () => {
	for (const used of [100, 98]) {
		const app = setup({ payload: codexPayload(used, 60, 3 * 3600, 4 * 86_400) });
		app.fail("The ChatGPT user has reached their Subscription Sharing usage limit.");
		expect(app.resume()).toContain("checking");
		await flush();
		expect(app.notes).toHaveLength(1);
		expect(app.notes[0]).toContain(`(5h window at ${used}%)`);
		expect(app.notes[0]).not.toContain("unknown");
		expect(app.resume()).not.toContain("~");
	}
});

test("codex: blocked right after a reset with no full window retries soon, not at the weekly reset", async () => {
	const app = setup({ payload: codexPayload(0, 67, 5 * 3600, 5 * 86_400) });
	app.fail("The ChatGPT user has reached their Subscription Sharing usage limit.");
	await flush();
	expect(app.notes[0]).toContain("most used Codex window is 7d at 67%");
	expect(app.notes[0]).toContain("checking again in 5m");
	expect(app.resume()).toContain("~");
});
