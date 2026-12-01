import { describe, expect, test } from "bun:test";
import environment from "../index.js";
import { mcpPermissionReason, mcpToolServer, normalizeMcpResources, resolveMcpServer } from "../mcp.js";
import { initialState, restoreState, STATE_ENTRY } from "../state.js";

const tool = (server: string) => ({
	name: `mcp__${server.replace(/-/g, "_")}__search`,
	namespace: { name: `mcp__${server.replace(/-/g, "_")}`, aliases: [server] },
});

describe("MCP server identity", () => {
	test("configured names, namespaces and script identifiers resolve to the same server", () => {
		const tools = [tool("Outline"), tool("dev-radius")];
		for (const name of ["Outline", "mcp__Outline"]) expect(resolveMcpServer(name, tools)).toBe("Outline");
		for (const name of ["dev-radius", "dev_radius", "mcp__dev-radius", "mcp__dev_radius"]) expect(resolveMcpServer(name, tools)).toBe("dev-radius");
		expect(mcpToolServer(tools[1])).toBe("dev-radius");
		expect(normalizeMcpResources([{ type: "mcp", server: "mcp__Outline" }], tools)).toEqual([{ type: "mcp", server: "Outline" }]);
	});
	test("exact configured names win over namespace aliases, including literal mcp__ prefixes", () => {
		const tools = [tool("docs"), tool("mcp__docs")];
		expect(resolveMcpServer("mcp__docs", tools)).toBe("mcp__docs");
		expect(resolveMcpServer("mcp__mcp__docs", tools)).toBe("mcp__docs");
		expect(mcpToolServer(tools[1])).toBe("mcp__docs");
	});
	test("ambiguous namespace aliases fail closed, not by tool order", () => {
		const tools = [tool("dev-radius"), tool("dev_radius")];
		expect(resolveMcpServer("dev-radius", tools)).toBe("dev-radius");
		expect(() => resolveMcpServer("mcp__dev_radius", tools)).toThrow("Ambiguous MCP server");
	});
	test("unknown/offline names and old grants are not speculatively reinterpreted", () => {
		expect(resolveMcpServer("outline", [tool("Outline")])).toBe("outline");
		expect(resolveMcpServer("mcp__unknown", [tool("Outline")])).toBe("mcp__unknown");
		expect(resolveMcpServer("mcp__Outline__search", [tool("Outline")])).toBe("mcp__Outline__search");
		const state = { ...initialState("/tmp", []), mcpServers: ["mcp__Outline"] };
		expect(restoreState([{ type: "custom", customType: STATE_ENTRY, data: state }])!.mcpServers).toEqual(["mcp__Outline"]);
	});
	test("legacy metadata falls back to namespace/tool name and non-MCP tools remain distinct", () => {
		expect(mcpToolServer({ name: "mcp__docs__search" })).toBe("docs");
		expect(mcpToolServer({ name: "mcp__docs__search", namespace: { name: "mcp__docs" } })).toBe("docs");
		expect(mcpToolServer({ name: "bash" })).toBeUndefined();
		expect(mcpPermissionReason("Outline")).toContain('[{"type":"mcp","server":"Outline"}]');
	});
});

/** No bwrap subprocess needed: exercise approval/persistence in a direct fixture. */
function approvalHarness(mcpTools = [tool("Outline")]) {
	const state = { ...initialState("/tmp", []), mode: "direct" as const };
	const entries: any[] = [{ type: "custom", customType: STATE_ENTRY, data: state }];
	const hooks = new Map<string, any[]>(), tools = new Map<string, any>(), commands = new Map<string, any>();
	const dialogs: string[] = [], notices: string[] = [];
	const pi: any = {
		registerFlag() {}, registerMessageRenderer() {}, registerShortcut() {}, getFlag() {},
		registerTool: (t: any) => tools.set(t.name, t), registerCommand: (name: string, c: any) => commands.set(name, c),
		on: (name: string, h: any) => hooks.set(name, [...hooks.get(name) ?? [], h]),
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
		getAllTools: () => [...mcpTools, ...tools.values()], getActiveTools: () => [], setActiveTools() {},
	};
	const ctx: any = {
		cwd: "/tmp", hasUI: true, isIdle: () => true,
		sessionManager: { getSessionId: () => "mcp-approval-fixture", getBranch: () => entries },
		ui: {
			theme: { fg: (_: string, s: string) => s }, setStatus() {}, notify: (s: string) => notices.push(s),
			select: async (title: string) => { dialogs.push(title); return "Allow"; }, confirm: async () => true,
		},
	};
	environment(pi);
	const emit = async (name: string, event: any = {}) => {
		const results = [];
		for (const h of hooks.get(name) ?? []) results.push(await h(event, ctx));
		return results;
	};
	const request = (server: string) => tools.get("request_access").execute("request", {
		resources: [{ type: "mcp", server }], reason: "Check MCP access",
	}, undefined, undefined, ctx);
	return { ctx, entries, dialogs, notices, commands, tools, emit, request };
}

describe("MCP approval regression (the Outline transcript)", () => {
	test("one approval of mcp__Outline displays, persists and reports Outline", async () => {
		const h = approvalHarness(); await h.emit("session_start", { reason: "startup" });
		const result = await h.request("mcp__Outline");
		expect(h.dialogs).toHaveLength(1);
		expect(h.dialogs[0]).toContain("External MCP server: Outline");
		expect(h.dialogs[0]).not.toContain("External MCP server: mcp__Outline");
		expect(result.details.resources).toEqual([{ type: "mcp", server: "Outline" }]);
		expect(restoreState(h.entries)!.mcpServers).toEqual(["Outline"]);
		await h.emit("session_start", { reason: "reload" });
		expect(restoreState(h.entries)!.mcpServers).toEqual(["Outline"]);
	});
	test("denying a normalized request adds neither spelling to the grants", async () => {
		const h = approvalHarness(); await h.emit("session_start", { reason: "startup" });
		h.ctx.ui.select = async (title: string) => { h.dialogs.push(title); return "Deny"; };
		expect((await h.request("mcp__Outline")).details.granted).toBe(false);
		expect(restoreState(h.entries)!.mcpServers).toEqual([]);
	});
	test("without approval UI, normalization does not grant anything", async () => {
		const h = approvalHarness(); await h.emit("session_start", { reason: "startup" }); h.ctx.hasUI = false;
		await expect(h.request("mcp__Outline")).rejects.toThrow("no approval UI");
		expect(restoreState(h.entries)!.mcpServers).toEqual([]);
	});
	test("slash grants share normalization; revoking an old literal grant still removes it", async () => {
		const h = approvalHarness(); await h.emit("session_start", { reason: "startup" });
		await h.commands.get("env").handler("allow mcp mcp__Outline", h.ctx);
		expect(restoreState(h.entries)!.mcpServers).toEqual(["Outline"]);
		await h.commands.get("env").handler("revoke mcp mcp__Outline", h.ctx);
		expect(restoreState(h.entries)!.mcpServers).toEqual([]);
		const saved = restoreState(h.entries)!;
		h.entries.push({ type: "custom", customType: STATE_ENTRY, data: { ...saved, mcpServers: ["mcp__Outline", "Outline"] } });
		await h.emit("session_start", { reason: "reload" });
		await h.commands.get("env").handler("revoke mcp mcp__Outline", h.ctx);
		expect(restoreState(h.entries)!.mcpServers).toEqual(["Outline"]);
	});
	test("a namespace cannot be reassigned to another server after the user approves", async () => {
		const tools = [tool("mcp__docs")], h = approvalHarness(tools);
		await h.emit("session_start", { reason: "startup" });
		h.ctx.ui.select = async (title: string) => { h.dialogs.push(title); tools.splice(0, 1, tool("docs")); return "Allow"; };
		await expect(h.request("mcp__docs")).rejects.toThrow("identities changed");
		expect(restoreState(h.entries)!.mcpServers).toEqual([]);
	});
	test("the schema and description tell the model which name belongs in server", () => {
		const h = approvalHarness(), request = h.tools.get("request_access");
		expect(request.description).toContain('server: "Outline"');
		expect(request.parameters.properties.resources.items.anyOf.at(-1).properties.server.description).toContain("mcp__Outline");
	});
});
