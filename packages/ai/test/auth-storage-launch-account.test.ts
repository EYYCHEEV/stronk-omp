import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const cases = {
	local: "selects only the bound SQLite row for inference, discovery, history, usage and health",
	broker: "routes a broker pin through the hybrid store without probing the broker's sibling pool",
	missing: "rejects missing, disabled, wrong-provider, API-key and lent rows without committing a pin",
	paused: "rejects a paused provider before binding and when its pause takes effect during a launch",
	removed: "loses access after removal, even with ambient, stored, fallback and lent credentials available",
	denied: "does not spill to a sibling after a hard 403",
	retry: "retries a 401 with a new token from the pinned row only",
	revoked: "fails closed when the pinned grant is revoked during auth recovery",
	quota: "stops on 429 and keeps the affected account blocked across sessions",
};

for (const [scenario, description] of Object.entries(cases)) {
	test(description, async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-account-"));
		try {
			const fixture = path.join(import.meta.dir, "fixtures/launch-account.ts");
			const child = Bun.spawn([process.execPath, "--no-install", fixture, scenario], {
				env: {
					HOME: home,
					TMPDIR: home,
					ANTHROPIC_API_KEY: "ambient-key",
					ANTHROPIC_OAUTH_TOKEN: "ambient-oauth",
				},
				stdout: "ignore",
				stderr: "pipe",
			});
			const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(code, error).toBe(0);
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});
}
