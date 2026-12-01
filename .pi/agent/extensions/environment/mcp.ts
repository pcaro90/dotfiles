import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import type { Resource } from "./state.js";

type McpTool = Pick<ToolInfo, "name" | "namespace">;
const identifier = (name: string) => name.replace(/-/g, "_");

/** Native MCP namespaces carry the original configured name in aliases. */
export function mcpToolServer(tool: McpTool): string | undefined {
	const namespace = tool.namespace;
	if (namespace?.name.startsWith("mcp__")) {
		return namespace.aliases?.find((alias) => `mcp__${identifier(alias)}` === identifier(namespace.name))
			?? namespace.name.slice(5);
	}
	return tool.name.match(/^mcp__(.*?)__/s)?.[1];
}

/** Resolve a known namespace, never strip a prefix or change case speculatively. */
export function resolveMcpServer(requested: string, tools: readonly McpTool[]): string {
	const servers = tools.flatMap((tool) => {
		const server = mcpToolServer(tool);
		return server ? [{ server, namespace: tool.namespace?.name ?? `mcp__${identifier(server)}` }] : [];
	});
	// A configured server can itself be named mcp__docs; its exact name wins.
	if (servers.some(({ server }) => server === requested)) return requested;
	const matches = [...new Set(servers.filter(({ server, namespace }) =>
		identifier(requested) === identifier(namespace) || identifier(requested) === identifier(server),
	).map(({ server }) => server))];
	if (matches.length > 1) throw new Error(`Ambiguous MCP server ${requested}. Use an exact configured server name: ${matches.join(", ")}.`);
	// Keep explicit names for disconnected/resource-only servers, which may have no tool metadata.
	return matches[0] ?? requested;
}

export function normalizeMcpResources(resources: Resource[], tools: readonly McpTool[]): Resource[] {
	return resources.map((resource) => resource.type === "mcp"
		? { ...resource, server: resolveMcpServer(resource.server, tools) }
		: resource);
}

export function mcpPermissionReason(server: string): string {
	return `External MCP server ${server} runs outside the local bubble. Ask the user with request_access using resources: ${JSON.stringify([{ type: "mcp", server }])}. Use the configured server name, not its mcp__ namespace or a tool name; tools are not isolated merely because codemode calls them.`;
}
