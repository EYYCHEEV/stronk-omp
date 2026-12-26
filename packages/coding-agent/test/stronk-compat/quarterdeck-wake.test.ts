import { expect, spyOn } from "bun:test";
import { dirname, join } from "node:path";
import { calls, cli, Clock, entry, home, host, offline, put } from "./harness";

offline(import.meta.path, "Quarterdeck v0.2.4 filters, retries unadmitted mail, supports legacy hosts and reports wake health", async () => {
	const path = entry("quarterdeck"), dir = dirname(path), clock = new Clock();
	expect((await Bun.file(join(dir, "package.json")).json()).version).toBe("0.2.4");
	process.env.QUARTERDECK_CONFIG = `${home}/bot.json`;
	put(process.env.QUARTERDECK_CONFIG, JSON.stringify({ adapter: { bot: "fixture" } }));
	// Pruning must see this synthetic notification as still unacknowledged.
	const mail = { id: "fixture-id", sender: "fixture", subject: "URGENT fixture" };
	put(`${home}/unacked`, JSON.stringify(mail) + "\n");
	process.env.QUARTERDECK_QD = cli("qd", `case "$3" in wait) cat "$HOME/unacked";; owed) :;; *) touch "$HOME/unexpected"; exit 2;; esac`);
	const notify = { type: "mcp_notification", server: "quarterdeck", method: "notifications/quarterdeck/mail", params: { messages: [mail] } } as const;
	const date = spyOn(Date, "now").mockImplementation(() => clock.now);
	try {
		let accept = false;
		const h = await host([path], { clock, admit: () => accept });
		try {
			await h.runner.emit({ type: "session_start" }); await h.runner.emit({ type: "session_ready", sessionId: h.session.getSessionId() });
			await h.runner.emit({ ...notify, method: "notifications/fixture/other" });
			await h.runner.emit({ ...notify, server: "other" }); expect(h.notices).toEqual([]);
			await h.runner.emit(notify); expect(h.notices).toHaveLength(1);
			expect(h.notices[0]).toMatchObject({ customType: "quarterdeck.mail", via: "receipt", options: { deliverAs: "aside", triggerTurn: true } });
			accept = true; await clock.fire(1000); // No new notification: retry the retained original.
			expect(h.notices).toEqual([h.notices[0], h.notices[0]]);
			await h.runner.emit(notify); expect(h.notices).toHaveLength(2);
			await h.runner.emit({ type: "agent_activity_state", state: "settled", outcome: "completed", runId: "fixture" });
			expect(calls("qd").some(s => s.endsWith(" owed"))).toBe(true);
		} finally { await h.close(); }
		expect(clock.delays).toEqual([]);
		const sub = await host([path], { sub: true, clock });
		try { await sub.runner.emit({ type: "session_start" }); await sub.runner.emit(notify); expect(sub.notices).toEqual([]); }
		finally { await sub.close(); }

		const factory = (await import(path)).default;
		const legacy = await host([], { clock, factory: pi => factory(new Proxy(pi, { get(obj, key) {
			if (key === "sendMessageWithReceipt") return undefined;
			const value = Reflect.get(obj, key); return typeof value === "function" ? value.bind(obj) : value;
		} })) });
		try { await legacy.runner.emit({ type: "session_start" }); await legacy.runner.emit(notify);
			expect(legacy.notices).toHaveLength(1); expect(legacy.notices[0]).toMatchObject({ customType: "quarterdeck.mail", via: "legacy", options: { deliverAs: "aside", triggerTurn: true } }); }
		finally { await legacy.close(); }

		// A failed fixture lock merits a health reminder once per context, then again after compaction.
		process.env.QUARTERDECK_PYTHON = cli("lock-fails", "exit 1");
		const unhealthy = await host([path], { clock });
		const ready = { type: "session_ready", sessionId: unhealthy.session.getSessionId() } as const;
		try { await unhealthy.runner.emit({ type: "session_start" }); await unhealthy.runner.emit(ready);
			if (clock.delays.includes(120000)) await clock.fire(120000);
			const health = () => unhealthy.notices.filter(m => m.customType === "quarterdeck.wake-health");
			expect(health()).toHaveLength(1); await unhealthy.runner.emit(ready); expect(health()).toHaveLength(1);
			clock.now += 120000;
			await unhealthy.runner.emit({ type: "session_compact", fromExtension: false, compactionEntry: {
				type: "compaction", id: "compact", parentId: null, timestamp: new Date(clock.now).toISOString(),
				summary: "fixture", firstKeptEntryId: "first", tokensBefore: 10,
			} });
			expect(health()).toHaveLength(2);
		} finally { await unhealthy.close(); }
		expect(clock.delays).toEqual([]); expect(await Bun.file(`${home}/unexpected`).exists()).toBe(false);
	} finally { date.mockRestore(); }
});
