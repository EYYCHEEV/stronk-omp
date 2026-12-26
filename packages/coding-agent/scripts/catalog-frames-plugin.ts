import * as path from "node:path";
import type { BunPlugin } from "bun";
import { isBareIdReferenceProvider } from "../../catalog/src/compat/behavior";
import { buildModelReferenceIndex } from "../../catalog/src/identity/reference";
import { catalogContentHash, getCatalogProvider, openModelCatalog } from "../../catalog/src/model-catalog-format";
import type { CatalogManifest, ProviderFrame } from "../../catalog/src/model-catalog-frames";
import type { Api, Model } from "../../catalog/src/types";

const catalogDir = path.resolve(import.meta.dir, "../../catalog/src");

/** Split the canonical encoded graph, retaining node IDs shared by models in different frames. */
export function packCatalog(data: unknown) {
	const catalog = openModelCatalog(data);
	const { version, keys, booleanShapes, compat } = catalog.data;
	const manifest: CatalogManifest = {
		version,
		keys,
		booleanShapes,
		compat,
		hash: catalogContentHash(catalog.data),
		roster: [],
	};
	const frames: Uint8Array[] = [];
	const referenceRows: Model<Api>[] = [];
	const targets = new Map<Model<Api>, [number, string]>();
	for (const entry of catalog.data.providers) {
		const [provider, constants, rows] = entry;
		const models = getCatalogProvider(catalog, provider)!;
		const ordinal = frames.length;
		const seen = new Set<number>();
		const visit = (value: unknown): void => {
			if (!Array.isArray(value) || value[0] === -1 || seen.has(value[0])) return;
			const id: number = value[0];
			seen.add(id);
			const node = catalog.data.nodes[id];
			if (node[0] === 1) node[1].forEach(visit);
			else for (let i = 1; i < node[1].length; i += 2) visit(node[1][i]);
		};
		visit(constants);
		for (const [id, encoded, delta] of rows) {
			visit(encoded);
			if (delta) {
				visit(delta[1]);
				visit(catalog.compatBases.get(models[id].api));
			}
		}
		const all = Object.values(models);
		if (isBareIdReferenceProvider(provider)) {
			for (const [id, model] of Object.entries(models)) targets.set(model, [ordinal, id]);
			referenceRows.push(...all);
		}
		manifest.roster.push([
			provider,
			rows.length,
			catalog.data.providerHashes?.[provider] ?? null,
			[...new Set(all.map(m => m.api))],
		]);
		const frame: ProviderFrame = [entry, [...seen].sort((a, b) => a - b).map(i => [i, catalog.data.nodes[i]])];
		frames.push(Bun.zstdCompressSync(JSON.stringify(frame)));
	}
	const { exact, suffixAlias } = buildModelReferenceIndex(referenceRows);
	const winners = new Map([...suffixAlias, ...exact]);
	const references = [...winners].map(([key, model]) => [key, targets.get(model)!]);
	return { manifest, frames, references: Bun.zstdCompressSync(JSON.stringify(references)) };
}

export function registerCatalogFrames(build: Parameters<BunPlugin["setup"]>[0]): void {
	let packed: ReturnType<typeof packCatalog>;
	build.onLoad({ filter: /model-catalog-source\.ts$/ }, async args => {
		if (args.path !== path.join(catalogDir, "model-catalog-source.ts")) return;
		packed = packCatalog(await Bun.file(path.join(catalogDir, "models.json")).json());
		const imports = packed.frames.map((_, i) => `import f${i} from "omp-catalog:${i}.json.zst";`);
		return {
			loader: "js",
			contents: `
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openCatalogFrames } from "./model-catalog-frames";
import refFile from "omp-catalog:references.json.zst";
${imports.join("\n")}
const paths = [${packed.frames.map((_, i) => `f${i}`).join(",")}];
const manifest = ${JSON.stringify(packed.manifest)};
const unpack = file => JSON.parse(Bun.zstdDecompressSync(readFileSync(resolve(import.meta.dir,file))).toString("utf8"));
let references;
export const bundledSource = openCatalogFrames(manifest, i => unpack(paths[i]), key => {
 const target = (references ??= new Map(unpack(refFile))).get(key);
 return target && [manifest.roster[target[0]][0],target[1]];
});`,
		};
	});
	build.onResolve({ filter: /^omp-catalog:/ }, ({ path }) => ({
		namespace: "omp-catalog",
		path: path.slice("omp-catalog:".length),
	}));
	build.onLoad({ filter: /.*/, namespace: "omp-catalog" }, ({ path }) => ({
		loader: "file",
		contents: path === "references.json.zst" ? packed.references : packed.frames[parseInt(path, 10)],
	}));
}
