import { readTranscript } from "@oh-my-pi/pi-coding-agent/archive/activity";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { pruneSupersededToolResults, USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("fifty turns, a prune, a rename and a compaction preserve the physical prefix and replay the logical history", async () => {
	const tmp = TempDir.createSync("@omp-append-only-");
	try {
		const storage = new FileSessionStorage();
		const appends = spyOn(storage, "appendJournal");
		const rename = spyOn(storage, "renameSync");
		const titleSlot = spyOn(storage, "updateSessionTitle");
		const manager = SessionManager.create(tmp.path(), tmp.path(), storage);
		const file = manager.getSessionFile()!;
		let keep = "";
		let prunedEntry = "";
		for (let turn = 0; turn < 50; turn++) {
			keep = manager.appendMessage({ role: "user", timestamp: turn, content: `turn ${turn}` });
			manager.appendMessage({
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "fixture",
				timestamp: turn,
				stopReason: "toolUse",
				usage,
				content: [{ type: "toolCall", id: `call${turn}`, name: "grep", arguments: { pattern: "fixture" } }],
			});
			const resultId = manager.appendMessage({
				role: "toolResult",
				toolName: "grep",
				toolCallId: `call${turn}`,
				timestamp: turn,
				isError: false,
				useless: turn === 48,
				content: [{ type: "text", text: `unique${turn}:` + "sample ".repeat(600) }],
			});
			if (turn === 48) prunedEntry = resultId;
		}
		const prefix = fs.readFileSync(file);
		const ino = fs.statSync(file).ino;
		const prune = pruneSupersededToolResults(manager.getBranchView(), new Tokenizer(), {
			protectedTools: [],
			pruneUseless: true,
		});
		expect(prune.prunedCount).toBe(1);
		await manager.rewriteEntries([
			{ id: prunedEntry, field: "message.content" },
			{ id: prunedEntry, field: "message.prunedAt" },
		]);
		const size = fs.statSync(file).size;
		const noop = pruneSupersededToolResults(manager.getBranchView(), new Tokenizer(), {
			protectedTools: [],
			pruneUseless: true,
		});
		expect(noop.prunedCount).toBe(0);
		await manager.rewriteEntries([]);
		expect(fs.statSync(file).size).toBe(size);
		await manager.setSessionName("Append only", "user");
		const compact = manager.appendCompaction("Summary", undefined, keep, 10000, { tokensAfter: 500 });
		await manager.close();
		const actual = fs.readFileSync(file);
		expect(rename).not.toHaveBeenCalled();
		expect(titleSlot).not.toHaveBeenCalled();
		const written = appends.mock.calls.reduce((sum, args) => sum + Buffer.byteLength(args[4]), 0);
		expect(written).toBe(actual.length);
		expect(written / actual.length).toBeLessThanOrEqual(1.05);
		expect(fs.statSync(file).ino).toBe(ino);
		expect(actual.subarray(0, prefix.length).equals(prefix)).toBe(true);
		expect(actual.length - prefix.length).toBeLessThan(4096);
		const reopened = await SessionManager.open(file, tmp.path());
		expect(reopened.getSessionName()).toBe("Append only");
		expect(reopened.getEntry(compact)?.type).toBe("compaction");
		const messages = reopened.getEntries().flatMap(e => (e.type === "message" ? [e.message] : []));
		expect(messages.filter(m => m.role === "user")).toHaveLength(50);
		expect(
			messages.filter(
				m => m.role === "toolResult" && m.content[0]?.type === "text" && m.content[0].text === USELESS_NOTICE,
			),
		).toHaveLength(1);
		const archived = await readTranscript(file, { limit: 1000, kinds: ["result"] });
		expect(archived.records.some(r => r.text?.includes("unique48:"))).toBe(false);
		expect(archived.records.some(r => r.text === USELESS_NOTICE)).toBe(true);
		expect((await readSessionInfo(file))?.title).toBe("Append only");
		const fork = await SessionManager.forkFrom(file, tmp.path(), tmp.path());
		expect(fork.getEntry(compact)).toEqual(reopened.getEntry(compact));
		await fork.close();
		await reopened.close();
	} finally {
		await tmp.remove();
	}
});

test.each([false, true])(
	"legacy cutover (slot=%s) preserves old bytes, latest title, metadata and lane on fork",
	async slot => {
		using tmp = TempDir.createSync("@omp-journal-cutover-");
		const file = join(tmp.path(), "legacy.jsonl"),
			id = crypto.randomUUID(),
			stamp = new Date().toISOString();
		const header = { type: "session", version: 3, id, timestamp: stamp, cwd: tmp.path(), title: "Old" };
		const legacy =
			(slot ? serializeTitleSlot({ updatedAt: stamp, title: "Old", source: "auto" }) : "") +
			JSON.stringify(header) +
			"\n";
		fs.writeFileSync(file, legacy);
		const m = await SessionManager.open(file, tmp.path());
		expect(m.getSessionName()).toBe("Old");
		const last = m.appendMessage({ role: "user", timestamp: 1, content: "kept" });
		await m.setSessionName("New", "user");
		await m.setTaskPromptCacheKey("fixture-route");
		await m.setAdditionalDirectories([join(tmp.path(), "second")]);
		const requirement = {
			schemaVersion: 1 as const,
			path: join(tmp.path(), "extension.ts"),
			id: "fixture",
			version: 1,
			sha256: "0".repeat(64),
		};
		const receipt = await m.requireRuntime(requirement, id);
		expect(receipt.persistence).toBe("flushed");
		expect(receipt.throughEntryId).toBe(m.getEntries().at(-1)?.id ?? null);
		await m.close();
		const bytes = fs.readFileSync(file, "utf8");
		expect(bytes.startsWith(legacy)).toBe(true);
		expect(bytes.split("\n").filter(l => l.startsWith('{"type":"stronk_begin"'))).toHaveLength(1);
		const restored = await SessionManager.open(file, tmp.path());
		expect(restored.getEntry(last)?.type).toBe("message");
		expect(restored.getSessionName()).toBe("New");
		expect(restored.getHeader()?.runtimeRequirements).toEqual([requirement]);
		expect(restored.getHeader()?.taskPromptCacheKey).toBe("fixture-route");
		expect(restored.getAdditionalDirectories()).toEqual([join(tmp.path(), "second")]);
		await restored.close();
		const fork = await SessionManager.forkFrom(file, tmp.path(), tmp.path());
		expect(fork.getHeader()?.runtimeRequirements).toEqual([requirement]);
		await fork.close();
	},
);

test("large streamed session folds a discard before presenting earlier records", async () => {
	using tmp = TempDir.createSync("@omp-journal-stream-");
	const m = SessionManager.create(tmp.path(), tmp.path());
	await m.ensureOnDisk();
	const original = m.appendMessage({ role: "user", content: "remove this", timestamp: 1 });
	await m.discardEntryDurably(original);
	// An actual >8 MiB historical file, with ordinary rows before and after the transaction.
	for (let i = 0; i < 144; i++) m.appendCustomEntry("fixture", { i, data: "x".repeat(65536) });
	const file = m.getSessionFile()!;
	await m.close();
	expect(fs.statSync(file).size).toBeGreaterThan(8 * 1024 * 1024);
	const loaded = await loadSessionFile(file);
	expect(loaded.entries.some(e => e.id === original)).toBe(false);
	expect(loaded.entries.filter(e => e.type === "custom")).toHaveLength(144);
});

test("short writes complete on the same inode; an unprovable torn transaction never grants admission", async () => {
	using tmp = TempDir.createSync("@omp-journal-short-");
	const m = SessionManager.create(tmp.path(), tmp.path());
	await m.ensureOnDisk();
	const file = m.getSessionFile()!;
	const prefix = fs.readFileSync(file);
	const ino = fs.statSync(file).ino;
	const write = fs.writeSync;
	let cut = false;
	const short = spyOn(fs, "writeSync").mockImplementation(((fd: number, buf: Buffer, off: number, len: number) => {
		if (!cut && Buffer.isBuffer(buf) && buf.toString("utf8", 0, 80).includes("message")) {
			cut = true;
			return write(fd, buf, off, 7);
		}
		return write(fd, buf, off, len);
	}) as typeof fs.writeSync);
	try {
		m.appendMessage({ role: "user", timestamp: 1, content: "complete" });
		await m.flush();
	} finally {
		short.mockRestore();
	}
	expect(cut).toBe(true);
	await m.close();
	expect(fs.statSync(file).ino).toBe(ino);
	expect(fs.readFileSync(file).subarray(0, prefix.length)).toEqual(prefix);
	fs.appendFileSync(file, '{"type":"stronk_tx","ops":[["require",');
	const torn = fs.readFileSync(file);
	await expect(SessionManager.open(file, tmp.path())).rejects.toThrow(/torn|uncommitted/i);
	expect(fs.readFileSync(file)).toEqual(torn);
});

test("an interrupted first cutover marker cannot reopen the legacy session for writing", async () => {
	using tmp = TempDir.createSync("@omp-journal-begin-");
	const file = join(tmp.path(), "legacy.jsonl");
	const header = {
		type: "session",
		version: 3,
		id: crypto.randomUUID(),
		cwd: tmp.path(),
		timestamp: new Date().toISOString(),
	};
	for (const tail of ["{", '{"type":"stronk_beg']) {
		const original = `${JSON.stringify(header)}\n${tail}`;
		fs.writeFileSync(file, original);
		await expect(SessionManager.open(file, tmp.path())).rejects.toThrow(/torn/i);
		expect(fs.readFileSync(file, "utf8")).toBe(original);
	}
});

test("model_preset entries append to a stronk journal and replay on reopen", async () => {
	using tmp = TempDir.createSync("@omp-journal-preset-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(tmp.path(), tmp.path(), storage);
	const file = manager.getSessionFile()!;
	manager.appendMessage({ role: "user", timestamp: 1, content: "hi" });
	manager.appendMessage({
		role: "assistant",
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		timestamp: 2,
		stopReason: "stop",
		usage,
		content: [{ type: "text", text: "ok" }],
	});
	manager.appendModelPreset({ preset: "fast" });
	await manager.flush();
	await manager.close();
	const reopened = await SessionManager.open(file, tmp.path(), storage);
	expect(reopened.getModelPreset()).toEqual({ preset: "fast" });
	await reopened.close();
});

test("dropProviderPromptCacheKey appends to the journal and keeps later appends writable", async () => {
	using tmp = TempDir.createSync("@omp-journal-drop-cache-");
	const storage = new FileSessionStorage();
	const parent = SessionManager.create(tmp.path(), tmp.path(), storage);
	parent.appendMessage({ role: "user", timestamp: 1, content: "parent turn" });
	parent.appendMessage({
		role: "assistant",
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		timestamp: 2,
		stopReason: "stop",
		usage,
		content: [{ type: "text", text: "ok" }],
	});
	await parent.flush();
	const parentFile = parent.getSessionFile()!;
	const parentId = parent.getSessionId();
	await parent.close();

	const forked = await SessionManager.forkFrom(parentFile, tmp.path(), tmp.path(), storage);
	const forkedFile = forked.getSessionFile()!;
	expect(forked.getHeader()?.providerPromptCacheKey).toBe(parentId);
	await forked.dropProviderPromptCacheKey(parentId);
	expect(forked.getHeader()?.providerPromptCacheKey).toBeUndefined();
	forked.appendMessage({ role: "user", timestamp: 3, content: "post-switch turn" });
	await forked.flush();
	await forked.close();

	const reopened = await SessionManager.open(forkedFile, tmp.path(), storage);
	expect(reopened.getHeader()?.providerPromptCacheKey).toBeUndefined();
	expect(reopened.getEntries().filter(e => e.type === "message")).toHaveLength(3);
	await reopened.close();
});
