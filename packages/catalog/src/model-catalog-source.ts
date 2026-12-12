import type { BundledCatalogSource } from "./model-catalog-frames";
import { getCatalogProvider, openModelCatalog } from "./model-catalog-format";
import data from "./models.json" with { type: "json" };

// Plain-source adapter. The release plugin replaces this module, never arbitrary JSON imports.
const catalog = openModelCatalog(data);
const sizes = new Map(catalog.data.providers.map(([id, , rows]) => [id, rows.length]));
let hash: string | undefined;
export const bundledSource: BundledCatalogSource = {
	providers: [...sizes.keys()],
	catalogHash: () => (hash ??= Bun.hash(JSON.stringify(data)).toString(36)),
	read: provider => getCatalogProvider(catalog, provider),
	hash: provider => {
		const value = catalog.data.providerHashes?.[provider];
		return typeof value === "string" ? value : undefined;
	},
	hasRows: provider => Boolean(sizes.get(provider)),
	hasApi: (provider, admits) =>
		Object.values(getCatalogProvider(catalog, provider) ?? {}).some(row => admits(row.api)),
};
