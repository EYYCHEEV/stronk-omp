import { ghidraInstallStatus } from "../ghidra/install-status";
import type { ToolSession } from "../tools";
import type { DisasmBackendId, WorkerRuntime } from "./backend";

/** Resolve a backend's worker interpreter and environment, provisioning Ghidra on first use. */
export async function resolveWorkerRuntime(session: ToolSession, backend: DisasmBackendId): Promise<WorkerRuntime> {
	switch (backend) {
		case "ida":
			return (await import("../ida/runtime")).resolveIdaRuntime(session);
		case "ghidra":
			return (await import("../ghidra/runtime")).resolveGhidraRuntime(session);
		case "binja":
			return (await import("../binja/runtime")).resolveBinjaRuntime(session);
	}
}

/** Human-readable progress while this process is installing the selected backend. */
export function installStatus(backend: DisasmBackendId): string | undefined {
	switch (backend) {
		case "ghidra":
			return ghidraInstallStatus();
		case "ida":
		case "binja":
			// Discovered only; nothing is installed on demand.
			return undefined;
	}
}
