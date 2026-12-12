import { expect } from "bun:test";
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionUIContext } from "../../src/extensibility/extensions/types";
import { host, home, installPartTwo, offline, put, work } from "./harness";

offline(import.meta.path, "workstation extensions deliver their outcomes; the read guard and interceptor veto independently", async () => {
	const { Type } = await import("@oh-my-pi/omptype/typebox");
	const { ExtensionToolWrapper } = await import("../../src/extensibility/extensions/wrapper");
	const { cfgToolsApproval, cfgToolInterceptorEnabled, cfgToolInterceptorRules } = await import("../../src/tools/settings");
	const { getThemeByName } = await import("@oh-my-pi/pi-tui/theme");
	const theme = await getThemeByName("dark"); if (!theme) throw new Error("Missing bundled dark theme");
	const { createAssistantMessage } = await import("../helpers/agent-session-setup");
	// Deployed skill discovery also consults the initialized host settings singleton.
	const { Settings } = await import("../../src/config/settings");
	await Settings.init({ cwd: work, agentDir: `${home}/.omp/agent`, inMemory: true });
	const dir = join(installPartTwo(), "extensions");
	const names = ["dollar-skill-trigger", "skill-use-record", "lane-loader", "auto-resume-aborted", "agent-turn-timer", "profile-marker", "thinking-divider"];
	const marker = join(dir, "profile-marker.ts"), resumes: unknown[] = [], reads: string[] = [];
	let approvals = 0, renderTimer: (() => unknown) | undefined;
	const keys = new Set<Parameters<ExtensionUIContext["onTerminalInput"]>[0]>();
	Object.assign(process.env, { SFLEET_FLEET: "ives", SFLEET_AGENT: "fixture", OMP_SKILL_USE_RECORD_DIR: `${home}/records` });
	process.argv.push("--config", `${home}/.omp/profiles/sp-osxhi.yml`);
	const h = await host(names.map(n => join(dir, n + ".ts")), { actions: {
		getCommands: () => [{ source: "skill", name: "skill:fixture" }], sendUserMessage: async m => { resumes.push(m); },
	}, ui: { onTerminalInput(handler) { keys.add(handler); return () => { keys.delete(handler); }; },
		registerStatusSegment(_key, def) { if (def.id === "agent-turn-timer") renderTimer = def.render; return () => { renderTimer = undefined; }; },
	} });
	const reader = (owner: typeof h) => new ExtensionToolWrapper({ name: "read", label: "Read", description: "Read a synthetic fixture",
		parameters: Type.Object({ path: Type.String() }), async execute(_id, args) { reads.push(args.path);
			return { content: [{ type: "text", text: readFileSync(args.path, "utf8") }], details: {} }; } }, owner.runner);
	const benign = join(work, "ordinary.txt"); put(benign, "allowed");
	try {
		expect(process.env.OMP_PROFILE_NAME).toBe("sp-osxhi"); process.argv.splice(-2);
		await h.runner.emit({ type: "session_start" });
		const brief = `${work}/lane/BRIEF.md`; put(brief, "Fixture lane directive\nRulings: none\n");
		Object.assign(process.env, { OMP_LANE_BRIEF: brief, OMP_LANE_HQ: `${work}/hq` });
		put(`${work}/hq/WORKER-RULES.md`, "Fixture rules"); put(`${work}/hq/STANDING-RULINGS.json`, '{"rulings":[]}');
		await h.runner.emit({ type: "session_ready", sessionId: h.session.getSessionId() });
		expect(h.notices).toContainEqual(expect.objectContaining({ customType: "omp-lane-loader", content: expect.stringContaining("Fixture lane directive") }));
		expect((await h.runner.emitInput("$fixture argument", undefined, "interactive")).text).toBe("/skill:fixture argument");
		const completion = { type: "message_end", message: { role: "custom", customType: "skill-prompt", content: "fixture",
			display: false, details: { name: "fixture" }, timestamp: Date.now() } } as const;
		await h.runner.emit(completion); await h.runner.emit(completion);
		const rows = readdirSync(`${home}/records`).flatMap(f => readFileSync(join(home,"records",f),"utf8").trimEnd().split("\n"));
		expect(rows).toHaveLength(1); expect(rows[0]).toMatch(/\tfixture\tfixture\t/);
		const message = { ...createAssistantMessage("partial output"), stopReason: "aborted" as const, errorMessage: "Request was aborted" };
		for (const runId of ["automatic", "operator"]) {
			await h.runner.emit({ type: "agent_activity_state", state: "running", runId });
			expect(renderTimer?.()).toMatch(/^\d+s$/);
			if (runId === "operator") for (const handler of keys) handler("\x1b");
			await h.runner.emit({ type: "message_end", message });
			const end = { type: "agent_activity_state", state: "settled", outcome: "interrupted", runId } as const;
			await h.runner.emit(end); await h.runner.emit(end); expect(resumes).toEqual(["resume"]);
		}
		await h.runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined }); expect(renderTimer?.()).toBe("");
		const [divider] = h.runner.getAssistantThinkingRenderers(); const component = divider({ text: "fixture", contentIndex: 0, thinkingIndex: 0, requestRender() {} }, theme);
		for (const width of [3, 11]) expect(component?.render(width)).toEqual([theme.fg("muted", "─".repeat(width))]);

		// This pin gates tools on lane admission. It does not sandbox individual paths once admitted.
		put(`${work}/outside.md`, "outside"); symlinkSync(`${work}/outside.md`, `${work}/lane/out.md`);
		process.env.OMP_LANE_BRIEF = `${work}/lane/out.md`; await h.session.newSession();
		await h.runner.emit({ type: "session_ready", sessionId: h.session.getSessionId() });
		await expect(reader(h).execute("lane", { path: benign })).rejects.toThrow(/outside the lane/); expect(reads).toEqual([]);
	} finally { await h.close(); }
	const unprofiled = await host([marker]); try { expect(process.env.OMP_PROFILE_NAME).toBeUndefined(); } finally { await unprofiled.close(); }

	const guard = await host([join(dir,"safe-read-block/index.ts")]);
	try {
		const policy = JSON.parse(readFileSync(join(dir, "safe-read-block/path-policy.json"), "utf8"));
		const name = policy.protectedBasenames[0]; expect(basename(name)).toBe(name);
		const protectedFixture = join(work, name); put(protectedFixture, "synthetic only");
		const wrapped = reader(guard); cfgToolsApproval.set(guard.settings, { read: "allow" });
		expect((await wrapped.execute("permitted", { path: benign })).content[0]).toMatchObject({ text: "allowed" });
		await expect(wrapped.execute("protected", { path: protectedFixture })).rejects.toThrow(policy.fixedReason);
		expect(reads).toEqual([benign]);
	} finally { await guard.close(); }
	const core = await host([], { ui: { approve: async () => { approvals++; return "once"; } } });
	try {
		cfgToolsApproval.set(core.settings, { read: "prompt" }); cfgToolInterceptorEnabled.set(core.settings, true);
		cfgToolInterceptorRules.set(core.settings, [{ tools: "read", pattern: "fixture-intercept", message: "Use the fixture reader" }]);
		const wrapped = reader(core);
		await expect(wrapped.execute("intercepted", { path: join(work, "fixture-intercept") })).rejects.toThrow(/Use the fixture reader/);
		expect(approvals).toBe(0); expect(reads).toEqual([benign]);
		await wrapped.execute("approved", { path: benign }); expect(approvals).toBe(1); expect(reads).toEqual([benign, benign]);
	} finally { await core.close(); }
});
