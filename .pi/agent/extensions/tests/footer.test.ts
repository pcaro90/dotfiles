import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";
import footer, { WORK_PROFILE } from "../footer.js";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

async function setup(agentDir: string | undefined, cwd = "/work/project", settings: any = {}) {
	if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = agentDir;
	const handlers = new Map<string, Function>();
	let component: { render(width: number): string[] };
	const theme = {
		fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	};
	const ctx: any = {
		hasUI: true,
		model: { id: "test-model", provider: "test", contextWindow: 128_000, reasoning: true },
		getContextUsage: () => ({ tokens: 0, contextWindow: 128_000, percent: 0 }),
		sessionManager: {
			getCwd: () => cwd,
			getSessionId: () => "test",
			getLeafId: () => undefined,
			getSessionName: () => "session",
			getEntries: () => [],
			getBranch: () => [],
		},
		ui: {
			setFooter: (factory: Function) => {
				component = factory({ requestRender() {} }, theme, {
					getGitBranch: () => "main",
					getExtensionStatuses: () => new Map([["other", "extra status"]]),
					onBranchChange: () => () => {},
				});
			},
		},
	};
	footer({
		on: (event: string, handler: Function) => handlers.set(event, handler),
		registerCommand() {},
		getThinkingLevel: () => "high",
		getSettings: () => structuredClone(settings),
	} as any);
	await handlers.get("session_start")!({}, ctx);
	return (width = 160) => component.render(width)[0].replace(/\x1b\[[0-9;]*m/g, "");
}

const profileDir = (profile: string) => join(tmpdir(), "pi-footer-test", profile);

test("the work profile shows a phone before the session name", async () => {
	const render = await setup(profileDir(WORK_PROFILE));
	expect(render().trimStart()).toStartWith("☎ · session · ");
});

test("the work profile accepts a trailing separator", async () => {
	const render = await setup(`${profileDir(WORK_PROFILE)}/`);
	expect(render().trimStart()).toStartWith("☎ · ");
});

for (const profile of ["agent", `${WORK_PROFILE}-copy`]) {
	test(`${profile} profile has no phone or extra separator`, async () => {
		const render = await setup(profileDir(profile));
		expect(render()).not.toContain("☎");
		expect(render().trimStart()).toStartWith("session · ");
	});
}

test("default profile stays unmarked even inside a working directory named like the work profile", async () => {
	const render = await setup(undefined, `/work/${WORK_PROFILE}`);
	expect(render()).not.toContain("☎");
	expect(render().trimStart()).toStartWith("session · ");
});

test("phone survives shrinking and ANSI-colored output fits narrow widths", async () => {
	const render = await setup(profileDir(WORK_PROFILE));
	for (const width of [8, 16, 40, 80, 160]) {
		const line = render(width);
		expect(line.trimStart()).toStartWith("☎");
		expect(line).not.toContain("footer:");
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	}
});

test("the auto-compaction glyph follows Pi's effective settings as /settings changes them", async () => {
	const settings: any = {};
	const render = await setup(undefined, "/work/project", settings);
	expect(render()).toContain("↻");
	settings.compaction = { enabled: false };
	expect(render()).toContain("⊘");
	expect(render()).not.toContain("↻");
});
