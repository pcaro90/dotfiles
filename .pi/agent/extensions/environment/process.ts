import { spawn } from "node:child_process";
import { constants } from "node:os";

export interface RunOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	input?: string | Buffer;
	signal?: AbortSignal;
	timeout?: number;
	onData?: (data: Buffer) => void;
	/** Keep stdin open as a lifeline instead of writing `input`; aborting closes it (see guardedScript). */
	release?: AbortSignal;
}
export interface RunResult { stdout: Buffer; stderr: Buffer; exitCode: number }
export const shellQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * A bash script that runs `command` in its own process group, stdin from /dev/null, and treats
 * its own stdin as a lifeline: when that closes (the caller stops it, Pi exits or crashes, an SSH
 * client dies) a guard TERMs the command's group and KILLs it 3 s later. Needed where killing the
 * local process does not reach the command, as on the far side of SSH. `after` runs once the
 * command has ended; the script exits with the command's status. Run it with `release`.
 */
export function guardedScript(command: string, after = ""): string {
	return [
		`cmd=${shellQuote(command)}`,
		"set -m",
		'bash -c "$cmd" </dev/null &',
		"job=$!",
		'{ cat >/dev/null; kill -TERM -- -"$job"; sleep 3; kill -KILL -- -"$job"; } >/dev/null 2>&1 &',
		"guard=$!",
		'wait "$job"; code=$?',
		'kill -- -"$guard" 2>/dev/null',
		after,
		'exit "$code"',
	].join("\n");
}

/** A fresh process group per operation. Cancellation never falls back to another backend. */
export function runProcess(program: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) { reject(new Error("aborted")); return; }
		const child = spawn(program, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
		const stdout: Buffer[] = [], stderr: Buffer[] = [];
		let timedOut = false;
		const stop = () => {
			try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
			// A detached descendant (setsid, daemon) may still hold the pipes; "close" must not wait for it.
			// Closing stdin also cuts a lifeline, whose guard may live in another process group.
			child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
		};
		const release = () => { child.stdin.end(); };
		const timer = options.timeout && options.timeout > 0 ? setTimeout(() => { timedOut = true; stop(); }, options.timeout * 1000) : undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", stop); options.release?.removeEventListener("abort", release);
			child.stdin.destroy();
		};
		options.signal?.addEventListener("abort", stop, { once: true });
		// Cover an abort between the initial check and listener registration.
		if (options.signal?.aborted) stop();
		child.stdout.on("data", (data: Buffer) => { if (!options.onData) stdout.push(data); options.onData?.(data); });
		child.stderr.on("data", (data: Buffer) => { if (!options.onData) stderr.push(data); options.onData?.(data); });
		child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") stop(); });
		child.on("error", (error) => { cleanup(); reject(error); });
		child.on("close", (code, signal) => {
			cleanup();
			if (options.signal?.aborted) reject(new Error("aborted"));
			else if (timedOut) reject(new Error(`timeout:${options.timeout}`));
			else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: code ?? 128 + (signal ? constants.signals[signal] ?? 1 : 1) });
		});
		if (!options.release) child.stdin.end(options.input);
		else if (options.release.aborted) release();
		else options.release.addEventListener("abort", release, { once: true });
	});
}
export function checked(result: RunResult, context: string): Buffer {
	if (result.exitCode !== 0) throw new Error(`${context} (${result.exitCode}): ${result.stderr.toString().trim() || result.stdout.toString().trim() || "operation failed"}`);
	return result.stdout;
}
