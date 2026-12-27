import { expect, test, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import Launch from "@oh-my-pi/pi-coding-agent/commands/launch";

test("the launch account survives extension-aware parsing alongside the model and effort", () => {
	const args = parseArgs(
		["--oauth-account", "anthropic:45", "--model", "anthropic/claude-opus-5-6", "--thinking", "high", "--no-title"],
		new Map([["oauth-account", { type: "boolean" }]]),
	);
	expect(args).toMatchObject({
		oauthAccount: { provider: "anthropic", credentialId: 45 },
		model: "anthropic/claude-opus-5-6",
		thinking: "high",
		noTitle: true,
		messages: [],
	});
});

test("missing, malformed, unsafe and repeated launch accounts cannot silently drop or change the pin", () => {
	for (const argv of [
		["--oauth-account"],
		["--oauth-account", "--no-title"],
		["--oauth-account=anthropic:0"],
		["--oauth-account", "anthropic:3.2"],
		["--oauth-account", "anthropic:9007199254740992"],
		["--oauth-account", "anthropic:45", "--oauth-account=anthropic:46"],
	]) {
		expect(() => parseArgs(argv)).toThrow(CliUsageError);
	}
});

test("malformed OAuth row IDs exit as CLI usage errors before opening credentials", async () => {
	const previous = process.exitCode;
	const errors: string[] = [];
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		errors.push(String(chunk));
		return true;
	});
	try {
		await new Launch(["--oauth-account", "anthropic:not-an-id"], {
			bin: "omp",
			version: "test",
			commands: new Map(),
		}).run();
		expect(process.exitCode).toBe(2);
		expect(errors.join("")).toContain("--oauth-account");
	} finally {
		stderr.mockRestore();
		process.exitCode = previous ?? 0;
	}
});
