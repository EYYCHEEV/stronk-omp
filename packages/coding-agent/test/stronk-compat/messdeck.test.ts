import { expect, spyOn } from "bun:test";
import { mkdirSync } from "node:fs";
import { bundles, calls, cli, Clock, entry, home, host, offline, put, until } from "./harness";

const tools = ["messdeck_ack", "messdeck_claim", "messdeck_inbox", "messdeck_send", "messdeck_whoami"];
offline(import.meta.path, "Messdeck deployed variants register correctly; HQ wakes once per key and stops", async () => {
	// Use the installed entrypoints, not test factories with an imitation ExtensionAPI.
	process.env.HERDR_PANE_ID = "pane-fixture";
	const registry = `${home}/.local/state/fleet-commander/registry.json`;
	const clock = new Clock(), date = spyOn(Date, "now").mockImplementation(() => clock.now);
	try {
		for (const id of bundles.filter(k => /^(mail|file)-/.test(k))) {
			const h = await host([entry(id)]);
			try { expect(h.runner.getAllRegisteredTools().map(t => t.definition.name).sort(), id).toEqual(id.startsWith("mail-") ? tools : []); }
			finally { await h.close(); }
		}
		put(registry, JSON.stringify({ agents: { fixture: { pane_id: "pane-fixture", tab: "LAB" } } }));
		put(`${home}/record`, JSON.stringify({ id: "fixture-1", sender: "sender", tab: "LAB", kind: "INFO", key: "KABCDEF", urgency: "now" }) + "\n");
		process.env.MESSDECK_BIN = cli("messdeck", `case "$1" in
whoami) echo 'role fixture state released';;
wait) cat "$HOME/record";;
open) echo 'open for fixture under 24 hours: 0';;
receipt) :;;
*) echo unexpected >> "$HOME/unexpected"; exit 2;; esac`);
		const h = await host([entry("mail-2530c4b0")], { clock });
		try {
			await h.runner.emit({ type: "session_start" }); await clock.fire(0);
			await until("repeated wait completed", () => clock.delays.includes(250));
			await clock.fire(250); await until("second cycle completed", () => clock.delays.includes(250));
			expect(calls("messdeck").filter(s => s.startsWith("wait ")).length).toBeGreaterThanOrEqual(3);
			expect(h.notices).toHaveLength(1);
			expect(h.notices[0]).toMatchObject({ customType: "messdeck.mail", content: expect.stringContaining("KABCDEF"), options: { triggerTurn: true } });
		} finally { await h.close(); }
		expect(clock.delays).toEqual([]);

		// HQ chooses the inbox plan only if its pane and current session agree.
		const cwd = `${home}/fleet/hq`; mkdirSync(cwd, { recursive: true });
		put(registry, JSON.stringify({ agents: { ives: { pane_id: "pane-fixture" } } }));
		put(`${home}/fleet/tabs/LAB/TO-HQ.md`, "synthetic inbox entry\n");
		put(`${home}/inbox`, JSON.stringify({ build: "fixture", late: [], entries: [{ key: "LAB:0000000000000001:0000000000000002:1" }] }) + "\n");
		cli("fleet", `test "$*" = 'inbox --peek --json' || { touch "$HOME/unexpected"; exit 2; }; cat "$HOME/inbox"`);
		cli("herdr", `test "$*" = '--session fleet agent get pane-fixture' || { touch "$HOME/unexpected"; exit 2; }; cat "$HOME/session"`);
		const file = await host([entry("file-d125b7a7")], { cwd, clock });
		put(`${home}/session`, JSON.stringify({ result: { agent: { agent: "omp", pane_id: "pane-fixture", agent_session: { kind: "path", value: `${cwd}/session_${file.session.getSessionId()}.jsonl` } } } }));
		try {
			const initial = clock.countScheduled(60000);
			await file.runner.emit({ type: "session_start" });
			// Each completed peek arms a read timeout, cancels it, then arms the next backstop.
			await until("initial peek finished", () => clock.countScheduled(60000) >= initial + 2);
			expect(file.notices).toEqual([]); // An unread key must survive the first minute.
			await clock.fire(60000);
			await until("first inbox delivery finished", () => clock.countScheduled(60000) >= initial + 4);
			expect(file.notices).toHaveLength(1);
			await clock.fire(60000);
			await until("same-key peek finished", () => clock.countScheduled(60000) >= initial + 6);
			expect(calls("fleet")).toEqual(Array(3).fill("inbox --peek --json"));
			expect(file.notices).toHaveLength(1);
			expect(file.notices[0]).toMatchObject({ customType: "messdeck.file-wake", options: { triggerTurn: true } });
		} finally { await file.close(); }
		expect(clock.delays).toEqual([]);
		put(`${home}/fleet/tabs/LAB/TO-HQ.md`, "synthetic change after shutdown\n");
		await Bun.sleep(0);
		expect(clock.delays).toEqual([]); expect(calls("fleet")).toHaveLength(3);
		expect(await Bun.file(`${home}/unexpected`).exists()).toBe(false);
	} finally { date.mockRestore(); }
});
