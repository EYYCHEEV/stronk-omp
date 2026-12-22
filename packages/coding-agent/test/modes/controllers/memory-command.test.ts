import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

describe("CommandController /memory", () => {
	it("lists mental models on the active bank on the first command", async () => {
		const listMentalModels = vi.fn(async () => ({ items: [] }));
		const showStatus = vi.fn();
		const state = { bankId: "fixture", config: { mentalModelsEnabled: true }, client: { listMentalModels } };
		const session = {
			settings: Settings.isolated({ "memory.backend": "hindsight" }),
			sessionManager: { getCwd: () => "/tmp/project" },
			getHindsightSessionState: () => state,
		};
		const ctx = {
			session,
			commandSession: () => session,
			showStatus,
		} as unknown as InteractiveModeContext;
		await new CommandController(ctx).handleMemoryCommand("/memory mm list");
		expect(listMentalModels).toHaveBeenCalledWith("fixture", { detail: "metadata" });
		expect(showStatus).toHaveBeenCalledWith("No mental models on bank fixture.");
	});

	it.each([
		["off", "/memory stats", "Memory backend is off — there is nothing to show."],
		["off", "/memory diagnose", "Memory backend is off — there is nothing to show."],
		["local", "/memory stats", "Memory stats is not available for the local backend."],
	])("backend %p: %s warns %p", async (backend, command, warning) => {
		const showWarning = vi.fn();
		const session = {
			settings: Settings.isolated({ "memory.backend": backend }),
			sessionManager: { getCwd: () => "/tmp/project" },
		};
		const ctx = { commandSession: () => session, showWarning } as unknown as InteractiveModeContext;
		await new CommandController(ctx).handleMemoryCommand(command);
		expect(showWarning).toHaveBeenCalledWith(warning);
	});
});
