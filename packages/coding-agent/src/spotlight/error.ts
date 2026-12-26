export class SpotlightError extends Error {
	constructor(
		message: string,
		/** HTTP status, or 0 when the request never got an answer. */
		readonly status: number,
		/** The error code the service sent, if any. */
		readonly code: string | null,
	) {
		super(message);
		this.name = "SpotlightError";
	}
}
