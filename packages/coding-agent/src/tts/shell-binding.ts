import type { ShellSpeech } from "@oh-my-pi/pi-natives";
import type { ToolSession } from "../tools";

/** Keep one host for all requests and cancellation IDs on a shell binding. */
export function sessionShellSpeech(session: ToolSession): ShellSpeech {
	let speech: ShellSpeech | undefined;
	return {
		handler(error, request) {
			speech ??= (require("./shell-speech") as typeof import("./shell-speech")).createSessionShellSpeech(session);
			return speech.handler(error, request);
		},
	};
}
