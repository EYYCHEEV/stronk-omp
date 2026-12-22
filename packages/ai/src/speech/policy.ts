import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import type { SpeechFormat } from "./types";

/** Catalog APIs {@link synthesizeSpeech} serves; the `tts` tool and the gateway gate on these. */
export const SPEECH_APIS = ["xai-tts", "openai-speech", "xiaomi-tts"] as const;
export type SpeechApi = (typeof SPEECH_APIS)[number];

/** Whether a catalog API synthesizes speech through a cloud transport (local inference is tool-only). */
export function isSpeechApi(api: Api): api is SpeechApi {
	return api === "xai-tts" || api === "openai-speech" || api === "xiaomi-tts";
}

/** Whether a speech model returns `format`; a model without `speechFormats` accepts every format. */
export function speechModelSupportsFormat(model: Model<Api>, format: SpeechFormat): boolean {
	return model.speechFormats?.includes(format) ?? true;
}
