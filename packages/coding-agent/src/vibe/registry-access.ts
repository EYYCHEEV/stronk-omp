import type { VibeSessionRegistry } from "./runtime";

export const VIBE_TOOL_NAMES = ["vibe_spawn", "vibe_send", "vibe_wait", "vibe_kill", "vibe_list"] as const;

/** Undefined until the process actually uses Vibe. Idle observers must not create a registry. */
export let currentVibeRegistry: VibeSessionRegistry | undefined;

export function setCurrentVibeRegistry(registry: VibeSessionRegistry | undefined): void {
	currentVibeRegistry = registry;
}

export function vibeRegistry(): VibeSessionRegistry {
	return currentVibeRegistry ?? (require("./runtime") as typeof import("./runtime")).VibeSessionRegistry.global();
}
