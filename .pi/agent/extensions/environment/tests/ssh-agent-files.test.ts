import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { BUBBLE_AGENT_SOCKET, bubbleArguments, bubbleBackend, bubbleMounts, privateHome } from "../backends.js";
import { applyResource, describeResource, initialState, refreshReadProfile, stateMessage, type EnvironmentState } from "../state.js";

async function fixture(run: (state: EnvironmentState, home: string, root: string) => void) {
	// Outside shared /tmp so it cannot accidentally grant access to symlink targets.
	const root = mkdtempSync(join(homedir(), ".cache/pi-environment-ssh-files-"));
	const home = join(root, "home"), workspace = join(root, "project"), socket = join(root, "agent.sock");
	for (const dir of [home, workspace]) mkdirSync(dir);
	const previousAgent = process.env.SSH_AUTH_SOCK;
	// Bun caches os.homedir(), so changing HOME in-process would not isolate these tests.
	const homeSpy = spyOn(os, "homedir").mockReturnValue(home);
	const server = createServer();
	try {
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
		process.env.SSH_AUTH_SOCK = socket;
		expect(homedir()).toBe(home);
		run(initialState(workspace, []), home, root);
	} finally {
		homeSpy.mockRestore();
		if (previousAgent === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = previousAgent;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
		rmSync(dirname(privateHome(root)), { recursive: true, force: true });
	}
}

function sshFiles(home: string) {
	mkdirSync(join(home, ".ssh"));
	const config = join(home, ".ssh/config"), knownHosts = join(home, ".ssh/known_hosts"), key = join(home, ".ssh/id_ed25519");
	writeFileSync(config, "Host fixture\n  HostName example.invalid\n");
	writeFileSync(knownHosts, "fixture ssh-ed25519 fixture-key\n");
	writeFileSync(key, "private key fixture");
	const publicKey = `${key}.pub`, otherPublicKey = join(home, ".ssh/other.pub");
	for (const path of [publicKey, otherPublicKey]) writeFileSync(path, "public key fixture, intentionally not validated");
	return { config, knownHosts, key, publicKey, otherPublicKey };
}

function gitFiles(home: string) {
	const gitconfig = join(home, ".gitconfig"), directories = ["git", "gitea-cli", "yadm"].map((name) => join(home, ".config", name));
	writeFileSync(gitconfig, "Git configuration fixture");
	for (const path of directories) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "config"), "configuration fixture"); }
	const token = join(directories[1], "credentials/token.json"), tlsKey = join(directories[1], "certs/client.key");
	for (const path of [token, tlsKey]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "credential fixture"); }
	const repository = join(home, ".local/share/yadm/repo.git"); mkdirSync(repository, { recursive: true });
	return { paths: [gitconfig, ...directories], token, tlsKey, repository };
}

describe("SSH agent companion files", () => {
	test("enabling SSH adds only SSH companion files RO without exposing Git configuration", async () => fixture((state, home, root) => {
		const { config, knownHosts, key, publicKey, otherPublicKey } = sshFiles(home), git = gitFiles(home);
		const before = bubbleBackend(state, root), allowed = applyResource(state, { type: "ssh_agent" });
		const mounts = bubbleMounts(allowed, root, []), after = bubbleBackend(allowed, root);
		for (const path of [config, knownHosts, publicKey, otherPublicKey]) {
			expect(mounts.find((mount) => mount.path === path)).toMatchObject({ source: path, access: "ro" });
			expect(bubbleArguments(allowed, mounts, "true").join("\n")).toContain(`--ro-bind\n${path}\n${path}`);
			expect(() => after.assertAccess!(path, false)).not.toThrow();
			expect(() => after.assertAccess!(path, true)).toThrow("Blocked by the current bubble");
		}
		expect(mounts.some((mount) => mount.path === BUBBLE_AGENT_SOCKET)).toBe(true);
		expect(mounts.some((mount) => [join(home, ".ssh"), key, ...git.paths, git.repository].includes(mount.path))).toBe(false);
		expect(bubbleMounts(state, root, []).some((mount) => [config, knownHosts, publicKey, otherPublicKey, BUBBLE_AGENT_SOCKET].includes(mount.path))).toBe(false);
		expect(() => before.assertAccess!(config, true)).not.toThrow(); // Private-home copy, never the host file.
		expect(allowed.readPaths).toEqual(state.readPaths); expect(allowed.readGrants).toEqual([]);
		for (const description of [stateMessage(allowed), describeResource({ type: "ssh_agent" })]) {
			for (const path of ["~/.ssh/config", "~/.ssh/known_hosts", "~/.ssh/*.pub"]) expect(description).toContain(path);
			expect(description).not.toContain("~/.config/gitea-cli");
		}
	}));

	test("revoking SSH removes automatic SSH mounts but preserves Git access and explicit grants", async () => fixture((state, home, root) => {
		const { config, knownHosts, publicKey, otherPublicKey } = sshFiles(home), git = gitFiles(home);
		let allowed = applyResource(state, { type: "path", path: config, access: "rw" });
		allowed = applyResource(applyResource(allowed, { type: "git_config" }), { type: "ssh_agent" });
		expect(bubbleMounts(allowed, root, []).find((mount) => mount.path === config)?.access).toBe("rw");
		const revoked = applyResource(refreshReadProfile(allowed, []), { type: "ssh_agent" }, false), mounts = bubbleMounts(revoked, root, []);
		expect(mounts.find((mount) => mount.path === config)?.access).toBe("rw");
		expect(mounts.some((mount) => [knownHosts, publicKey, otherPublicKey, BUBBLE_AGENT_SOCKET].includes(mount.path))).toBe(false);
		for (const path of git.paths) expect(mounts.find((mount) => mount.path === path)?.access).toBe("ro");
		for (const path of [knownHosts, publicKey]) {
			const explicit = applyResource(allowed, { type: "path", path, access: "ro" });
			expect(bubbleMounts(applyResource(explicit, { type: "ssh_agent" }, false), root, []).find((mount) => mount.path === path)?.access).toBe("ro");
		}
		const explicit = applyResource(allowed, { type: "path", path: publicKey, access: "rw" });
		expect(bubbleMounts(explicit, root, []).find((mount) => mount.path === publicKey)?.access).toBe("rw");
		expect(bubbleMounts(applyResource(explicit, { type: "ssh_agent" }, false), root, []).find((mount) => mount.path === publicKey)?.access).toBe("rw");
	}));

	test("missing files and dangling links do not prevent granting the agent", async () => fixture((state, home, root) => {
		const allowed = applyResource(state, { type: "ssh_agent" });
		expect(bubbleMounts(allowed, root, []).some((mount) => mount.path === BUBBLE_AGENT_SOCKET)).toBe(true);
		mkdirSync(join(home, ".ssh"));
		symlinkSync(join(root, "missing"), join(home, ".ssh/config"));
		symlinkSync(join(root, "missing.pub"), join(home, ".ssh/missing.pub"));
		mkdirSync(join(home, ".config"));
		symlinkSync(join(root, "missing-gitea"), join(home, ".config/gitea-cli"));
		writeFileSync(join(home, ".ssh/known_hosts"), "fixture");
		const mounts = bubbleMounts(allowed, root, []);
		expect(mounts.some((mount) => [join(home, ".ssh/config"), join(home, ".ssh/missing.pub"), join(home, ".config/gitea-cli")].includes(mount.path))).toBe(false);
		expect(mounts.find((mount) => mount.path === join(home, ".ssh/known_hosts"))?.access).toBe("ro");
	}));

	test("symlinked .ssh and files expose only their exact RO targets and advertised names", async () => fixture((state, home, root) => {
		const directory = join(root, "ssh-directory"), target = join(root, "external-config");
		mkdirSync(directory); symlinkSync(directory, join(home, ".ssh"));
		writeFileSync(target, "Host fixture\n"); symlinkSync(target, join(directory, "config"));
		writeFileSync(join(directory, "known_hosts"), "fixture"); writeFileSync(join(directory, "id_ed25519"), "private key fixture");
		const publicKey = join(root, "external.pub");
		writeFileSync(publicKey, "public key fixture"); symlinkSync(publicKey, join(directory, "id_ed25519.pub"));
		const allowed = applyResource(state, { type: "ssh_agent" }), mounts = bubbleMounts(allowed, root, []), backend = bubbleBackend(allowed, root);
		for (const path of [join(home, ".ssh/config"), join(home, ".ssh/known_hosts"), join(home, ".ssh/id_ed25519.pub")]) {
			expect(mounts.find((mount) => mount.path === path)).toMatchObject({ source: realpathSync(path), access: "ro" });
			expect(mounts.find((mount) => mount.path === realpathSync(path))?.access).toBe("ro");
			expect(() => backend.assertAccess!(path, false)).not.toThrow();
			expect(() => backend.assertAccess!(path, true)).toThrow("Blocked by the current bubble");
		}
		expect(mounts.some((mount) => mount.path === directory || mount.path === join(directory, "id_ed25519"))).toBe(false);
		expect(() => backend.assertAccess!(join(directory, "id_ed25519"), false)).toThrow("Blocked by the current bubble");
	}));

	test("a symlink target inside the RW workspace stays RO unless explicitly granted RW", async () => fixture((state, home, root) => {
		mkdirSync(join(home, ".ssh"));
		const target = join(state.localRoot, "ssh-config"), alias = join(home, ".ssh/config");
		writeFileSync(target, "Host fixture\n"); symlinkSync(target, alias);
		const allowed = applyResource(state, { type: "ssh_agent" });
		const mounts = bubbleMounts(allowed, root, []);
		expect(mounts.find((mount) => mount.path === target)?.access).toBe("ro");
		expect(mounts.find((mount) => mount.path === alias)?.access).toBe("ro");
		const explicit = applyResource(allowed, { type: "path", path: alias, access: "rw" });
		const backend = bubbleBackend(explicit, root);
		expect(() => backend.assertAccess!(alias, true)).not.toThrow();
		expect(bubbleMounts(explicit, root, []).find((mount) => mount.path === alias)?.access).toBe("rw");
	}));

	test("public key selection is non-recursive and does not mount unrelated SSH or config paths", async () => fixture((state, home, root) => {
		sshFiles(home);
		const nested = join(home, ".ssh/nested/id.pub"), suffix = join(home, ".ssh/id.pub.bak"), unrelated = join(home, ".config/other/secret");
		for (const path of [nested, suffix, unrelated]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "not selected"); }
		const mounts = bubbleMounts(applyResource(state, { type: "ssh_agent" }), root, []);
		expect(mounts.some((mount) => [nested, dirname(nested), suffix, unrelated, dirname(unrelated), join(home, ".config")].includes(mount.path))).toBe(false);
	}));

	test("non-file companion paths fail closed instead of exposing a directory", async () => fixture((state, home, root) => {
		mkdirSync(join(home, ".ssh/config"), { recursive: true });
		expect(() => bubbleMounts(applyResource(state, { type: "ssh_agent" }), root, [])).toThrow("not a regular file");
		expect(() => bubbleMounts(state, root, [])).not.toThrow();
	}));
});

describe("Git configuration companion paths", () => {
	test("Git configuration independently mounts complete directories RO, never SSH or the yadm repository", async () => fixture((state, home, root) => {
		const ssh = sshFiles(home), git = gitFiles(home), before = bubbleBackend(state, root);
		process.env.SSH_AUTH_SOCK += ".missing"; // This capability does not need a usable agent.
		const allowed = applyResource(state, { type: "git_config" }), mounts = bubbleMounts(allowed, root, []), backend = bubbleBackend(allowed, root);
		for (const path of git.paths) {
			expect(mounts.find((mount) => mount.path === path)).toMatchObject({ source: path, access: "ro" });
			expect(bubbleArguments(allowed, mounts, "true").join("\n")).toContain(`--ro-bind\n${path}\n${path}`);
		}
		for (const path of [...git.paths, git.token, git.tlsKey]) {
			expect(() => backend.assertAccess!(path, false)).not.toThrow();
			expect(() => backend.assertAccess!(path, true)).toThrow("Blocked by the current bubble");
		}
		expect(mounts.some((mount) => [BUBBLE_AGENT_SOCKET, ssh.config, ssh.publicKey, git.repository, dirname(git.repository), join(home, ".config")].includes(mount.path))).toBe(false);
		expect(bubbleMounts(state, root, []).some((mount) => git.paths.includes(mount.path))).toBe(false);
		expect(() => before.assertAccess!(git.token, true)).not.toThrow();
		expect(allowed.readPaths).toEqual(state.readPaths); expect(allowed.readGrants).toEqual([]);
		for (const description of [stateMessage(allowed), describeResource({ type: "git_config" })]) {
			for (const path of ["~/.gitconfig", "~/.config/git", "~/.config/gitea-cli", "~/.config/yadm"]) expect(description).toContain(path);
			expect(description).toContain("gt tokens and TLS material"); expect(description).not.toContain("~/.ssh/config");
		}
	}));

	test("revocation preserves SSH and explicit RO/RW grants, including writable files inside a RO directory", async () => fixture((state, home, root) => {
		const ssh = sshFiles(home), git = gitFiles(home);
		const allowed = applyResource(applyResource(state, { type: "ssh_agent" }), { type: "git_config" });
		const mounts = bubbleMounts(applyResource(allowed, { type: "git_config" }, false), root, []);
		expect(mounts.some((mount) => git.paths.includes(mount.path))).toBe(false);
		expect(mounts.find((mount) => mount.path === ssh.publicKey)?.access).toBe("ro");
		expect(mounts.some((mount) => mount.path === BUBBLE_AGENT_SOCKET)).toBe(true);
		for (const path of git.paths) for (const access of ["ro", "rw"] as const) {
			const explicit = applyResource(allowed, { type: "path", path, access });
			expect(bubbleMounts(explicit, root, []).find((mount) => mount.path === path)?.access).toBe(access);
			expect(bubbleMounts(applyResource(explicit, { type: "git_config" }, false), root, []).find((mount) => mount.path === path)?.access).toBe(access);
		}
		expect(() => bubbleBackend(applyResource(allowed, { type: "path", path: git.token, access: "rw" }), root).assertAccess!(git.token, true)).not.toThrow();
	}));

	test("missing paths and dangling links are optional", async () => fixture((state, home, root) => {
		const allowed = applyResource(state, { type: "git_config" });
		expect(() => bubbleMounts(allowed, root, [])).not.toThrow();
		mkdirSync(join(home, ".config"));
		symlinkSync(join(root, "missing-config"), join(home, ".gitconfig"));
		for (const name of ["git", "gitea-cli", "yadm"]) symlinkSync(join(root, "missing-" + name), join(home, ".config", name));
		expect(() => bubbleMounts(allowed, root, [])).not.toThrow();
	}));

	test("symlinked files and directories preserve aliases, RO policy and explicit RW overrides", async () => fixture((state, home, root) => {
		const file = join(state.localRoot, "git-config"), directory = join(root, "gitea-directory");
		writeFileSync(file, "configuration fixture"); symlinkSync(file, join(home, ".gitconfig"));
		mkdirSync(directory); mkdirSync(join(home, ".config")); symlinkSync(directory, join(home, ".config/gitea-cli"));
		writeFileSync(join(directory, "hosts.yml"), "gt fixture");
		const allowed = applyResource(state, { type: "git_config" }), mounts = bubbleMounts(allowed, root, []), backend = bubbleBackend(allowed, root);
		for (const path of [join(home, ".gitconfig"), join(home, ".config/gitea-cli")]) {
			expect(mounts.find((mount) => mount.path === path)).toMatchObject({ source: realpathSync(path), access: "ro" });
			expect(mounts.find((mount) => mount.path === realpathSync(path))?.access).toBe("ro");
			expect(() => backend.assertAccess!(path, true)).toThrow("Blocked by the current bubble");
			const explicit = applyResource(allowed, { type: "path", path, access: "rw" });
			expect(() => bubbleBackend(explicit, root).assertAccess!(path, true)).not.toThrow();
		}
		expect(() => backend.assertAccess!(join(home, ".config/gitea-cli/hosts.yml"), false)).not.toThrow();
		expect(() => backend.assertAccess!(join(home, ".config/gitea-cli/hosts.yml"), true)).toThrow("Blocked by the current bubble");
	}));

	test("Git configuration paths must have their expected file/directory type", async () => fixture((state, home, root) => {
		const allowed = applyResource(state, { type: "git_config" }), gitconfig = join(home, ".gitconfig");
		mkdirSync(gitconfig); expect(() => bubbleMounts(allowed, root, [])).toThrow("not a regular file"); rmSync(gitconfig, { recursive: true });
		mkdirSync(join(home, ".config"));
		for (const name of ["git", "gitea-cli", "yadm"]) {
			const path = join(home, ".config", name); writeFileSync(path, "not a directory");
			expect(() => bubbleMounts(allowed, root, [])).toThrow("not a directory"); rmSync(path);
		}
		expect(() => bubbleMounts(state, root, [])).not.toThrow();
	}));
});
