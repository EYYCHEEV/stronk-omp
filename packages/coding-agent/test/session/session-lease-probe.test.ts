import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

/** A separate realm holding a draft claim, with no journal on disk, until stdin closes or it crashes. */
async function owner(id: string, dir: TempDir) {
	const file = dir.join("draft.jsonl");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd, draftDirectories: [cwd] });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim draft: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * A stand-in for a daemon on its way out on this runtime dir's endpoint, until killed: it welcomes
 * clients and refuses every request as restarting, refuses every hello as shutting down, drops
 * the connection on the first request after the hello, or holds that request: it prints "asked",
 * answers once its stdin gets a line, and prints "continued" when the same connection asks again.
 * It runs in its own process because a synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello" | "drop" | "hold") {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, refuse, welcome] = process.argv.slice(-3);
let answer;
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	let held = false;
	conn.start(line => {
		if (refuse === "hello") {
			conn.send(JSON.stringify({ error: "Daemon is shutting down" }));
			conn.end();
		} else if (welcomed && refuse === "drop") {
			conn.end();
		} else if (welcomed && refuse === "hold") {
			process.stdout.write(held ? "continued" : "asked");
			held = true;
			answer = () => conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: true, result: "held" }));
		} else if (welcomed) {
			conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: "Daemon is restarting" }));
		} else {
			welcomed = true;
			conn.send(welcome);
		}
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) answer();`,
			daemonEndpoint(),
			refuse,
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * A separate realm holding a draft claim made before any daemon runs. Its enrollment timer never fires by itself:
 * the first line on its stdin runs that timer and then `act` at once, while the enrollment is unanswered, and
 * the second line releases the lease `act` put in `lease`. It prints a word after each step.
 */
async function offlineRealm(
	id: string,
	dir: TempDir,
	act: string,
	setup = "const release = storage.claimSession(id, file, { draftCwd: cwd });",
) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import assert from "node:assert/strict";
import { FileSessionStorage, tryAcquireSessionLease } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const setInterval = globalThis.setInterval;
let enroll, lease;
globalThis.setInterval = (run, ms) => ms === 500 ? ((enroll = run), setInterval(() => {}, 60_000)) : setInterval(run, ms);
const storage = new FileSessionStorage();
${setup}
process.stdout.write("offline");
const lines = console[Symbol.asyncIterator]();
await lines.next();
// A named pipe cannot be checked for a daemon, so on Windows the first claim already probed and backs off for 1 s.
if (process.platform === "win32") await Bun.sleep(1_100);
enroll();
${act}
process.stdout.write(lease ? "held" : "refused");
await lines.next();
lease?.release();
process.stdout.write("released");
await lines.next();`,
			id,
			dir.join("draft.jsonl"),
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const output = child.stdout.getReader();
	const next = async () => {
		const { done, value } = await output.read();
		if (done) throw new Error(`Offline realm exited: ${await new Response(child.stderr).text()}`);
		return new TextDecoder().decode(value);
	};
	expect(await next()).toBe("offline");
	return {
		step: () => {
			child.stdin.write("\n");
			child.stdin.flush();
			return next();
		},
		async [Symbol.asyncDispose]() {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

describe("session lease bridge", () => {
	it.each(["request", "hello", "drop"] as const)(
		"opens a session offline at once while its daemon refuses (%s) on the way out, then enrolls it with the successor",
		async refuse => {
			await using daemon = await IsolatedDaemon.create();
			const id = Bun.randomUUIDv7();
			const exiting = await exitingDaemon(refuse);
			const started = performance.now();
			const lease = await Promise.try(() => tryAcquireSessionLease(id)).finally(() => {
				exiting.kill("SIGKILL");
				return exiting.exited;
			});
			// Not the host's synchronous lease timeout (10s), and not an error.
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(lease).not.toBeNull();
			try {
				const peer = await daemonClient();
				daemon.track(peer.welcome.daemon.pid);
				const params = { profile: getSessionsDir(), ids: [id] };
				await waitFor(
					async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
					"offline lease enrollment with the successor",
				);
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
		},
		30_000,
	);

	it("keeps the event loop running while a daemon is slow to answer an idle session's enrollment", async () => {
		await using daemon = await IsolatedDaemon.create();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			const slow = await exitingDaemon("hold");
			const output = slow.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// A thread blocked on the answer gets here only after giving this connection up.
				slow.stdin.write("\n");
				slow.stdin.flush();
				expect(await next()).toBe("continued");
			} finally {
				slow.kill("SIGKILL");
				await slow.exited;
			}
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"enrollment with the next daemon",
			);
			lease!.assertHeld();
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("asks again on a new connection when a daemon never answers an idle session's enrollment", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const lease = tryAcquireSessionLease(Bun.randomUUIDv7());
		expect(lease).not.toBeNull();
		try {
			const silent = await exitingDaemon("hold");
			const output = silent.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// Nothing else in this realm asks the daemon anything: only the enrollment's own deadline can move on.
				expect(await next()).toBe("asked");
				lease!.assertHeld();
			} finally {
				silent.kill("SIGKILL");
				await silent.exited;
			}
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("gives back an enrollment released on its way before the session is claimed again", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-retake-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(id, dir, "release(); lease = tryAcquireSessionLease(id);");
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const params = { profile: getSessionsDir(), ids: [id] };
		expect(await realm.step()).toBe("held");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);
		const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
			SESSION_LEASES_KIND,
			"beginMove",
			{ profile: params.profile },
		);
		await peer.call(SESSION_LEASES_KIND, "endMove", { token });
		expect(owners).toEqual([]); // The new claim does not carry the released draft's identity.
		expect(await realm.step()).toBe("released");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([false]);
	}, 30_000);

	it("fences a refused offline journal and its open descriptor without blocking another session", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-refused-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(
			id,
			dir,
			`assert.throws(() => writer.appendSync("lost"), /Another writer holds/);
lease = tryAcquireSessionLease("other");
assert.equal(storage.claimSession(id, file), null);
assert.throws(() => storage.updateSessionOwner(id, file, { draftCwd: cwd, draftDirectories: [] }), /Another writer holds/);
await assert.rejects(writer.close(), /Another writer holds/);
assert.throws(() => storage.writeTextSync(file, "lost"), /Another writer holds/);
storage.writeTextSync(cwd + "/other.jsonl", "safe");`,
			`storage.claimSession(id, file, { managed: true });
const writer = storage.openWriter(file, { managed: true });
writer.appendSync("original");`,
		);
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		// Another process claimed the session before the realm reached the daemon.
		const claim = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		expect(await realm.step()).toBe("held");
		expect(await Bun.file(dir.join("draft.jsonl")).text()).toBe("original");
		expect(await Bun.file(dir.join("other.jsonl")).text()).toBe("safe");
		const probe = { profile: claim.profile, ids: [id, "other"] };
		expect(await peer.call(SESSION_LEASES_KIND, "probe", probe)).toEqual([true, true]);
		expect(await realm.step()).toBe("released");
		expect(await peer.call(SESSION_LEASES_KIND, "probe", probe)).toEqual([true, false]);
	}, 30_000);

	it("still blocks unrelated journal writes when a project move fences offline enrollment", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-fenced-");
		await using realm = await offlineRealm(
			Bun.randomUUIDv7(),
			dir,
			`assert.throws(() => storage.writeTextSync(cwd + "/other.jsonl", "lost"), /project move/);`,
		);
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const { token } = await peer.call<{ token: string }>(SESSION_LEASES_KIND, "beginMove", {
			profile: getSessionsDir(),
		});
		try {
			expect(await realm.step()).toBe("refused");
			expect(await Bun.file(dir.join("other.jsonl")).exists()).toBe(false);
		} finally {
			await peer.call(SESSION_LEASES_KIND, "endMove", { token });
		}
	}, 30_000);

	it("continues a manager that lost offline ownership in a sibling and saves a fresh child", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-sibling-");
		const id = Bun.randomUUIDv7();
		const manager = path.join(import.meta.dir, "../../src/session/session-manager.ts");
		await using realm = await offlineRealm(
			id,
			dir,
			`assert.equal(parent.isOwnedElsewhere(), true);
const child = SessionManager.create(cwd, cwd, storage);
await child.ensureOnDisk();
child.appendMessage({ role: "user", content: "child turn", timestamp: Date.now() });
await child.close();
parent.appendMessage({ role: "user", content: "continued turn", timestamp: Date.now() });
await parent.close();
assert.equal(parent.getHeader().continuationOf, id);
lease = tryAcquireSessionLease(child.getSessionId());`,
			`import { SessionManager } from ${JSON.stringify(manager)};
const parent = SessionManager.create(cwd, cwd, storage, { sessionId: id });
await parent.ensureOnDisk();
parent.appendMessage({ role: "user", content: "original turn", timestamp: Date.now() });
await parent.flush();`,
		);
		const original = dir.join(fs.readdirSync(dir.path()).find(name => name.endsWith(`_${id}.jsonl`))!);
		const before = await Bun.file(original).text();
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const claim = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		expect(await realm.step()).toBe("held");
		expect(await Bun.file(original).text()).toBe(before);
		const journals = fs
			.readdirSync(dir.path())
			.filter(name => name.endsWith(".jsonl") && dir.join(name) !== original);
		const turns = await Promise.all(journals.map(name => Bun.file(dir.join(name)).text()));
		expect(turns).toHaveLength(2);
		expect(turns.some(text => text.includes("child turn") && !text.includes("original turn"))).toBe(true);
		expect(turns.some(text => text.includes("continued turn") && text.includes("original turn"))).toBe(true);
	}, 30_000);

	it("keeps same-realm claims refcounted but takes no cross-process lock offline", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		using dir = TempDir.createSync("omp-lease-offline-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const child = await owner(id, dir);
		try {
			expect(isSessionLeaseHeld(id)).toBe(false);
			const first = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
			const second = storage.claimSession(id, dir.join("draft.jsonl"));
			expect(first).not.toBeNull();
			expect(second).not.toBeNull();
			first!();
			expect(tryAcquireSessionLease(id)).toBeNull();
			second!();
			expect(isSessionLeaseHeld(id)).toBe(false);
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	}, 15_000);

	it("enrolls an already-open idle draft when its daemon starts later", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment",
			);
			const newCwd = dir.join("new");
			storage.updateSessionOwner(id, file, { draftCwd: newCwd, draftDirectories: [] });
			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: params.profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: newCwd, directories: [] });
				expect(() =>
					storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] }),
				).toThrow();
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			release!();
		}
	}, 15_000);

	it("exposes draft owners, refuses contention and fenced claims, and reclaims a crashed owner's lease", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-broker-");
		const id = "held with spaces/../x";
		const child = await owner(id, dir);
		try {
			expect(probeSessionLeases(["", "free", id])).toEqual({ held: [id], unknown: [] });
			expect(tryAcquireSessionLease(id)).toBeNull();
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", id, "free"], {
				env: process.env,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [id], unknown: [] });
			const client = await daemonClient();
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: getSessionsDir() },
			);
			try {
				expect(owners).toContainEqual({
					id,
					file: dir.join("draft.jsonl"),
					cwd: dir.path(),
					directories: [dir.path()],
				});
				expect(() => tryAcquireSessionLease("fenced")).toThrow();
				// The draft claim is a bare storage owner, not a movable SessionManager.
				// Its realm must receive the freeze and return that refusal over the control connection.
				await expect(client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] })).rejects.toThrow(
					"uncooperative session holder",
				);
			} finally {
				await client.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		await waitFor(() => isSessionLeaseHeld(id) === false, "crashed draft lease release");
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	// Windows has no SIGSTOP to stall a daemon with.
	it.skipIf(process.platform === "win32")(
		"takes a claim back from a daemon that stalled past the reply deadline and then went on",
		async () => {
			await using _daemon = await IsolatedDaemon.running();
			const peer = await daemonClient();
			const { pid } = peer.welcome.daemon;
			const profile = getSessionsDir();
			const held = async (id: string) =>
				(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] }))[0];
			const id = Bun.randomUUIDv7();
			const lease = tryAcquireSessionLease(id);
			expect(await held(id)).toBe(true);
			try {
				process.kill(pid, "SIGSTOP");
				try {
					// Blocks until the deadline, then gives the connection up.
					tryAcquireSessionLease(Bun.randomUUIDv7())!.release();
				} finally {
					process.kill(pid, "SIGCONT");
				}
				// The daemon granting a new claim means the next connection already asked for the old one.
				await waitFor(async () => {
					const next = Bun.randomUUIDv7();
					const nextLease = tryAcquireSessionLease(next);
					try {
						return await held(next);
					} finally {
						nextLease!.release();
					}
				}, "a claim on the next connection");
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
			expect(await held(id)).toBe(false);
		},
		40_000,
	);

	it("keeps writing through a claim whose daemon died, and claims it again from the next daemon", async () => {
		await using daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"the claim on the next daemon",
			);
			lease!.assertHeld();
		} finally {
			// A session close must not fail on a claim its daemon lost (#22618).
			lease!.release();
		}
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);
});
