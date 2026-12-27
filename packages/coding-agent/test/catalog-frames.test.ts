import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { openModelCatalog, getCatalogProvider } from "../../catalog/src/model-catalog-format";
import { openCatalogFrames } from "../../catalog/src/model-catalog-frames";
import catalogData from "../../catalog/src/models.json" with { type: "json" };
import { packCatalog } from "../scripts/catalog-frames-plugin";

test("framed provider reads preserve each canonical row, order, hash and shared nested objects", () => {
	const original = openModelCatalog(catalogData);
	const { manifest, frames } = packCatalog(catalogData);
	const reads: number[] = [];
	const source = openCatalogFrames(
		manifest,
		i => {
			reads.push(i);
			return JSON.parse(Bun.zstdDecompressSync(frames[i]).toString("utf8"));
		},
		() => undefined,
	);
	expect(source.providers).toEqual(original.data.providers.map(row => row[0]));
	expect(source.catalogHash()).toBe(
		Bun.hash(`${original.data.version}:${JSON.stringify(original.data.providerHashes)}`).toString(36),
	);
	expect(source.read("not-a-provider")).toBeUndefined();
	for (const provider of source.providers)
		expect(source.hash(provider)).toBe(original.data.providerHashes?.[provider]);
	expect(reads).toHaveLength(0);
	const interned = new WeakMap<object, object>();
	for (const provider of source.providers.toReversed()) {
		const rows = source.read(provider)!;
		const canonical = getCatalogProvider(original, provider)!;
		expect(isDeepStrictEqual(rows, canonical)).toBe(true);
		expect(JSON.stringify(rows) === JSON.stringify(canonical)).toBe(true);
		expect(Bun.hash(JSON.stringify(Object.values(rows))).toString(36)).toBe(source.hash(provider)!);
		for (const [id, model] of Object.entries(canonical)) {
			const compat = model.compat;
			if (!compat) continue;
			const other = interned.get(compat);
			const framed = rows[id].compat;
			if (!framed) throw new Error(`Missing compatibility fields for ${provider}/${id}`);
			if (other) expect(Object.is(framed, other)).toBe(true);
			else interned.set(compat, framed);
		}
		expect(source.read(provider)).toBe(rows);
	}
	expect(reads).toHaveLength(source.providers.length);
});
