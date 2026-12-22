import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { synthesizeOpenAiSpeech } from "./openai-speech";
import type { SpeechOptions, SpeechRequest, SpeechResult } from "./types";
import { synthesizeXaiSpeech } from "./xai-tts";
import { synthesizeXiaomiSpeech } from "./xiaomi-tts";

export * from "./openai-speech";
export * from "./transport";
export * from "./types";
export * from "./xai-tts";
export * from "./xiaomi-tts";

export * from "./policy";

/**
 * Synthesize speech through the transport selected by the catalog model's `api`.
 * A request without a voice takes the model's configured default (`voice`).
 */
export function synthesizeSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.voice === undefined && model.voice !== undefined) request = { ...request, voice: model.voice };
	switch (model.api) {
		case "xai-tts":
			return synthesizeXaiSpeech(model, request, options);
		case "openai-speech":
			return synthesizeOpenAiSpeech(model, request, options);
		case "xiaomi-tts":
			return synthesizeXiaomiSpeech(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported speech API: ${model.api}`);
	}
}
