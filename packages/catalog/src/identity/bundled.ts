/**
 * Memoized proxy-reference index over the bundled model catalog.
 *
 * Lazy: walking every bundled model (~12K) triggers thinking enrichment, so the
 * walk is deferred off module load and performed once. Consumers that need
 * non-bundled reference data use the pure builder directly
 * ({@link buildModelReferenceIndex}).
 */
import { isBareIdReferenceProvider } from "../compat/behavior";
import { bundledSource } from "../model-catalog-source";
import { getBundledModel, getBundledModels, getBundledProviders } from "../models";
import type { Api, Model } from "../types";
import {
	buildModelReferenceIndex,
	lookupModelReference,
	resolveModelReference,
	type ModelReferenceIndex,
} from "./reference";

let bundledModels: readonly Model<Api>[] | undefined;

function getBundledModelList(): readonly Model<Api>[] {
	bundledModels ??= getBundledProviders()
		.filter(isBareIdReferenceProvider)
		.flatMap(provider => getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[]);
	return bundledModels;
}

let referenceIndex: ModelReferenceIndex | undefined;

/** Proxy-reference index over the bundled catalog. */
export function getBundledModelReferenceIndex(): ModelReferenceIndex {
	referenceIndex ??= buildModelReferenceIndex(getBundledModelList());
	return referenceIndex;
}

/** Resolve the single winning bundled row without composing a full runtime index in the release. */
export function resolveBundledModelReference(id: string): Model<Api> | undefined {
	const find = bundledSource.reference;
	if (!find) return resolveModelReference(id, getBundledModelReferenceIndex());
	return lookupModelReference(id, key => {
		const target = find(key);
		return target && getBundledModel(target[0], target[1]);
	});
}
