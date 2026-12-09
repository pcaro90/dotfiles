import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { btwCompletions, expandBtwInput, loadBtwPrompts, parseCommandArgs, substituteArgs } from "../btw.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function promptsDir(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "btw-prompts-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
	return dir;
}

const PROGRESS = `---
description: Progress report
argument-hint: "[focus]"
---
What is done, what is happening, what is next.

\${@:-}
`;

test("loads direct .md files with frontmatter, skipping others", () => {
	const dir = promptsDir({ "progress.md": PROGRESS, "plain.md": "\n\nFirst line is the description\nmore", "notes.txt": "ignored" });
	mkdirSync(join(dir, "sub.md"));
	const prompts = loadBtwPrompts(dir);
	expect([...prompts.keys()]).toEqual(["plain", "progress"]);
	expect(prompts.get("progress")).toMatchObject({ description: "Progress report", argumentHint: "[focus]" });
	expect(prompts.get("progress")!.content).not.toContain("---");
	expect(prompts.get("plain")!.description).toBe("First line is the description");
});

test("follows symlinked prompt files", () => {
	const source = promptsDir({ "shared.md": "Shared prompt" });
	const dir = promptsDir({});
	symlinkSync(join(source, "shared.md"), join(dir, "shared.md"));
	expect(loadBtwPrompts(dir).get("shared")?.content.trim()).toBe("Shared prompt");
});

test("a missing directory has no prompts", () => {
	expect(loadBtwPrompts(join(tmpdir(), "btw-prompts-does-not-exist")).size).toBe(0);
});

test("expands /name with arguments", () => {
	const prompts = loadBtwPrompts(promptsDir({ "progress.md": PROGRESS, "pick.md": "first=$1 rest=${@:2} def=${3:-none}" }));
	expect(expandBtwInput("/progress", prompts)).toEqual({ text: "What is done, what is happening, what is next." });
	expect(expandBtwInput("/progress   the tests", prompts)).toEqual({ text: "What is done, what is happening, what is next.\n\nthe tests" });
	expect(expandBtwInput('/pick "a b" c', prompts)).toEqual({ text: "first=a b rest=c def=none" });
});

test("plain questions and paths pass through; unknown prompts are errors", () => {
	const prompts = loadBtwPrompts(promptsDir({ "progress.md": PROGRESS }));
	expect(expandBtwInput("what changed?", prompts)).toEqual({ text: "what changed?" });
	expect(expandBtwInput("/etc/hosts is used for what?", prompts)).toEqual({ text: "/etc/hosts is used for what?" });
	const unknown = expandBtwInput("/progres", prompts);
	expect("error" in unknown && unknown.error).toContain("Available: /progress");
});

test("completions list prompts and subcommands", () => {
	const prompts = loadBtwPrompts(promptsDir({ "progress.md": PROGRESS }));
	expect(btwCompletions("/pr", prompts)).toEqual([{ value: "/progress ", label: "/progress", description: "[focus] — Progress report" }]);
	expect(btwCompletions("", prompts)?.map((item) => item.label)).toEqual(["/progress", "inject", "reset"]);
	expect(btwCompletions("/progress foo", prompts)).toBeNull();
	expect(btwCompletions("zzz", prompts)).toBeNull();
});

test("argument parsing and substitution match pi's template rules", () => {
	expect(parseCommandArgs(`a "b c" doesn't 'd' "unclosed e`)).toEqual(["a", "b c", "doesn't", "d", '"unclosed', "e"]);
	expect(parseCommandArgs(`"say \\"hi\\""`)).toEqual(['say "hi"']);
	expect(substituteArgs("$1|$@|$ARGUMENTS|${@:2:1}|${2:-x}|${@:-none}", ["a", "b", "c"])).toBe("a|a b c|a b c|b|b|a b c");
	expect(substituteArgs("${1:-x}|${@:-none}|$2", [])).toBe("x|none|");
});
