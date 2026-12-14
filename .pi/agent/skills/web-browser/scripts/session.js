#!/usr/bin/env node
import { spawn, spawnSync, execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import net from "node:net";
import {
  Cdp,
  artifactPath,
  browserAlive,
  cacheRoot,
  cli,
  debugPort,
  insideBubblewrap,
  integerOption,
  isEndpointUp,
  isMain,
  isProcessAlive,
  listPageTargets,
  managedEndpoint,
  parseTab,
  pidNamespace,
  privateDirectory,
  processIdentity,
  readSessionState,
  requestJson,
  safeUrl,
  selectPageTarget,
  sleep,
  startHint,
  takeValue,
  withLock,
  writeStateRecord,
} from "./shared.js";
import { deviceNote } from "./devices.js";

export const usage = `Usage: session.js start|stop|status|tabs|close [options]
start: [--headed | --headless] [--no-sandbox] [--port N] [--foreground]
       [--profile [--profile-source DIR]] [--reset-profile]
close: [--tab NUMBER|TARGET_ID]
All commands: [--max-chars N]
Defaults: headless, sandbox enabled, isolated reusable profile, port 9222, TLS validated.
BROWSER_BIN overrides Chromium; BROWSER_HOME isolates all state/artifacts.
--foreground keeps start running while Chrome lives and closes Chrome when stopped: run it as a
background task where every shell call is a sandbox that kills what it started (Bubblewrap).
--profile explicitly copies a real profile; use only with authorization and a closed source browser.
--ignore-certs accepts any certificate for every site; --ignore-certs-spki pins leaf public
keys and keeps validating everything else, so prefer it for a dev endpoint.`;

/** A Chrome SPKI pin is the base64 SHA-256 of the DER SubjectPublicKeyInfo: 43 chars + "=". */
const spkiPin = /^[A-Za-z0-9+/]{43}=$/;
export function parseSpkiPins(value, arg = "--ignore-certs-spki") {
  const pins = String(value ?? "")
    .split(",")
    .map((pin) => pin.trim())
    .filter(Boolean);
  if (!pins.length)
    throw new Error(`${arg} needs at least one base64 SHA-256 pin`);
  for (const pin of pins)
    if (!spkiPin.test(pin))
      throw new Error(
        `${arg} expects the base64 SHA-256 of the certificate public key (44 chars ending in "="), got "${pin}". Compute it with: openssl s_client -connect HOST:PORT </dev/null | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl enc -base64`,
      );
  return [...new Set(pins)];
}
export const spkiKey = (pins) => [...(pins || [])].sort().join(",");
export function parseStartArgs(argv, environment = process.env) {
  const options = {
    headless: true,
    foreground: false,
    noSandbox: false,
    port: debugPort(environment),
    portExplicit: !!environment.BROWSER_DEBUG_PORT,
    profile: false,
    resetProfile: false,
    ignoreCerts: false,
    ignoreCertsSpki: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--headed") options.headless = false;
    else if (arg === "--headless") options.headless = true;
    else if (arg === "--no-sandbox") options.noSandbox = true;
    else if (arg === "--foreground") options.foreground = true;
    else if (arg === "--profile") options.profile = true;
    else if (arg === "--reset-profile") options.resetProfile = true;
    else if (arg === "--ignore-certs") options.ignoreCerts = true;
    else if (arg === "--ignore-certs-spki")
      options.ignoreCertsSpki.push(
        ...parseSpkiPins(takeValue(argv, i++, arg), arg),
      );
    else if (arg === "--profile-source") {
      options.profileSource = path.resolve(takeValue(argv, i++, arg));
    } else if (arg === "--port") {
      options.port = integerOption(takeValue(argv, i++, arg), arg, 1, 65535);
      options.portExplicit = true;
    } else throw new Error(`Unknown start option: ${arg}`);
  }
  options.ignoreCertsSpki = [...new Set(options.ignoreCertsSpki)];
  if (options.profileSource && !options.profile)
    throw new Error("--profile-source requires --profile");
  if (options.ignoreCerts && options.ignoreCertsSpki.length)
    throw new Error(
      "--ignore-certs and --ignore-certs-spki are mutually exclusive; pin the leaf key with --ignore-certs-spki to keep validating every other site.",
    );
  return options;
}
export function chromiumCandidates(
  home = homedir(),
  platform = process.platform,
) {
  const system =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/google-chrome",
          "/opt/google/chrome/chrome",
          "/snap/bin/chromium",
        ];
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (platform === "darwin"
      ? path.join(home, "Library", "Caches", "ms-playwright")
      : path.join(home, ".cache", "ms-playwright"));
  let builds = [];
  try {
    builds = readdirSync(root)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  } catch {}
  return [
    ...system,
    ...builds.flatMap((build) =>
      platform === "darwin"
        ? [
            path.join(
              root,
              build,
              "chrome-mac",
              "Chromium.app",
              "Contents",
              "MacOS",
              "Chromium",
            ),
            path.join(
              root,
              build,
              "chrome-mac-arm64",
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ),
          ]
        : [
            path.join(root, build, "chrome-linux64", "chrome"),
            path.join(root, build, "chrome-linux", "chrome"),
          ],
    ),
  ];
}
export function findChromium() {
  const candidates = process.env.BROWSER_BIN
    ? [process.env.BROWSER_BIN]
    : chromiumCandidates();
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(
    process.env.BROWSER_BIN
      ? `BROWSER_BIN is missing or not executable: ${process.env.BROWSER_BIN}`
      : "No Chrome/Chromium found. Install one or set BROWSER_BIN=/path/to/chrome.",
  );
}
export function chromeArguments(options, userDataDir, environment = process.env) {
  return [
    `--remote-debugging-port=${options.port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-search-engine-choice-screen",
    "--enable-automation",
    "--window-size=1280,800",
    ...(options.headless ? ["--headless=new"] : []),
    ...(!options.headless && environment.WAYLAND_DISPLAY
      ? ["--ozone-platform=wayland"]
      : []),
    // A visible window keeps rendering and running timers when hidden, covered or on another workspace.
    ...(!options.headless
      ? [
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
        ]
      : []),
    ...(options.noSandbox ? ["--no-sandbox"] : []),
    ...(options.ignoreCerts ? ["--ignore-certificate-errors"] : []),
    ...(options.ignoreCertsSpki?.length
      ? [
          `--ignore-certificate-errors-spki-list=${options.ignoreCertsSpki.join(",")}`,
        ]
      : []),
    "about:blank",
  ];
}
/**
 * Chrome's sandbox needs user namespaces. Inside Bubblewrap (PID 1 is bwrap) with nested user
 * namespaces disabled, as in Pi's Environment bubble, bwrap is the sandbox: run Chrome without its own.
 */
export function nestedSandboxBlocked() {
  if (!insideBubblewrap()) return false;
  const probe = spawnSync("unshare", ["--user", "true"], { stdio: "ignore" });
  return !probe.error && probe.status !== 0;
}
export function sandboxNote(options) {
  if (options?.outerSandbox)
    return "Chrome's own DISABLED: nested user namespaces are blocked inside Bubblewrap, which sandboxes the browser";
  return options?.noSandbox ? "DISABLED (explicit opt-out)" : "enabled";
}
export function certificateNote(options) {
  if (options?.ignoreCerts) return "DISABLED for every site (--ignore-certs)";
  if (options?.ignoreCertsSpki?.length)
    return `relaxed only for pinned leaf keys: ${options.ignoreCertsSpki.join(", ")}`;
  return "validated";
}
async function assertPortFree(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", () =>
      reject(
        new Error(
          `Port ${port} is in use; choose --port <other>. No existing browser was touched.`,
        ),
      ),
    );
    server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
}
function logTail(file) {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-6)
      .join("\n")
      .slice(-3000);
  } catch {
    return "(no browser log)";
  }
}
function canConnect(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    // A socket that neither accepts nor refuses may still belong to a live browser.
    socket.setTimeout(1000, () => done(true));
  });
}
async function assertProfileIdle(directory, label) {
  let lock;
  try {
    lock = readlinkSync(path.join(directory, "SingletonLock"));
  } catch (error) {
    if (["ENOENT", "EINVAL"].includes(error.code)) return;
    throw error;
  }
  const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
  // A running Chrome answers on its singleton socket, under the shared /tmp. Prefer it to the pid,
  // which in another PID namespace (a sandboxed shell call) may name an unrelated process.
  let socket;
  try {
    socket = readlinkSync(path.join(directory, "SingletonSocket"));
  } catch {}
  if (socket ? await canConnect(socket) : isProcessAlive(pid))
    throw new Error(
      `${label} profile is in use (lock ${lock}); stop that browser before copying, resetting, or launching it.`,
    );
}
function removeStaleProfileLocks(directory) {
  for (const name of [
    "SingletonCookie",
    "SingletonLock",
    "SingletonSocket",
    "DevToolsActivePort",
    "DevToolsActivePort.lock",
  ])
    rmSync(path.join(directory, name), { force: true });
}
async function startupConnection(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Startup WebSocket timed out"));
    }, 3000);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("Startup WebSocket failed"));
      },
      { once: true },
    );
  });
  return new Cdp(socket);
}
export async function runStart(options) {
  return (await startBrowser(options)).message;
}
/** Returns whether this call launched the browser, and the state it recorded. */
async function startBrowser(options) {
  return withLock("action", async () => {
    if (!options.noSandbox && nestedSandboxBlocked()) {
      options.noSandbox = true;
      options.outerSandbox = true;
    }
    const existing = readSessionState();
    if (existing && (await browserAlive(existing))) {
      await managedEndpoint();
      if (
        options.resetProfile ||
        options.profile !== existing.profileCopy ||
        (options.portExplicit && options.port !== existing.port) ||
        options.headless !== existing.headless ||
        options.noSandbox !== existing.noSandbox ||
        !!options.ignoreCerts !== !!existing.ignoreCerts ||
        spkiKey(options.ignoreCertsSpki) !== spkiKey(existing.ignoreCertsSpki)
      )
        throw new Error(
          "Managed Chrome already runs with different options. Stop it before changing profile, port, mode, sandbox, or certificate handling.",
        );
      return {
        started: false,
        message: `Chrome already running on ${existing.port}; profile preserved.`,
      };
    }
    // A plain start here would be killed with this shell call a moment later.
    if (!options.foreground && insideBubblewrap())
      throw new Error(`Not started. ${startHint()}`);
    if (
      !options.headless &&
      !process.env.WAYLAND_DISPLAY &&
      !process.env.DISPLAY
    )
      throw new Error(
        "--headed needs a display, but neither WAYLAND_DISPLAY nor DISPLAY is set. In Pi's Environment bubble the Wayland socket is passed only when Pi itself runs in a Wayland session.",
      );
    await assertPortFree(options.port);
    const binary = findChromium();
    const userDataDir = path.join(
      cacheRoot(),
      "browser",
      options.profile ? "profile-copy" : "fresh-profile",
    );
    // Never reset/copy over a profile whose Chrome singleton belongs to a live process.
    await assertProfileIdle(userDataDir, "Managed destination");
    // Idle: locks left by a browser that died (e.g. with its sandbox) would make Chrome hand off
    // to a "running" instance whose pid now names another process, and exit.
    removeStaleProfileLocks(userDataDir);
    if (options.resetProfile)
      rmSync(userDataDir, { recursive: true, force: true });
    privateDirectory(userDataDir);
    if (options.profile) {
      const source =
        options.profileSource ||
        (process.platform === "darwin"
          ? path.join(
              homedir(),
              "Library",
              "Application Support",
              "Google",
              "Chrome",
            )
          : path.join(homedir(), ".config", "google-chrome"));
      if (!existsSync(source))
        throw new Error(`Profile source not found: ${source}`);
      if (
        path.resolve(source) === userDataDir ||
        userDataDir.startsWith(path.resolve(source) + path.sep) ||
        path.resolve(source).startsWith(userDataDir + path.sep)
      )
        throw new Error(
          "Profile source and destination must be separate directories",
        );
      await assertProfileIdle(source, "Source");
      execFileSync(
        "rsync",
        [
          "-a",
          "--delete",
          "--exclude=Singleton*",
          "--exclude=DevToolsActivePort*",
          `${source}/`,
          `${userDataDir}/`,
        ],
        { stdio: "pipe", timeout: 120000 },
      );
      removeStaleProfileLocks(userDataDir);
    }
    const log = artifactPath("chrome", "log");
    const fd = openSync(log, "wx", 0o600);
    const child = spawn(binary, chromeArguments(options, userDataDir), {
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    let exitReason;
    child.on("error", (error) => {
      exitReason = error.message;
    });
    child.on("exit", (code, signal) => {
      exitReason = signal || `exit ${code}`;
    });
    child.unref();
    const identity = processIdentity(child.pid);
    try {
      for (let attempt = 0; attempt < 60 && !exitReason; attempt++) {
        if (await isEndpointUp(options.port)) {
          const version = await requestJson(
            `http://127.0.0.1:${options.port}/json/version`,
          );
          const cdp = await startupConnection(version.webSocketDebuggerUrl);
          try {
            const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
            if (
              !processInfo.some(
                (info) => info.type === "browser" && info.id === child.pid,
              )
            )
              throw new Error(
                "Port is served by a different browser; refusing to adopt it",
              );
          } finally {
            cdp.close();
          }
          const state = {
            version: 2,
            pid: child.pid,
            processIdentity: identity,
            pidns: pidNamespace(),
            log,
            port: options.port,
            webSocketDebuggerUrl: version.webSocketDebuggerUrl,
            userDataDir,
            binary,
            headless: options.headless,
            noSandbox: options.noSandbox,
            outerSandbox: !!options.outerSandbox,
            ignoreCerts: options.ignoreCerts,
            ignoreCertsSpki: options.ignoreCertsSpki,
            profileCopy: options.profile,
            startedAt: new Date().toISOString(),
            tabs: [],
            nextTab: 1,
            emulation: {},
          };
          writeStateRecord(state);
          return {
            started: true,
            state,
            message: `Started ${binary}\nendpoint: 127.0.0.1:${options.port}\nprofile: ${userDataDir}\n${options.headless ? "headless" : "headed"}; sandbox ${sandboxNote(options)}\ncertificates: ${certificateNote(options)}\nlog: ${log}`,
          };
        }
        await sleep(150);
      }
      throw new Error(exitReason || "startup timed out");
    } catch (error) {
      if (
        child.pid &&
        isProcessAlive(child.pid) &&
        (!identity || identity === processIdentity(child.pid))
      ) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
      }
      throw new Error(
        `Chrome failed: ${error.message}\n${logTail(log)}\nLog: ${log}. Use --no-sandbox only if the log identifies a sandbox restriction.`,
      );
    }
  });
}
/**
 * start --foreground: stay up while the browser lives, so a sandbox that ends with its command
 * keeps it; SIGTERM, SIGINT or SIGHUP (task_stop) close it. Exits when the browser does.
 */
export async function runForeground(options) {
  const { started, state, message } = await startBrowser(options);
  if (!started)
    throw new Error(
      `${message}\n--foreground holds only a browser it starts; use the running one, or stop it first.`,
    );
  console.log(
    `${message}\nHolding Chrome in the foreground; stopping this command closes it.`,
  );
  let stopped;
  const close = (signal) => {
    stopped ??= signal;
    try {
      process.kill(-state.pid, "SIGTERM");
    } catch {}
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(signal, () => close(signal));
  while (await browserAlive(state)) await sleep(1000);
  // session.js stop clears the state itself; clear it after a crash or a signal.
  if (readSessionState()?.webSocketDebuggerUrl === state.webSocketDebuggerUrl)
    writeStateRecord({});
  return stopped
    ? `Closed managed Chrome on ${stopped}.`
    : `Managed Chrome exited. Log: ${state.log}`;
}
export async function runStop() {
  return withLock("action", async () => {
    const state = readSessionState();
    if (!state) return "No managed Chrome";
    if (!(await browserAlive(state))) {
      writeStateRecord({});
      return "Managed Chrome was already gone; state cleared.";
    }
    await managedEndpoint();
    const cdp = await Cdp.open();
    try {
      await cdp.send("Browser.close").catch((error) => {
        if (!/disconnect|closed/i.test(error.message)) throw error;
      });
    } finally {
      cdp.close();
    }
    for (let i = 0; i < 50 && (await browserAlive(state)); i++) await sleep(100);
    if (await browserAlive(state))
      throw new Error(
        "Chrome has not exited; state retained. Inspect status rather than killing an unverified PID.",
      );
    writeStateRecord({});
    return "Stopped managed Chrome; cookies and profile preserved.";
  });
}
export async function runStatus() {
  return withLock("action", async () => {
    const state = readSessionState();
    if (!state) return `No managed Chrome. State directory: ${cacheRoot()}`;
    await managedEndpoint();
    const cdp = await Cdp.open();
    try {
      const pages = await listPageTargets(cdp);
      return `endpoint: 127.0.0.1:${state.port} (verified)\nprofile: ${state.userDataDir}\nbinary: ${state.binary}\nsandbox: ${sandboxNote(state)}\ncertificates: ${certificateNote(state)}\nPer-tab preferences (reapplied on every action/read):\n${pages.map((page) => `${page.tab}. ${page.targetId} · ${deviceNote(state.emulation?.[page.targetId])}`).join("\n")}`;
    } finally {
      cdp.close();
    }
  });
}
export async function runTabs(close, selector) {
  return withLock("action", async () => {
    const cdp = await Cdp.open();
    try {
      const pages = await listPageTargets(cdp);
      if (close) {
        const { target } = selectPageTarget(pages, selector);
        await cdp.send("Target.closeTarget", { targetId: target.targetId });
        await listPageTargets(cdp);
        return `Closed tab ${target.tab}`;
      }
      return (
        pages
          .map(
            (page) =>
              `${page.tab}. ${page.targetId} · ${safeUrl(page.url)} · ${page.title}`,
          )
          .join("\n") || "No tabs; use nav.js <url> --new"
      );
    } finally {
      cdp.close();
    }
  });
}
export async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return usage;
  const [command = "status", ...rest] = argv;
  if (command === "start") {
    const options = parseStartArgs(rest);
    return options.foreground ? runForeground(options) : runStart(options);
  }
  if (command === "close") {
    if (rest.length && (rest.length !== 2 || rest[0] !== "--tab"))
      throw new Error("close accepts only --tab <number|id>");
    return runTabs(true, rest.length ? parseTab(rest[1]) : undefined);
  }
  if (rest.length)
    throw new Error(`Unexpected option for ${command}: ${rest[0]}`);
  if (command === "status") return runStatus();
  if (command === "stop") return runStop();
  if (command === "tabs") return runTabs();
  throw new Error(usage);
}
if (isMain(import.meta.url)) await cli(main);
