import { expect } from "bun:test";
import { host, offline, work } from "./harness";

offline(import.meta.path, "Registered Python eval persists within a kernel, resets state and enforces deny before execution", async () => {
	const { BUILTIN_TOOLS } = await import("../../src/tools");
	const { ExtensionToolWrapper } = await import("../../src/extensibility/extensions/wrapper");
	const { cfgToolsApproval } = await import("../../src/tools/settings");
	const { disposeAllKernelSessions } = await import("../../src/eval/py/executor");
	const { disposePyToolBridge } = await import("../../src/eval/py/tool-bridge");
	const h = await host([]);
	try {
		cfgToolsApproval.set(h.settings, { eval: "allow" });
		const tool = await BUILTIN_TOOLS.eval({ cwd: work, hasUI: false, getSessionFile: () => null,
			getEvalSessionId: () => h.session.getSessionId(), getSessionSpawns: () => null, settings: h.settings });
		expect(tool?.name).toBe("eval"); const wrapped = new ExtensionToolWrapper(tool!, h.runner);
		const cell = (code: string, reset = false) => wrapped.execute(crypto.randomUUID(), { language: "py", code, reset });
		await cell("l1_value = 41"); const result = await cell("print(l1_value + 1)");
		expect(result.content).toContainEqual({ type: "text", text: "42" });
		expect(result.details).toMatchObject({ language: "python", languages: ["python"], cells: [{ language: "python", status: "complete", exitCode: 0, output: "42" }] });
		const fresh = await cell("print('l1_value' in globals())", true);
		expect(fresh.content).toContainEqual({ type: "text", text: expect.stringContaining("False") });
		cfgToolsApproval.set(h.settings, { eval: "deny" });
		const marker = `${work}/must-not-exist`;
		await expect(cell(`from pathlib import Path; Path(${JSON.stringify(marker)}).touch()`)).rejects.toThrow(/denied|blocked by user policy/i);
		expect(await Bun.file(marker).exists()).toBe(false);
	} finally { await disposeAllKernelSessions(); await disposePyToolBridge(); await h.close(); }
});
