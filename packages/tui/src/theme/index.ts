export * from "./color";
export * from "./contract";
export * from "./keys";
export * from "./loader";
export * from "./plain";
export * from "./runtime";
export * from "./schema";
export * from "./symbols";
export * from "./theme";

import { loadTheme } from "./loader";
import { bold, inverse, strikethrough, underline } from "./theme";

/** Compatibility lookup: an unknown theme is not an error for the caller. */
export function getThemeByName(name: string) {
	return loadTheme(name).then(theme => Object.assign(theme, {
		bold, inverse, strikethrough, underline, italic: (text: string) => theme.style("em", text),
	}), () => undefined);
}
