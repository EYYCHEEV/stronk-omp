import { expect } from "bun:test";
import { runInNewContext } from "node:vm";
import type { ToolSession } from "../../src/tools";
import type { ComputerController } from "../../src/tools/computer/supervisor";
import { home, offline, work } from "./harness";

offline(import.meta.path, "computer is an enabled eval prelude, never a standalone tool", async () => {
	const { createAgentSession } = await import("../../src/sdk");
	const { AuthStorage } = await import("../../src/session/auth-storage");
	const { Settings } = await import("../../src/config/settings");
	const { ModelRegistry } = await import("../../src/config/model-registry");
	const { SessionManager } = await import("../../src/session/session-manager");
	const { getBundledModel } = await import("@oh-my-pi/pi-catalog/models");
	const { cfgComputerEnabled } = await import("../../src/tools/settings");
	const { createComputerPrelude } = await import("../../src/tools/computer");
	const { resolveToolTier } = await import("../../src/tools/approval");
	const auth = await AuthStorage.create(`${home}/local.db`);
	const registry = new ModelRegistry(auth);
	const settings = () => Settings.isolated({ "computer.enabled": true, "browser.enabled": false });
	const make = (restrictToolNames: boolean) => createAgentSession({ cwd: work, agentDir: home, authStorage: auth,
		modelRegistry: registry, model: getBundledModel("openai", "gpt-4o-mini"), settings: settings(),
		sessionManager: SessionManager.inMemory(work), disableExtensionDiscovery: true, skills: [], contextFiles: [],
		promptTemplates: [], slashCommands: [], enableMCP: false, enableLsp: false, skipPythonPreflight: true,
		restrictToolNames, toolNames: ["eval"] });
	try {
		const { session } = await make(false);
		try {
			expect(session.getEnabledToolNames()).toContain("eval");
			expect(session.getAllToolNames()).not.toContain("computer");
			const names = () => session.getEvalPreludes().map(p => p.name);
			expect(names(), "active eval is missing its enabled computer prelude").toContain("computer");
			const prelude = session.getEvalPreludes().find(p => p.name === "computer")!;
			expect(prelude.exports).toContain("computer");
			expect(runInNewContext(`${prelude.javascript}\ntypeof computer.capabilities`)).toBe("function");
			const python = Bun.spawnSync(["/usr/bin/python3", "-I", "-c", `${prelude.python}\nprint(callable(computer.capabilities))`]);
			expect(python.exitCode).toBe(0); expect(python.stdout.toString().trim()).toBe("True");
			cfgComputerEnabled.override(session.settings, false); expect(names()).not.toContain("computer");
			cfgComputerEnabled.override(session.settings, true); await session.setActiveToolsByName(["read"]);
			expect(session.getEnabledToolNames()).not.toContain("eval"); expect(names()).not.toContain("computer");
		} finally { await session.dispose(); }
		const { session: restricted } = await make(true);
		try { expect(restricted.getEnabledToolNames()).toEqual(["eval"]); expect(restricted.getEvalPreludes()).toEqual([]); }
		finally { await restricted.dispose(); }
	} finally { auth.close(); }

	const calls: string[] = []; let fail = false;
	const controller: ComputerController = {
		async capabilities() { calls.push("capabilities"); return undefined; },
		async reset() { calls.push("reset"); }, async close() {},
		async run(_code, _timeout, snapshot) { calls.push(`run:${snapshot.readOnly}`);
			return { screenshots: [], returnValue: 42, displays: [{ type: "text", text: "fixture output" }],
				...(fail ? { error: { name: "FixtureError", message: "offline", isToolError: true, isAbort: false } } : {}) }; },
	};
	const dispose: (() => void)[] = [];
	const session: ToolSession = { cwd: work, hasUI: false, settings: settings(), getSessionFile: () => null,
		getSessionSpawns: () => null, registerDisposeCallback: f => { dispose.push(f); } };
	const descriptor = createComputerPrelude(session, () => controller);
	const invoke = (args: unknown) => descriptor.invoke(args, { session, toolCallId: "computer-fixture" });
	try {
		await expect(invoke({ action: "unknown" })).rejects.toThrow(/invalid arguments/);
		await expect(invoke({ action: "call", chain: [{ method: "windows", args: 1 }] })).rejects.toThrow(/invalid arguments/);
		expect(calls).toEqual([]);
		const caps = await invoke({ action: "capabilities" }); expect(caps.details).toBeUndefined(); expect(caps.content.length === 0 || (caps.content.length === 1 && caps.content[0]?.type === "text")).toBe(true);
		const run = { action: "run", code: "return 42", read_only: true };
		expect(resolveToolTier(descriptor, run)).toBe("read");
		expect(await invoke(run)).toMatchObject({ content: [{ type: "text", text: "fixture output" }], details: { value: 42, readOnly: true, screenshots: [] } });
		fail = true;
		const error = await invoke({ action: "call", chain: [{ method: "windows", args: [] }] });
		expect(error).toMatchObject({ isError: true, details: { error: { name: "FixtureError", message: "offline" } } });
		expect(error.content).toContainEqual({ type: "text", text: "FixtureError: offline" });
		expect((await invoke({ action: "close" })).content).toEqual([{ type: "text", text: "Closed computer session" }]);
		expect(calls).toEqual(["capabilities", "run:true", "run:true", "reset"]);
	} finally { for (const cleanup of dispose) cleanup(); }
});
