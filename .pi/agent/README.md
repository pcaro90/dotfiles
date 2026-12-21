# Custom Pi Agent Configuration

> Located in `~/.pi/agent/`

---

## Skills

| Skill                                        | Description                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [binary-reversing](skills/binary-reversing/) | Reverse engineering of compiled binaries (ELF, PE, Mach-O). Expertise in radare2, Ghidra decompilation, control flow analysis, vulnerability identification, and CTF challenges.                                                                                                                                                               |
| [frontend-design](skills/frontend-design/)   | Guides creation of distinctive, production-grade frontend interfaces that avoid generic AI aesthetics. Sourced from [Anthropic's skills](https://github.com/anthropics/skills/tree/main/skills/frontend-design) with small changes.                                                                                                            |
| [skill-reviewer](skills/skill-reviewer/)     | Review, critique, and create AI agent SKILL.md files. Checks frontmatter, structure, tone, conciseness, success criteria, progressive disclosure, behavioral rules, edge cases, and directory layout against best practices.                                                                                                                   |
| [web-browser](skills/web-browser/)           | Remote control of Chrome/Chromium via the Chrome DevTools Protocol (CDP). Use for JavaScript-dependent pages, clicks, forms, screenshots, authenticated browser sessions, console inspection, and network debugging. Sourced from [mitsuhiko/agent-stuff](https://github.com/mitsuhiko/agent-stuff/tree/main/skills/web-browser) with changes. |
| [web-search](skills/web-search/)             | Public web search (Exa, TinyFish and Tavily merged) and live URL-to-Markdown extraction with provider fallback, via local scripts and provider HTTP APIs. Use for ordinary search, current facts, documentation lookup and source comparison.                                                                                                  |

## Prompt Templates

| Prompt                        | Description                                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [crackme](prompts/crackme.md) | Structured workflow for solving CrackMe CTF challenges. Loads the `binary-reversing` skill, identifies check functions (`strcmp`/`memcmp`/crypto), decompiles with Ghidra, and derives keys or patches. |

## Extensions

| Extension                                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [btw](extensions/btw.ts)                               | `/btw` side chat about the main session that reuses its prompt cache, even while the main agent is working. A BTW request rebuilds the main session's model context from the session (system prompt, tool declarations and history, minus a turn whose tools are still running) and appends the BTW thread and the new question, with the same session id over SSE; it goes through the provider like any request, so it works with any provider. Environment's SSH docs filter is mirrored so the prefix stays identical. Tools stay declared but never run. The status line shows cached/total input and cost per answer, and BTW usage counts in the footer cost and `/session` (`pi.appendUsage`). Esc offers keep, inject a summary into the main chat, or discard (`/btw inject`, `/btw reset`). Measured at 96–99.7% cached input with OpenAI completions, responses and Anthropic messages. Based on [mitsuhiko/agent-stuff](https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/btw.ts). |
| [codex-usage](extensions/codex-usage.ts)               | Shows the Codex subscription quota (5h and weekly windows) in Pi's footer for `openai`/`openai-codex` OAuth models, read with the legacy `openai-codex` login after every run and every 5 minutes while idle; transient failures keep the last value. When a run stops on a usage limit, waits until the quota resets and continues automatically (like Claude Code). The reset time comes from the Codex quota, 429 headers or the error text, with a backoff fallback. Typing a prompt cancels, and so does an `autoresume:cancel` event (sent by `goal` on pause, clear or manual resume); a run another extension starts meanwhile, such as a background task's exit message, keeps the pending schedule; `/autoresume [now\|cancel\|on\|off]`. Pi must stay open. Footer based on [llblab/pi-codex-usage](https://github.com/llblab/pi-codex-usage).                                                                                                                 |
| [compact-tools](extensions/compact-tools/)             | Compact, grouped tool rows without previews, with short English metadata and a mobile-width layout. Preserves themed status backgrounds, special skill/resource read labels, shell/codemode durations, and individual/global expansion. `/compact-tools on\|off` switches presentation and reloads extensions. Phase 1 keeps every call visible; no burst folding yet.                                                                                                                                                                                                                                                                                                                                                                                        |
| [double-ctrl-d-exit](extensions/double-ctrl-d-exit.ts) | Requires a second `Ctrl+D` within one second to quit when the prompt is empty. The first press shows a footer hint; `Ctrl+D` with text still deletes forward. Scoped to the prompt editor, so `Ctrl+D` keeps working in selectors and overlays.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [footer](extensions/footer.ts)                         | Replaces Pi's three-line footer with one dense line: session name, path, git branch, usage extension, cost and context on the left, plus the goal status, which is never shrunk away; other extension statuses, model and thinking level on the right. The `telefonica` profile adds a fixed `☎` mark at the start, detected from the active agent directory; other profiles stay unmarked. Healthy values stay quiet: the cache hit rate only appears below 80%, the context turns warning/error as it nears the auto-compaction threshold, and the cost hides on subscriptions. `↻`/`⊘` always shows auto-compaction on/off, from Pi's effective settings (`pi.getSettings()`). Segments shrink in a fixed order on narrow terminals. `/footer` toggles back to the built-in footer.                                                                                                                                                                       |
| [goal](extensions/goal.ts)                             | `/goal <objective>` sets a long-running goal that Pi keeps pursuing: after each run it continues automatically until the model marks it complete or blocked with `update_goal` (after a strict evidence audit), or the user pauses or clears it. Only the user creates goals. Built for the prompt cache: the objective and rules live in a stable `<goal>` system prompt section and `update_goal` is only active while a goal is, continuations are short messages left in the history (no `context` hook, so `/btw` stays cached), and cards are custom entries outside the model context. Tracks run time and uncached tokens, with an optional token budget (`/goal budget 500k`). Esc, errors, an exhausted budget or three runs without tool calls stop it; a run that ends without tool calls while `bash_background` tasks run waits for their exit message instead (`◎ waiting`); a failed run leaves it `◎ failed` until `/goal resume` or an `auto-resume` message (`codex-usage`). The footer pins `◎ goal`/`◎ paused`/`◎ failed`… on the left. `/goal [edit\|pause\|resume\|clear\|budget]`. Based on [mitsuhiko/agent-stuff](https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/goal.ts). |
| [info](extensions/info.ts)                             | `/info` slash command that displays a full session summary: registered tools (active/inactive), skills, prompt templates, loaded context files, system prompt stats, and session metadata. Toggle full mode (`f`) for the complete system prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [notify](extensions/notify.ts)                         | Sends desktop notifications when Pi finishes a run or needs user input. Avoids notifying while the Pi window is focused, includes a click-to-focus action on Sway, and falls back to the terminal bell when desktop notifications are unavailable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [questionnaire](extensions/questionnaire.ts)           | Unified tool for asking the user single or multiple questions. Single questions show a simple option list; multiple questions use a tab-bar interface. Supports free-text "Type something" answers and renders formatted tool calls/results. Sourced from [Pi examples](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/questionnaire.ts).                                                                                                                                                                                                                                                                                                                                                                            |
| [environment](extensions/environment/)                 | Unified execution environment: local Bubblewrap (default), unrestricted local execution (`--direct`), or SSH (`--ssh user@host[:/path]`). Routes the four basic tools, `!`, and calls from `codemode`; `bash_background`/`task_stop` run long-lived commands on the same target and notify the model when they exit. `/env` manages targets, resource grants, SSH skills and background tasks. `request_access` asks for session-persisted path, SSH-agent, Docker or external MCP access. Keeps local AGENTS.md instructions and never replaces the full system prompt. Replaces `ssh` and `working-mode`; see its README for commands and limits.                                                                                                                                                                                                                                           |

## Integrations

Extensions never import each other: they only use contracts that do nothing when the other side
is absent, so any extension can be disabled without touching the rest. Disable one with
`"extensions": ["-extensions/<file or dir>"]` in `settings.json` (or `pi config`): its code and
tests stay in the repository and keep being checked.

| Contract | From → to | Without the other side |
| --- | --- | --- |
| `pi.events` `environment:tasks` `{ running, stopped? }` | environment → goal waits instead of continuing, and continues when the user stops the last task | goal never waits |
| `pi.events` `autoresume:cancel` | goal (pause, clear, manual resume) → codex-usage drops a pending resume | nobody listens |
| Custom message `auto-resume` | codex-usage → goal reactivates a failed goal | `/goal resume` by hand |
| Footer status keys `aa-codex-usage`, `goal` | codex-usage, goal → footer's usage and pinned slots | empty slot |
| `environment-state` entries | environment → btw mirrors its docs filter | no filter to mirror |
| Tool names `bash_background`, `task_stop` | environment → compact-tools rows | never shown |
| Tool names `update_goal`, `questionnaire` | goal, questionnaire → environment's bubble gate allows them | unused |

## Tests

`extensions/test.sh` type-checks every extension and runs all extension tests against the
installed Pi (found through the `pi` command, or `PI_PACKAGE_DIR`), so a Pi upgrade that changes
an API shows up there. It needs environment's dev dependencies for TypeScript:
`cd extensions/environment && bun install --ignore-scripts --frozen-lockfile`. Tests use
synthetic data only: no real hosts, accounts, paths or tokens.

## Human Setup Notes

### web-search

The `web-search` skill reads provider credentials from its own `.env` file
instead of shell environment variables.

Initial setup:

```bash
cp ~/.pi/agent/skills/web-search/.env.example ~/.pi/agent/skills/web-search/.env
$EDITOR ~/.pi/agent/skills/web-search/.env
chmod 600 ~/.pi/agent/skills/web-search/.env
chmod +x ~/.pi/agent/skills/web-search/scripts/search.js ~/.pi/agent/skills/web-search/scripts/fetch.js
```

`.env` values (configure all three for full coverage; a missing key only
disables that provider):

```bash
EXA_API_KEY=...
TINYFISH_API_KEY=sk-tinyfish-...
TAVILY_API_KEY=tvly-...
```

Search merges the three providers; fetch tries Exa, then TinyFish (needed for
Reddit and X), then Tavily.

Smoke test:

```bash
~/.pi/agent/skills/web-search/scripts/search.js "test query" -n 1
~/.pi/agent/skills/web-search/scripts/fetch.js https://example.com
```
