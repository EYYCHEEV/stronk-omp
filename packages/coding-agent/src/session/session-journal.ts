import { isDeepStrictEqual } from "node:util";
import { PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import { readRuntimeRequirements, sameRuntimeRequirement, type RuntimeRequirement } from "./runtime-requirements";
import type { FileEntry, SessionEntry, SessionHeader } from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import type { SessionTitleUpdate } from "./session-title-slot";

export type JournalField =
	| "message.content"
	| "message.prunedAt"
	| "message.retryRecovery"
	| "message.contextSnapshot"
	| "message.excludeFromContext"
	| "content"
	| "excludeFromContext"
	| "parentId"
	| "activeLeafId"
	| "tokensAfter"
	| "warning"
	| "withoutThinking";
export type JournalOp =
	| ["add", SessionEntry]
	| ["replace", string, SessionEntry]
	| ["edit", string, JournalField, unknown]
	| ["drop", string]
	| ["roots", string[]]
	| ["cache", string | null]
	| ["require", RuntimeRequirement];
export type JournalChange = { id: string; field?: JournalField };
const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
function need(ok: unknown): asserts ok {
	if (!ok) throw new Error("Invalid or unsupported session journal; refusing replay");
}
const entryTypes: Record<SessionEntry["type"], true> = {
	message: true,
	model_usage: true,
	thinking_level_change: true,
	model_change: true,
	service_tier_change: true,
	model_preset: true,
	sampling_change: true,
	compaction: true,
	branch_summary: true,
	custom: true,
	custom_message: true,
	label: true,
	title_change: true,
	ttsr_injection: true,
	session_init: true,
	mode_change: true,
	credential_pin: true,
	reset_boundary: true,
};
function entry(value: unknown): asserts value is SessionEntry {
	need(
		object(value) &&
			typeof value.type === "string" &&
			Object.hasOwn(entryTypes, value.type) &&
			typeof value.id === "string" &&
			value.id.length &&
			(value.parentId === null || typeof value.parentId === "string"),
	);
}

// Never resolve an untrusted property path. The same closed field table serves the encoder and replay.
function fieldSite(e: SessionEntry, field: JournalField): [Record<string, unknown>, string] {
	const row = e as unknown as Record<string, unknown>;
	switch (field) {
		case "message.content":
		case "message.prunedAt":
		case "message.retryRecovery":
		case "message.contextSnapshot":
		case "message.excludeFromContext":
			need(e.type === "message" && object(row.message));
			return [row.message, field.slice(8)];
		case "content":
		case "excludeFromContext":
			need(e.type === "custom_message");
			return [row, field];
		case "parentId":
		case "activeLeafId":
			return [row, field];
		case "tokensAfter":
		case "warning":
			need(e.type === "compaction");
			return [row, field];
		case "withoutThinking":
			need(e.type === "compaction" && object(row.preserveData));
			{
				const slot = row.preserveData[PRESERVE_KEY];
				need(object(slot));
				return [slot, field];
			}
		default:
			throw new Error("Unsupported session journal edit field");
	}
}
export function journalEdit(e: SessionEntry, field?: JournalField): JournalOp {
	if (!field) return ["replace", e.id, e];
	const [obj, key] = fieldSite(e, field);
	need(obj[key] !== undefined);
	return ["edit", e.id, field, obj[key]];
}

/** Reconcile an exceptional external rewrite request. The usual prune/title/turn path never diffs history. */
export function diffJournal(
	disk: readonly FileEntry[],
	header: SessionHeader,
	entries: readonly SessionEntry[],
): JournalOp[] {
	const old = disk[0];
	need(old?.type === "session" && old.id === header.id);
	const ops: JournalOp[] = [];
	if (!isDeepStrictEqual(old.additionalDirectories, header.additionalDirectories))
		ops.push(["roots", header.additionalDirectories ?? []]);
	if (
		old.taskPromptCacheKey !== header.taskPromptCacheKey ||
		old.providerPromptCacheKey !== header.providerPromptCacheKey
	) {
		need(
			!header.providerPromptCacheKey &&
				(header.taskPromptCacheKey === undefined || typeof header.taskPromptCacheKey === "string"),
		);
		ops.push(["cache", header.taskPromptCacheKey ?? null]);
	}
	const before = readRuntimeRequirements(old.runtimeRequirements, header.id),
		after = readRuntimeRequirements(header.runtimeRequirements, header.id);
	need(before.every(a => after.some(b => sameRuntimeRequirement(a, b))));
	for (const r of after) if (!before.some(b => sameRuntimeRequirement(b, r))) ops.push(["require", r]);
	const wanted = new Set(entries.map(e => e.id));
	const byId = new Map<string, SessionEntry>();
	for (const e of disk) {
		if (e.type === "session") continue;
		byId.set(e.id, e);
		if (!wanted.has(e.id)) ops.push(["drop", e.id]);
	}
	for (const e of entries) {
		const prior = byId.get(e.id);
		if (!prior) ops.push(["add", e]);
		else if (!isDeepStrictEqual(prior, e)) ops.push(["replace", e.id, e]);
	}
	return ops;
}

/** Physical records never enter the logical session tree. A failed projection is discarded by its caller. */
export class JournalProjection {
	readonly #rows = new Map<string, SessionEntry | (() => SessionEntry)>();
	readonly #parents = new Map<string, string | null>();
	#get(id: string) {
		const e = this.#rows.get(id);
		return typeof e === "function" ? e() : e;
	}
	*entries() {
		yield this.header;
		for (const e of this.#rows.values()) yield typeof e === "function" ? e() : e;
	}
	readonly header: SessionHeader;
	title: SessionTitleUpdate | undefined;
	constructor(
		prefix: FileEntry[],
		title: SessionTitleUpdate | undefined,
		legacyIds?: unknown,
		private readonly deferred?: WeakMap<FileEntry, () => SessionEntry>,
	) {
		need(prefix[0]?.type === "session");
		this.header = prefix[0];
		this.title = title;
		if (legacyIds !== undefined) {
			need(
				Array.isArray(legacyIds) &&
					legacyIds.length === prefix.length - 1 &&
					legacyIds.every(id => typeof id === "string" && id.length),
			);
		}
		migrateToCurrentVersion(prefix, legacyIds as string[] | undefined);
		for (let i = 1; i < prefix.length; i++) {
			const e = prefix[i];
			need(e.type !== "session" && !this.#rows.has(e.id));
			this.#rows.set(e.id, this.deferred?.get(e) ?? e);
			this.#parents.set(e.id, e.parentId);
		}
	}
	apply(record: unknown, offset: number) {
		need(object(record));
		if (record.type !== "stronk_tx") {
			entry(record);
			this.#add(record);
			return;
		}
		need(
			record.v === 1 &&
				record.sid === this.header.id &&
				record.at === offset &&
				typeof record.tx === "string" &&
				record.tx.length > 0 &&
				Array.isArray(record.ops) &&
				record.ops.length > 0,
		);
		const touched = new Set<string>();
		const dropped = new Set<string>();
		const reparented = new Set<string>();
		for (const op of record.ops) {
			need(Array.isArray(op));
			const [kind, a, b, c] = op;
			switch (kind) {
				case "add":
					need(op.length === 2);
					entry(a);
					this.#add(a);
					touched.add(a.id);
					break;
				case "replace": {
					entry(b);
					const prev = this.#get(a);
					need(op.length === 3 && a === b.id && prev?.type === b.type);
					if (prev.parentId !== b.parentId) reparented.add(a);
					this.#parents.set(a, b.parentId);
					this.#rows.set(a, b);
					touched.add(a);
					break;
				}
				case "drop":
					need(op.length === 2 && this.#rows.delete(a));
					this.#parents.delete(a);
					dropped.add(a);
					break;
				case "edit": {
					const e = this.#get(a);
					need(op.length === 4 && e);
					const [obj, key] = fieldSite(e, b);
					switch (b) {
						case "content":
						case "message.content":
							need(typeof c === "string" || Array.isArray(c));
							break;
						case "warning":
							need(typeof c === "string");
							break;
						case "parentId":
						case "activeLeafId":
							need(c === null || typeof c === "string");
							break;
						case "tokensAfter":
						case "message.prunedAt":
							need(Number.isFinite(c));
							break;
						case "excludeFromContext":
						case "message.excludeFromContext":
							need(typeof c === "boolean");
							break;
						default:
							need(object(c));
					}
					obj[key] = c;
					if (b === "parentId") {
						reparented.add(a);
						this.#parents.set(a, e.parentId);
					}
					this.#rows.set(a, e);
					touched.add(a);
					break;
				}
				case "roots":
					need(op.length === 2 && Array.isArray(a) && a.every(p => typeof p === "string"));
					if (a.length) this.header.additionalDirectories = a;
					else delete this.header.additionalDirectories;
					break;
				case "cache":
					need(op.length === 2 && (a === null || typeof a === "string"));
					if (a === null) delete this.header.taskPromptCacheKey;
					else this.header.taskPromptCacheKey = a;
					delete this.header.providerPromptCacheKey;
					break;
				case "require": {
					need(op.length === 2);
					const [r] = readRuntimeRequirements([a], this.header.id);
					const current = readRuntimeRequirements(this.header.runtimeRequirements, this.header.id);
					if (!current.some(p => sameRuntimeRequirement(p, r))) this.header.runtimeRequirements = [...current, r];
					break;
				}
				default:
					throw new Error("Unsupported session journal operation");
			}
		}
		if (dropped.size) {
			for (const parent of this.#parents.values()) need(parent === null || !dropped.has(parent));
		}
		for (const id of reparented) {
			const seen = new Set<string>([id]);
			let parent = this.#parents.get(id);
			while (parent != null) {
				need(this.#parents.has(parent) && !seen.has(parent));
				seen.add(parent);
				parent = this.#parents.get(parent);
			}
		}
		for (const id of touched) {
			const row = this.#get(id);
			if (row)
				need(
					(row.parentId === null || this.#rows.has(row.parentId)) &&
						(row.activeLeafId == null || this.#rows.has(row.activeLeafId)),
				);
		}
	}
	#add(e: SessionEntry) {
		need(!this.#rows.has(e.id));
		need(e.parentId === null || this.#rows.has(e.parentId));
		this.#parents.set(e.id, e.parentId);
		this.#rows.set(e.id, this.deferred?.get(e) ?? e);
		if (e.type === "title_change") {
			need(typeof e.title === "string" && (e.source === "auto" || e.source === "user"));
			this.header.title = e.title;
			this.header.titleSource = e.source;
			this.title = { title: e.title, source: e.source, updatedAt: e.timestamp };
		}
	}
}
