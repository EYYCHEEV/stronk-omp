import * as fs from "node:fs";
import { JournalProjection } from "./session-journal";
import type { FileEntry, SessionEntry } from "./session-entries";
import { parseTitleSlotLine, titleUpdateFromSlot, type SessionTitleUpdate } from "./session-title-slot";

const NEW = '"stronkJournal"',
	BEGIN = '"stronk_begin"',
	TX = '"stronk_tx"';
const BEGIN_PREFIX = '{"type":"stronk_begin"';
/** Before the format tag exists a short write can be indistinguishable from
 * the first bytes of a legacy entry. Do not authorize a writer on that suffix. */
function checkCutoverTail(text: string): void {
	if (!text.length || text.endsWith("\n")) return;
	const tail = text.slice(text.lastIndexOf("\n") + 1);
	if (BEGIN_PREFIX.startsWith(tail)) throw new Error("Torn session journal cutover");
}
// Probe only for a possible journal. False positives must still take the normal legacy parser.
export function maybeJournal(text: string): boolean {
	return text.includes(NEW) || text.includes(BEGIN) || text.includes(TX);
}
function fileMayHaveJournal(file: string): boolean {
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(65536);
		let carry = "";
		for (;;) {
			const n = fs.readSync(fd, chunk);
			if (!n) {
				checkCutoverTail(carry);
				return false;
			}
			const text = carry + chunk.toString("latin1", 0, n);
			if (maybeJournal(text)) return true;
			carry = text.slice(-BEGIN_PREFIX.length - 1);
		}
	} finally {
		fs.closeSync(fd);
	}
}

export interface ProjectedJournal {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	sourceSize: number;
	invalidHeader: false;
	malformedRecords: number;
	journalTorn: boolean;
}
type LogicalVisitor = (entry: FileEntry) => boolean | void;
function lazyEntry(fd: number, offset: number, length: number): () => SessionEntry {
	return () => {
		const bytes = Buffer.allocUnsafe(length);
		let n = 0;
		while (n < length) {
			const got = fs.readSync(fd, bytes, n, length - n, offset + n);
			if (!got) throw new Error("Journal changed during replay");
			n += got;
		}
		return JSON.parse(bytes.toString("utf8"));
	};
}
/** One pinned input snapshot, no control record ever escapes as a session entry. */
export class JournalReader {
	#prefix: FileEntry[] = [];
	#title?: SessionTitleUpdate;
	#projected?: JournalProjection;
	#malformed = 0;
	#offset = 0;
	#torn = false;
	readonly #deferred?: WeakMap<FileEntry, () => SessionEntry>;
	constructor(private readonly fd?: number) {
		if (fd !== undefined) this.#deferred = new WeakMap();
	}
	line(text: string, terminated: boolean): void {
		const offset = this.#offset;
		this.#offset += Buffer.byteLength(text) + (terminated ? 1 : 0);
		if (this.#projected && !terminated) {
			this.#torn = true;
			return;
		}
		if (!text.trim()) return;
		if (offset === 0) {
			const slot = parseTitleSlotLine(text);
			if (slot) {
				this.#title = titleUpdateFromSlot(slot);
				return;
			}
		}
		let row;
		try {
			row = JSON.parse(text);
		} catch (error) {
			if (this.#projected || maybeJournal(text))
				throw new Error("Malformed or torn session journal line", { cause: error });
			this.#malformed++;
			return;
		}
		if (row?.type === "stronk_begin" || (row?.type === "session" && Object.hasOwn(row, "stronkJournal"))) {
			if (!terminated || this.#projected) throw new Error("Invalid session journal boundary");
			if (row.type === "session") {
				if (row.stronkJournal !== 1 || this.#prefix.length || typeof row.id !== "string")
					throw new Error("Invalid session journal header");
				this.#prefix.push(row);
			} else if (row.v !== 1 || this.#prefix[0]?.type !== "session" || row.sid !== this.#prefix[0].id)
				throw new Error("Invalid session journal cutover");
			const header = this.#prefix[0];
			if (header.type !== "session") throw new Error("Missing session header");
			if (this.#title) {
				header.title = this.#title.title;
				header.titleSource = this.#title.source;
			}
			this.#projected = new JournalProjection(this.#prefix, this.#title, row.legacyIds, this.#deferred);
			this.#prefix = [];
			header.stronkJournal = 1;
			return;
		}
		if (
			this.fd !== undefined &&
			this.#deferred &&
			row?.id &&
			row.type !== "session" &&
			(this.#projected || (this.#prefix[0]?.type === "session" && this.#prefix[0].version === 3))
		) {
			const get = lazyEntry(this.fd, offset, this.#offset - offset - (terminated ? 1 : 0));
			if (!this.#projected) row = { type: row.type, id: row.id, parentId: row.parentId, timestamp: row.timestamp };
			this.#deferred.set(row, get);
		}
		if (this.#projected) this.#projected.apply(row, offset);
		else {
			if (row?.type === "stronk_tx") throw new Error("Transaction without journal header");
			this.#prefix.push(row);
		}
	}
	finish(visit?: LogicalVisitor): ProjectedJournal | undefined {
		const p = this.#projected;
		if (!p) return undefined;
		const entries: FileEntry[] = [];
		for (const e of p.entries()) {
			if (visit) {
				if (visit(e) === false) break;
			} else entries.push(e);
		}
		return {
			entries,
			titleSlot: p.title,
			sourceSize: this.#offset,
			invalidHeader: false,
			malformedRecords: this.#malformed,
			journalTorn: this.#torn,
		};
	}
}
export function projectJournalText(text: string) {
	checkCutoverTail(text);
	if (!maybeJournal(text)) return undefined;
	const reader = new JournalReader();
	let from = 0;
	while (from < text.length) {
		const to = text.indexOf("\n", from);
		reader.line(text.slice(from, to < 0 ? text.length : to), to >= 0);
		if (to < 0) break;
		from = to + 1;
	}
	return reader.finish();
}
export async function projectJournalFile(file: string, visit?: LogicalVisitor, shouldContinue?: () => boolean) {
	if (!fileMayHaveJournal(file)) return undefined;
	const handle = await fs.promises.open(file, "r");
	try {
		const { size } = await handle.stat();
		const reader = new JournalReader(visit ? handle.fd : undefined);
		if (!size) return undefined;
		const stream = handle.createReadStream({ start: 0, end: size - 1, autoClose: false, encoding: "utf8" });
		const carry: string[] = [];
		for await (const chunk of stream) {
			if (shouldContinue?.() === false) return undefined;
			const text = String(chunk);
			let from = 0;
			let to: number;
			while ((to = text.indexOf("\n", from)) >= 0) {
				const part = text.slice(from, to);
				if (carry.length) {
					carry.push(part);
					reader.line(carry.join(""), true);
					carry.length = 0;
				} else reader.line(part, true);
				from = to + 1;
			}
			if (from < text.length) carry.push(text.slice(from));
		}
		if (carry.length) reader.line(carry.join(""), false);
		return reader.finish(visit);
	} catch (error) {
		if (error != null && typeof error === "object" && "code" in error) throw error;
		// Roster scanners must not turn an invalid committed frame into an
		// apparently empty agent. Preserve the cause without logging its payload.
		throw Object.assign(new Error("Malformed session journal; logical history unavailable", { cause: error }), {
			code: "ERR_SESSION_JOURNAL",
		});
	} finally {
		await handle.close();
	}
}
