import { getCatalogProvider, openModelCatalog, type ModelCatalog } from "./model-catalog-format";
import type { Api, Model } from "./types";

type Data = ModelCatalog["data"];
export type ProviderFrame = [Data["providers"][number], [number, Data["nodes"][number]][]];
export type ProviderInfo = [id: string, count: number, hash: string | null, apis: Api[]];
export interface CatalogManifest extends Pick<Data, "version" | "keys" | "booleanShapes" | "compat"> {
	hash: string;
	roster: ProviderInfo[];
}
export interface BundledCatalogSource {
	providers: string[];
	catalogHash(): string;
	read(provider: string): Record<string, Model<Api>> | undefined;
	hash(provider: string): string | undefined;
	hasRows(provider: string): boolean;
	hasApi(provider: string, admits: (api: Api) => boolean): boolean;
	reference?(key: string): readonly [string, string] | undefined;
}

/** Frame nodes retain canonical IDs so nested objects and compat deltas share identity across providers. */
export function openCatalogFrames(
	manifest: CatalogManifest,
	load: (ordinal: number) => ProviderFrame,
	reference: NonNullable<BundledCatalogSource["reference"]>,
): BundledCatalogSource {
	const catalog = openModelCatalog({ ...manifest, nodes: [], providers: [] });
	const providers = manifest.roster.map(info => info[0]);
	const indices = new Map(providers.map((id, i) => [id, i]));
	const info = (provider: string) => manifest.roster[indices.get(provider) ?? -1];
	return {
		providers,
		reference,
		catalogHash: () => manifest.hash,
		hash: provider => info(provider)?.[2] ?? undefined,
		hasRows: provider => Boolean(info(provider)?.[1]),
		hasApi: (provider, admits) => info(provider)?.[3].some(admits) ?? false,
		read(provider) {
			const cached = catalog.providers.get(provider);
			if (cached) return cached;
			const i = indices.get(provider);
			if (i === undefined) return undefined;
			const [row, pairs] = load(i);
			if (row[0] !== provider || row[2].length !== manifest.roster[i][1]) throw new Error("Invalid provider frame");
			const nodes: Data["nodes"] = [];
			for (const [id, node] of pairs) nodes[id] = node;
			return getCatalogProvider({ ...catalog, data: { ...catalog.data, nodes, providers: [row] } }, provider);
		},
	};
}
