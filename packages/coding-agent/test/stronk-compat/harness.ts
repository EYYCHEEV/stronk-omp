import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionActions, ExtensionFactory, ExtensionUIContext } from "../../src/extensibility/extensions/types";
import type { CustomMessagePayload } from "../../src/session/messages";
import manifest from "./fixtures/manifest.json";
import partTwo from "./fixtures-l1b/manifest.json";

const fixtures = path.join(import.meta.dir, "fixtures");
const installed = "/tmp/pinned-extensions";
const root = path.resolve(import.meta.dir, "../../../..");
export const home = "/tmp/home";
export const work = "/tmp/work";
export function put(file: string, contents: string, mode = 0o600) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, contents, { mode });
}
export function cli(name: string, body: string) {
	const file = path.join(home, ".local/bin", name);
	put(file, `#!/bin/sh\nset -eu\nprintf '%s\\n' "$*" >> "$HOME/${name}.calls"\n${body}\n`, 0o700);
	return file;
}
export function calls(name: string) {
	const file = path.join(home, `${name}.calls`);
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : [];
}
export async function until(label: string, check: () => boolean) {
	const deadline = performance.now() + 1500;
	while (!check()) {
		if (performance.now() > deadline) throw new Error(`Timed out: ${label}`);
		await Bun.sleep(2); // Yield for actual subprocess/socket I/O, never for a retry interval.
	}
}
export function entry(bundle: keyof typeof manifest.pins) {
	if (bundle === "herdr") return path.join(installed, bundle, "bridge.ts");
	const dir = path.join(installed, bundle);
	const meta = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
	expect(meta.omp.extensions).toEqual(["./index.ts"]);
	return path.join(dir, meta.omp.extensions[0]);
}
export const bundles = Object.keys(manifest.pins) as (keyof typeof manifest.pins)[];
function verifyFixtures(source = fixtures, hashes: Record<string, string> = manifest.sha256) {
	const actual = fs.readdirSync(source, { recursive: true, withFileTypes: true })
		.filter(d => !d.isDirectory()).map(d => path.relative(source, path.join(d.parentPath, d.name)))
		.filter(p => p !== "manifest.json").sort();
	// Keep deployed TS bytes out of the workspace typecheck; install only verified files in tmpfs.
	const stored = (p: string) => p.endsWith(".ts") ? `${p}.fixture` : p;
	expect(actual).toEqual(Object.keys(hashes).map(stored).sort());
	for (const [file, hash] of Object.entries(hashes)) {
		const p = path.join(source, stored(file));
		expect(fs.lstatSync(p).isFile()).toBe(true);
		const bytes = fs.readFileSync(p);
		expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(hash);
		const dest = path.join(installed, file);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, bytes, { flag: "wx" });
	}
}
export function installPartTwo() {
	verifyFixtures(path.join(import.meta.dir, "fixtures-l1b"), partTwo.sha256);
	fs.symlinkSync(path.join(root, "node_modules"), path.join(installed, "node_modules"), "dir");
	return installed;
}

/** No inherited credentials, live HOME, service sockets, network route or writable checkout.
 * The private PID namespace and tmpfs are reclaimed even if a fixture crashes. */
export function offline(file: string, name: string, exercise: () => Promise<void>) {
	test(name, async () => {
		if (root === "/src" && process.env.STRONK_COMPAT_INNER === "1" && fs.existsSync("/run/l1-isolated")) {
			process.chdir(work);
			verifyFixtures();
			await exercise();
			const children = fs.readdirSync("/proc").filter(x => /^\d+$/.test(x) && Number(x) > 1 && Number(x) !== process.pid);
			expect(children, "unreaped processes in isolated test").toEqual([]);
			return;
		}
		const args = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
			"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
			"--symlink", "usr/lib64", "/lib64", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
			"--dir", work, "--dir", home, "--dir", "/run/l1-isolated", "--ro-bind", root, "/src",
			"--ro-bind", process.execPath, "/opt/bun/bin/bun", "--clearenv", "--setenv", "STRONK_COMPAT_INNER", "1",
			"--setenv", "PATH", `${home}/.local/bin:/opt/bun/bin:/usr/bin`, "--setenv", "HOME", home,
			"--setenv", "LANG", "C.UTF-8", "--setenv", "BUN_CONFIG_NO_INSTALL", "1",
			"--setenv", "PI_CODING_AGENT_DIR", `${home}/.omp/agent`, "--setenv", "XDG_CONFIG_HOME", `${home}/.config`,
			"--setenv", "XDG_DATA_HOME", `${home}/.local/share`, "--setenv", "XDG_CACHE_HOME", `${home}/.cache`,
			"--setenv", "XDG_STATE_HOME", `${home}/.local/state`, "--chdir", "/src", "--",
			"/opt/bun/bin/bun", "test", `/src/${path.relative(root, file)}`];
		const child = Bun.spawn(args, { env: {}, stdout: "pipe", stderr: "pipe", timeout: 9000 });
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		if (code !== 0) throw new Error(`Isolated ${name} failed (${code}):\n${stdout}${stderr}`);
	}, 10000);
}

/** Only time is replaced; the production runner still constructs contexts and dispatches events. */
export class Clock {
	now = 1_800_000_000_000;
	private next = 0;
	private timers = new Map<number, { delay: number; run: () => unknown }>();
	private scheduled = new Map<number, number>();
	countScheduled(delay: number) { return this.scheduled.get(delay) ?? 0; }
	set = (run: () => unknown, delay: number) => {
		const id = ++this.next;
		this.timers.set(id, { delay, run });
		this.scheduled.set(delay, this.countScheduled(delay) + 1);
		return id;
	};
	clear = (id: number) => { this.timers.delete(id); };
	get delays() { return Array.from(this.timers.values(), t => t.delay); }
	async fire(delay: number) {
		await until(`timer ${delay}; pending: ${this.delays}`, () => this.delays.includes(delay));
		const [id, t] = Array.from(this.timers).find(([, t]) => t.delay === delay)!;
		this.clear(id); this.now += delay; await t.run();
	}
}
export type Notice = { customType: string; content: unknown; via: string; options: unknown };
export async function host(paths: string[], options: {
	cwd?: string; sub?: boolean; clock?: Clock; admit?: () => boolean;
	factory?: ExtensionFactory; ui?: Partial<ExtensionUIContext>;
	actions?: Partial<Pick<ExtensionActions, "getCommands" | "sendUserMessage">>;
} = {}) {
	const { loadExtensions, loadExtensionFromFactory, disposeLoadedExtensions } = await import("../../src/extensibility/extensions/loader");
	const { ExtensionRunner } = await import("../../src/extensibility/extensions/runner");
	const { SessionManager } = await import("../../src/session/session-manager");
	const { AuthStorage } = await import("../../src/session/auth-storage");
	const { ModelRegistry } = await import("../../src/config/model-registry");
	const { Settings } = await import("../../src/config/settings");
	const { EventBus } = await import("../../src/utils/event-bus");
	const cwd = options.cwd ?? work, bus = new EventBus();
	const result = await loadExtensions(paths, cwd, bus);
	expect(result.errors).toEqual([]); expect(result.extensions.length).toBe(paths.length);
	if (options.factory) result.extensions.push(await loadExtensionFromFactory(options.factory, cwd, bus, result.runtime));
	const auth = await AuthStorage.create(path.join(home, `${crypto.randomUUID()}.db`));
	const settings = Settings.isolated(); const session = SessionManager.inMemory(cwd);
	const runner = new ExtensionRunner(result.extensions, result.runtime, cwd, session, new ModelRegistry(auth), undefined, settings,
		undefined, undefined, options.sub ? { kind: "sub", name: "sub", depth: 1, id: "fixture" } : undefined);
	const notices: Notice[] = [], errors: string[] = [];
	const record = (message: CustomMessagePayload, via: string, options: unknown) => {
		if (typeof message === "string" || !message.customType) throw new Error("Expected a typed extension notice");
		notices.push({ customType: message.customType, content: message.content, via, options });
	};
	runner.onError(e => errors.push(`${e.event}: ${e.error}`));
	runner.initialize({
		sendMessage: (m, opts) => record(m, "legacy", opts),
		sendMessageWithReceipt: async (m, opts) => {
			record(m, "receipt", opts);
			const sessionId = session.getSessionId();
			return (options.admit?.() ?? true) ? { admitted: true, sessionId, location: "queue", deliverAs: opts?.deliverAs ?? "aside" }
				: { admitted: false, sessionId, reason: "admission-failed" };
		},
		setLabel: () => {},
		sendUserMessage: async () => {}, appendEntry: () => {}, getActiveTools: () => [], getAllTools: () => [],
		setActiveTools: async () => {}, getCommands: () => [], setModel: async () => false,
		getThinkingLevel: () => undefined, setThinkingLevel: () => {}, getSessionName: () => undefined, setSessionName: async () => {},
		...options.actions,
	}, { getModel: () => undefined, isIdle: () => true, abort: () => {}, hasPendingMessages: () => false,
		shutdown: () => {}, getContextUsage: () => undefined, compact: async () => {}, getSystemPrompt: () => [] },
	undefined, options.ui ? { ...runner.getUIContext(), ...options.ui } : undefined);
	if (options.clock) {
		const clock = options.clock, create = runner.createContext.bind(runner);
		runner.createContext = (...args) => Object.assign(create(...args), { setTimeout: clock.set, clearTimer: clock.clear });
	}
	let closed = false;
	return { runner, session, notices, settings, async close() {
		if (closed) return; closed = true;
		try { await runner.emit({ type: "session_shutdown" }); }
		finally { runner.clearManagedTimers(); runner.disposeFileFallbacks(); disposeLoadedExtensions(result); auth.close(); }
		expect(errors).toEqual([]);
	} };
}
