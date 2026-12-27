import { modelMatchesHost } from "@oh-my-pi/pi-catalog/hosts";
import { $env } from "@oh-my-pi/pi-utils";
import type { Model } from "../types";
import { getHeaderCaseInsensitive } from "../utils";

export function mergeHeaders(...headerSources: (Record<string, string> | undefined)[]): Record<string, string> {
	const merged: Record<string, string> = {};
	const keyByLower = new Map<string, string>();
	for (const headers of headerSources) {
		if (!headers) continue;
		for (const [key, value] of Object.entries(headers)) {
			const lower = key.toLowerCase();
			const existing = keyByLower.get(lower);
			if (existing !== undefined && existing !== key) delete merged[existing];
			keyByLower.set(lower, key);
			merged[key] = value;
		}
	}
	return merged;
}

const UMANS_WEBSEARCH_PROVIDER_HEADER = "X-Umans-Websearch-Provider";
const UMANS_WEBSEARCH_TOOL_NAME = "web_search";

export function getUmansWebSearchHeader(
	model: Model<"anthropic-messages">,
	headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!modelMatchesHost(model, "umans")) return undefined;
	const explicit = getHeaderCaseInsensitive(headers, UMANS_WEBSEARCH_PROVIDER_HEADER);
	const provider = (explicit !== undefined ? explicit : $env.UMANS_WEBSEARCH_PROVIDER)?.trim().toLowerCase();
	return provider === "native" || provider === "exa" ? { [UMANS_WEBSEARCH_PROVIDER_HEADER]: provider } : undefined;
}

/**
 * Whether a request to `model` sends the tool `name` for the host to run itself, never dispatching the call to the
 * client: the same decision `encodeAnthropicToolName` makes on the wire.
 */
export function anthropicHostRunsTool(
	model: Model<"anthropic-messages">,
	name: string,
	headers?: Record<string, string>,
): boolean {
	const gatewayWebSearch = getUmansWebSearchHeader(model, mergeHeaders(model.headers, headers)) !== undefined;
	return shouldUseUmansGatewayWebSearch(name, gatewayWebSearch);
}

export function shouldUseUmansGatewayWebSearch(name: string, enabled: boolean): boolean {
	return enabled && name.toLowerCase() === UMANS_WEBSEARCH_TOOL_NAME;
}

