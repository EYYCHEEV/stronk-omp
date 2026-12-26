import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings as EffectiveSettings } from "../../src/config/settings";
import { home, installPartTwo, offline, put, work } from "./harness";

// Independent expectations from the inventory; these are workstation profiles, not all Neil profiles.
const profiles = {
	"sp-osxhi": ["openai-codex", "gpt-6.2-sol", "xhigh", "gpt-6-luna"],
	"sp-coxhi": ["anthropic", "claude-opus-5-5", "xhigh", "claude-sonnet-5-5", "claude-haiku-4-5"],
	"sp-sdsf": ["stronk-ai", "deepseek-flash-v4.1-1017", "max"],
	"sp-csxhi": ["anthropic", "claude-sonnet-5-5", "xhigh", "claude-opus-5-5", "claude-haiku-4-5"],
	"sp-xgxhi": ["xai-oauth", "grok-4.7", "xhigh"],
	"sp-oaxhi": ["openai-codex", "gpt-6.2-astra", "xhigh", "gpt-6-luna"],
	"sp-cohi": ["anthropic", "claude-opus-5-5", "high", "claude-sonnet-5-5", "claude-haiku-4-5"],
	"sp-dbb": ["openai-codex", "gpt-6-sol", "xhigh"],
} as const;

offline(import.meta.path, "eight workstation profiles resolve; Neil routing rejects forbidden effective paths without inference", async () => {
	const root = installPartTwo(), agentDir = `${home}/.omp/agent`;
	const { Settings } = await import("../../src/config/settings");
	const { resolveCliModel, resolveConfiguredModelPatterns, resolveSessionModelSelector } = await import("../../src/config/model-resolver");
	const { ModelRegistry } = await import("../../src/config/model-registry");
	const { AuthStorage } = await import("../../src/session/auth-storage");
	const { cfgEnabledModels } = await import("../../src/config/model-settings");
	const { cfgRetryFallbackChains } = await import("../../src/session/settings");
	const { cfgTaskAgentModelOverrides } = await import("../../src/task/settings");
	const { getBundledModel } = await import("@oh-my-pi/pi-catalog/models");
	// An offline catalog is a boundary input: a typo in a profile must NOT create a new model.
	const template = getBundledModel("openai", "gpt-4o-mini")!;
	const catalog = new Map<string, typeof template>();
	for (const [provider,id,,...also] of Object.values(profiles)) {
		for (const name of [id,...also]) catalog.set(`${provider}/${name}`, { ...template, provider, id: name, name });
	}
	for (const key of ["openrouter/anthropic/claude-haiku-4-5", "openai-codex/gpt-6-astra", "openai-codex/gpt-5.6-sol", "openai-codex/gpt-5.6-luna"]) {
		const [provider,...parts] = key.split("/"), id = parts.join("/"); catalog.set(key, { ...template, provider, id, name: id });
	}
	// Use real bundled entries for older shared-layer routes when present; never invent an unknown selector.
	const shared = Bun.YAML.parse(readFileSync(join(root,"neil/global.yml"),"utf8")) as {enabledModels: string[]; retry: {fallbackChains: Record<string,string[]>}};
	for (const key of [...shared.enabledModels,...Object.values(shared.retry.fallbackChains).flat()]) {
		if (catalog.has(key) || key.startsWith("web/")) continue;
		const [provider,...parts] = key.split("/"); const model = getBundledModel(provider, parts.join("/")); if (model) catalog.set(key,model);
	}
	const models = [...catalog.values()], registry = { getAll: () => models, getAvailable: () => models };
	// Only the catalog and account availability are fixtures; resume uses the SDK's saved-selector lookup.
	class LocalRestoreRegistry extends ModelRegistry {
		override find(provider: string, id: string) { return catalog.get(`${provider}/${id}`); }
		override hasConfiguredAuth() { return true; }
	}
	const auth = await AuthStorage.create(`${home}/restore.db`);
	using resources = new DisposableStack();
	resources.defer(() => auth.close());
	const restore = new LocalRestoreRegistry(auth);
	const profile = (n: string) => join(root, "profiles", `${n}.yml`);
	const layer = (n: string) => readFileSync(join(root,"neil",n+".yml"),"utf8");
	const global = (name: string) => put(`${agentDir}/config.yml`, layer(name));
	const project = (contents: string) => put(`${work}/.omp/config.yml`,contents);
	const load = (...overlays: string[]) => Settings.loadReadOnly({ cwd: work, agentDir, configFiles: overlays });
	const resolve = (settings: EffectiveSettings, selector: string) => resolveCliModel({ settings, cliModel: selector, modelRegistry: registry });
	project(layer("project")); put(`${agentDir}/config.yml`, "{}\n");
	for (const [name,[provider,id,effort,...also]] of Object.entries(profiles)) {
		const settings = await load(profile(name)); const resolved = resolve(settings,"@default");
		expect(resolved.error,name).toBeUndefined(); expect([resolved.model?.provider,resolved.model?.id,resolved.thinkingLevel],name).toEqual([provider,id,effort]);
		expect([...cfgEnabledModels.get(settings)].sort(),name).toEqual([id,...also].map(m=>`${provider}/${m}`).sort());
	}

	// This is a test-side Neil policy verdict, NOT a claim that OMP enforces it globally.
	const webServices = new Set("kimi exa tavily brave parallel perplexity zai tinyfish jina kagi firecrawl synthetic ollama searxng startpage duckduckgo ecosia google mojeek public".split(" ").map(x=>`web/${x}`));
	const forbidden = (s: string) => /(?:^|[/:._-])(?:anthropic|claude)(?:$|[/:._-])/i.test(s);
	function issues(settings: EffectiveSettings, launch?: string, resume?: string) {
		const out: string[] = [];
		function inspect(source: string, value: string) {
			const patterns = resolveConfiguredModelPatterns(value, settings);
			if (!patterns.length) { out.push(`${source}: unresolved ${value}`); return; }
			for (const p of patterns) {
				if (forbidden(p)) { out.push(`${source}: forbidden ${p}`); continue; }
				if (webServices.has(p) && source.startsWith("retry.")) continue;
				const r = resolve(settings,p);
				if (!r.model || r.error || r.warning) { out.push(`${source}: unresolved ${p}`); continue; }
				const canonical = `${r.model.provider}/${r.model.id}`;
				if (forbidden(canonical)) out.push(`${source}: forbidden ${canonical}`);
			}
		}
		const roles = settings.getModelRoles();
		for (const v of cfgEnabledModels.get(settings)) inspect("enabledModels",v);
		for (const [k,v] of Object.entries(roles)) {
			if (v === undefined) out.push(`role.${k}: missing selector`);
			else inspect(`role.${k}`,v);
		}
		for (const [k,v] of Object.entries(cfgTaskAgentModelOverrides.get(settings))) for (const s of (Array.isArray(v) ? v : [v])) inspect(`task.${k}`,s);
		for (const [k,list] of Object.entries(cfgRetryFallbackChains.get(settings))) {
			if (k !== "default" && k !== "web" && !Object.hasOwn(roles,k)) inspect("retry.key", k);
			for (const v of list) inspect(`retry.${k}`,v);
		}
		if (launch !== undefined) inspect("cli", launch);
		if (resume !== undefined) {
			const saved = resolveSessionModelSelector(restore, resume);
			if (!saved) out.push(`resume: unresolved ${resume}`);
			else inspect("resume", `${saved.model.provider}/${saved.model.id}`);
		}
		return out;
	}
	const launch = join(root,"neil/launch.yml"), clean = "openai-codex/gpt-6.2-sol:xhigh", bad = "anthropic/claude-opus-5-5";
	global("clean-global"); const neutral = await load(launch);
	expect(issues(neutral)).toEqual([]); expect(issues(neutral,clean,clean)).toEqual([]);
	expect(issues(neutral,bad)).toContain(`cli: forbidden ${bad}`);
	expect(issues(neutral,undefined,"openrouter/anthropic/claude-haiku-4-5")).toContain("resume: forbidden openrouter/anthropic/claude-haiku-4-5");
	expect(issues(neutral,"fixture/missing")).toContain("cli: unresolved fixture/missing");
	expect(issues(neutral,clean,"fixture/missing")).toContain("resume: unresolved fixture/missing");
	expect(issues(neutral,"@undefined-fixture-role").length).toBeGreaterThan(0);
	// A project layer can introduce an indirect Claude route even with a clean default and CLI.
	project(JSON.stringify({ retry: { fallbackChains: { [bad]: [clean], default: ["@alias"] } }, modelRoles: {alias: "openrouter/anthropic/claude-haiku-4-5"} }));
	const indirect = issues(await load(launch),clean);
	expect(indirect).toContain(`retry.key: forbidden ${bad}`);
	expect(indirect).toContain("retry.default: forbidden openrouter/anthropic/claude-haiku-4-5");
	project(layer("project"));
	for (const name of ["sp-osxhi","sp-sdsf","sp-oaxhi","sp-xgxhi","sp-dbb"]) expect(issues(await load(launch,profile(name))),name).toEqual([]);
	const anthropic = issues(await load(launch,profile("sp-coxhi")));
	for (const route of ["enabledModels", "role.advisor", "task.reviewer"]) expect(anthropic.some(s=>s.startsWith(`${route}: forbidden`)),route).toBe(true);
	global("global");
	for (const overlays of [[launch],[launch,profile("sp-sdsf")]]) {
		const actual = await load(...overlays);
		expect(issues(actual, overlays.length > 1 ? "stronk-ai/deepseek-flash-v4.1-1017:max" : undefined))
			.toContain("retry.web: forbidden anthropic/claude-haiku-4-5");
	}
});
