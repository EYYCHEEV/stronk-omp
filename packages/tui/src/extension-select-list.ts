/** Row component compatibility for extensions such as the dollar-skill picker. */
import { decodeKey } from "./driver/input/keys";
import { padTo, truncate, visibleWidth, wrap } from "./text/width";

const keyboard = { kitty: true, backspaceIsCtrl: false };
export function extractPrintableText(raw: string): string | undefined {
	const key = decodeKey(raw, keyboard);
	if (key) return key.kind === "release" ? undefined : key.text;
	return raw && !/[\x00-\x1f\x7f-\x9f]/.test(raw) ? raw : undefined;
}
export function matchesKey(raw: string, chord: string): boolean {
	const key = decodeKey(raw, keyboard);
	return key !== null && key.kind !== "release" && key.id === chord;
}
export interface Component { render(width: number): readonly string[]; handleInput?(raw: string): void; invalidate?(): void }
export interface SelectItem { value: string; label: string; description?: string }
export interface SymbolTheme { cursor: string; [key: string]: unknown }
export interface SelectListTheme {
	selectedPrefix(text: string): string; selectedText(text: string): string; description(text: string): string;
	noMatch(text: string): string; scrollInfo(text: string): string; symbols: SymbolTheme; hovered?(text: string): string;
}
export class SelectList implements Component {
	onSelect?: (item: SelectItem) => void;
	onCancel?: () => void;
	#query = "";
	#index = 0;
	#visible: readonly SelectItem[];
	constructor(private readonly items: readonly SelectItem[], private readonly rows: number,
		private readonly theme: SelectListTheme, private readonly layout?: { minPrimaryColumnWidth?: number; maxPrimaryColumnWidth?: number; wrapDescription?: boolean }) {
		this.#visible = items;
	}
	getSelectedItem(): SelectItem | undefined { return this.#visible[this.#index]; }
	invalidate(): void { /* rows are rendered on demand */ }
	handleInput(raw: string): void {
		const key = decodeKey(raw, keyboard);
		if (key?.kind === "release") return;
		const length = this.#visible.length;
		switch (key?.id) {
			case "escape": case "ctrl+c": this.onCancel?.(); return;
			case "enter": { const item = this.getSelectedItem(); if (item) this.onSelect?.(item); return; }
			case "up": if (length) this.#index = (this.#index + length - 1) % length; return;
			case "down": if (length) this.#index = (this.#index + 1) % length; return;
			case "pageUp": this.#index = Math.max(0, this.#index - this.rows); return;
			case "pageDown": this.#index = Math.max(0, Math.min(length - 1, this.#index + this.rows)); return;
			case "backspace": this.#query = Array.from(this.#query).slice(0, -1).join(""); break;
			default: { const text = extractPrintableText(raw); if (!text) return; this.#query += text.toLowerCase(); }
		}
		this.#visible = this.#query ? this.items.filter(item => `${item.label} ${item.value} ${item.description ?? ""}`.toLowerCase().includes(this.#query)) : this.items;
		this.#index = 0;
	}
	render(width: number): string[] {
		if (!this.#visible.length) return [truncate(this.theme.noMatch("No matches"), width)];
		const start = Math.max(0, this.#index - this.rows + 1);
		const page = this.#visible.slice(start, start + this.rows);
		const labelWidth = Math.max(1, Math.min(width - 2, this.layout?.maxPrimaryColumnWidth ?? width,
			Math.max(this.layout?.minPrimaryColumnWidth ?? 1, ...page.map(item => visibleWidth(item.label)))));
		return page.flatMap((item, offset) => {
			const selected = start + offset === this.#index, label = truncate(item.label, labelWidth);
			const lead = selected ? this.theme.selectedPrefix(this.theme.symbols.cursor) + " " + this.theme.selectedText(label) : "  " + label;
			if (!item.description || width <= labelWidth + 4) return [truncate(lead, width)];
			const column = labelWidth + 4, available = width - column;
			const detail = this.layout?.wrapDescription ? wrap(item.description, available) : [truncate(item.description, available)];
			return detail.map((line, i) => truncate((i === 0 ? padTo(lead, column) : " ".repeat(column)) + this.theme.description(line), width));
		});
	}
}
