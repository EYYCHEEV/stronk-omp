import { expect, spyOn } from "bun:test";
import { createServer, type Socket } from "node:net";
import { entry, home, host, offline, until } from "./harness";

offline(import.meta.path, "Herdr v9 reports the root session and ordered approval/continuation states over NDJSON", async () => {
	const { ExtensionToolWrapper } = await import("../../src/extensibility/extensions/wrapper");
	const { Type } = await import("@oh-my-pi/omptype/typebox");
	const { cfgToolsApproval } = await import("../../src/tools/settings");
	const socketPath = `${home}/bridge.sock`, debounce = 137;
	Object.assign(process.env, { HERDR_ENV: "1", HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: "fixture-pane", HERDR_OMP_IDLE_DEBOUNCE_MS: String(debounce) });
	expect(await Bun.file(entry("herdr")).text()).toContain("HERDR_INTEGRATION_VERSION=9");
	type Report = { id: string; method: string; params: { agent_session_id?: string; agent_session_path?: string; state?: string; seq: number; session_start_source?: string } };
	const frames: Report[] = [], peers = new Set<Socket>();
	const server = createServer(peer => {
		peers.add(peer); peer.on("close", () => peers.delete(peer)); let pending = "";
		peer.setEncoding("utf8"); peer.on("data", block => { pending += block;
			while (pending.includes("\n")) { const n = pending.indexOf("\n"); const frame = JSON.parse(pending.slice(0,n)); pending = pending.slice(n+1);
				frames.push(frame); peer.write(JSON.stringify({ id: frame.id, result: {} }) + "\n"); }
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
	const answer = Promise.withResolvers<"once">(); const h = await host([entry("herdr")], { ui: { approve: () => answer.promise } });
	const states = () => frames.filter(f => f.method === "pane.report_agent").map(f => f.params.state);
	const seen = (count: number) => until(`${count} acknowledged states`, () => states().length >= count && peers.size === 0);
	const realTimeout = globalThis.setTimeout; let settle: (() => void) | undefined;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		if (ms !== debounce) return realTimeout(fn, ms, ...args);
		settle = () => fn(...args); return { unref() {} };
	}) as typeof setTimeout);
	let toolRun: Promise<unknown> | undefined;
	try {
		await h.runner.emit({ type: "session_start" }); await seen(1);
		const previousSessionFile = h.session.getSessionFile() ?? undefined;
		await h.session.newSession(); await h.runner.emit({ type: "session_switch", reason: "resume", previousSessionFile }); await seen(2);
		const sessions = frames.filter(f => f.method === "pane.report_agent_session");
		expect(sessions.map(f => f.params.session_start_source)).toEqual(["startup", "resume"]);
		expect(sessions[1].params.agent_session_id).toBe(h.session.getSessionId());
		await h.runner.emit({ type: "agent_start" }); await seen(3);
		cfgToolsApproval.set(h.settings, { fixture: "prompt" }); let executed = false;
		const wrapped = new ExtensionToolWrapper({ name: "fixture", label: "Fixture", description: "Local approval probe", parameters: Type.Object({}),
			async execute() { executed = true; return { content: [{ type: "text", text: "ok" }], details: {} }; } }, h.runner);
		toolRun = wrapped.execute("fixture-approval", {}); await seen(4);
		expect(states().at(-1)).toBe("blocked"); expect(executed).toBe(false);
		answer.resolve("once"); await toolRun; await seen(5); expect(executed).toBe(true);
		await h.runner.emit({ type: "agent_end", messages: [], willContinue: true }); expect(settle).toBeUndefined();
		expect(states().slice(2)).toEqual(["working", "blocked", "working"]);
		await h.runner.emit({ type: "agent_end", messages: [] }); expect(settle).toBeFunction(); settle!(); await seen(6);
		expect(states()).toEqual(["idle", "idle", "working", "blocked", "working", "idle"]);
		let seq = 0;
		for (const frame of frames) {
			expect(["pane.report_agent", "pane.report_agent_session"]).toContain(frame.method); expect(frame.id).toBeString();
			expect(frame.params).toMatchObject({ pane_id: "fixture-pane", source: "herdr:omp", agent: "omp" });
			expect(frame.params.agent_session_path ?? frame.params.agent_session_id).toBeTruthy();
			expect(frame.params.seq).toBeGreaterThan(seq); seq = frame.params.seq;
		}
	} finally {
		answer.resolve("once"); await toolRun?.catch(() => {}); timer.mockRestore();
		try { await h.close(); } finally { for (const peer of peers) peer.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
	}
});
