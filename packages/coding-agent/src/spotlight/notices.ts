import intentField from "../prompts/spotlight/intent-field.md" with { type: "text" };
import intentGuidance from "../prompts/spotlight/intent-guidance.md" with { type: "text" };

/**
 * Schema description of the tool-call intent field `i` in experiment sessions. Spotlight ranks output against the
 * full intent, while the UI shows its brief label; `PI_INTENT_DESC` still overrides it.
 */
export const SPOTLIGHT_INTENT_DESCRIPTION: string = intentField.trim();

/**
 * System-prompt guidance for `i` in experiment sessions (see {@link SPOTLIGHT_INTENT_DESCRIPTION});
 * `PI_INTENT_PROMPT` still overrides it.
 */
export const SPOTLIGHT_INTENT_GUIDANCE: string = intentGuidance.trim();

/** The `source` of the experiment's session notices. */
export const SPOTLIGHT_NOTICE_SOURCE = "spotlight";

/** The warning a session shows when Spotlight finds no Stencil credential. */
export const NO_CREDENTIAL_NOTICE =
	"No Stencil credential: Spotlight ranking is off, and tool output is cut by the unranked fallback rules. To restore it, run /login and choose Stencil, sign in to Stencil in Tern, or set STENCIL_API_KEY.";

/** The warning a session shows when Stencil Cloud refuses the account Spotlight (403 `waitlisted`/`forbidden`, or a 402). */
export function accessDeniedNotice(reason: string): string {
	return `Spotlight ranking is off: ${reason} Tool output is cut by the unranked fallback rules; Spotlight resumes within a minute of the account getting an active plan, otherwise omp asks again in a few hours, or as soon as you sign in to another Stencil account.`;
}
