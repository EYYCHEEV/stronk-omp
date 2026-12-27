import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { AuthBrokerClient } from "@oh-my-pi/pi-ai/auth-broker/client";
import { HybridAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker/hybrid-store";
import { RemoteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker/remote-store";
import type { SnapshotEntry, SnapshotResponse } from "@oh-my-pi/pi-ai/auth-broker/types";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import {
	AuthStorage,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import { MissingApiKeyError, ProviderDisabledError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";

globalThis.fetch = Object.assign(async () => {
	throw new Error("Launch-account fixtures must run offline");
}, { preconnect: fetch.preconnect });

const scenario = Bun.argv[2];
const provider = "anthropic";
const expires = Date.now() + 3_600_000;
const sqlite = () => new SqliteAuthCredentialStore(new Database(":memory:"));
const account = (access: string): OAuthCredential => ({
	type: "oauth",
	access,
	refresh: `refresh-${access}`,
	expires,
	accountId: `account-${access}`,
});
const probes: string[] = [];
const usage: UsageProvider = {
	id: provider,
	async fetchUsage({ credential }) {
		probes.push(credential.accessToken ?? credential.apiKey ?? "missing");
		return {
			provider,
			fetchedAt: Date.now(),
			metadata: { accountId: credential.accountId },
			limits: [{ id: "daily", label: "Daily", scope: { provider }, amount: { unit: "percent", used: 5 } }],
		};
	},
};
const options = {
	usageProviderResolver: (id: string) => (id === provider ? usage : undefined),
	rankingStrategyResolver: () => undefined,
};

async function checkSelection(auth: AuthStorage, id: number) {
	assert.deepEqual(auth.credentials.list(provider).map(row => row.id), [id]);
	assert.deepEqual(auth.credentials.snapshot().credentials.map(row => row.id), [id]);
	assert.deepEqual(auth.oauth.accounts(provider).map(row => row.credentialId), [id]);
	assert.equal(auth.oauth.identity(provider, "child")?.accountId, "account-pinned");
	assert.equal(await auth.keys.peek(provider), "pinned");
	assert.equal(await auth.keys.get(provider), "pinned");
	const resolved = await auth.keys.getWithCredential(provider, "child");
	assert.equal(resolved?.credentialId, id);
	assert.equal(resolved?.apiKey, "pinned");
	assert.equal(resolved?.oauthIdentity?.accountId, "account-pinned");
	assert.equal(auth.sessions.sticky?.(provider, "child")?.credentialId, id);
	assert.deepEqual((await auth.oauth.accessAll(provider)).map(row => row.credentialId), [id]);
	assert.deepEqual((await auth.health.check()).map(row => row.id), [id]);
	const reports = await auth.usage.reports({ provider });
	assert.deepEqual(reports?.map(report => report.metadata?.accountId), ["account-pinned"]);
	assert.deepEqual((await auth.usage.reports())?.map(report => report.metadata?.accountId), ["account-pinned"]);
	assert.deepEqual(new Set(probes), new Set(["pinned"]));
}

async function checkUnavailable(auth: AuthStorage) {
	await assert.rejects(auth.keys.getWithCredential(provider, "new-session"), MissingApiKeyError);
	assert.equal(await auth.keys.peek(provider, { includeExpired: true }), undefined);
	assert.equal(await auth.oauth.access(provider), undefined);
	assert.equal(auth.oauth.identity(provider), undefined);
	assert.equal(auth.keys.source(provider, { env: "aliases" }), undefined);
	assert.equal(auth.keys.describe(provider), undefined);
	assert.deepEqual(auth.credentials.list(provider), []);
	assert.deepEqual(await auth.usage.reports({ provider }), []);
}

async function brokerScenario() {
	const local = sqlite();
	await local.replaceAuthCredentials(provider, [account("local-one"), account("local-two")]);
	const remoteRow = (id: number, name: string): SnapshotEntry => ({
		provider,
		id,
		credential: { ...account(name), refresh: REMOTE_REFRESH_SENTINEL },
		identityKey: `account:account-${name}`,
		rotatesInMs: null,
	});
	const snapshot: SnapshotResponse = {
		generation: 1,
		generatedAt: Date.now(),
		serverNowMs: Date.now(),
		refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: 0 },
		credentials: [remoteRow(1, "sibling"), remoteRow(2, "pinned")],
	};
	const requests: string[] = [];
	const client = new AuthBrokerClient({
		url: "https://broker.invalid",
		token: "fixture",
		maxRetries: 0,
		fetchImpl: Object.assign(
			async (input: string | URL | Request) => {
				const pathname = new URL(String(input)).pathname;
				requests.push(pathname);
				if (pathname === "/v1/snapshot") return Response.json(snapshot);
				if (pathname === "/v1/credential/2/refresh") return Response.json({ entry: snapshot.credentials[0] });
				throw new Error(`Unexpected broker request: ${pathname}`);
			},
			{ preconnect: fetch.preconnect },
		),
	});
	const broker = new RemoteAuthCredentialStore({ client, initialSnapshot: snapshot, backgroundIdleMs: 0 });
	const auth = new AuthStorage(new HybridAuthCredentialStore({ broker, local }), options);
	try {
		await auth.credentials.revalidate();
		auth.bindLaunchAccount(provider, 2);
		await checkSelection(auth, 2);
		await assert.rejects(auth.oauth.refresh(2), /different credential/);
		assert.deepEqual(requests, ["/v1/snapshot", "/v1/credential/2/refresh"]);
		snapshot.credentials = [remoteRow(1, "sibling"), remoteRow(2, "replacement")];
		snapshot.generation++;
		await auth.credentials.revalidate();
		await checkUnavailable(auth);
		snapshot.credentials = [remoteRow(1, "sibling")];
		snapshot.generation++;
		await auth.credentials.revalidate();
		await checkUnavailable(auth);
		assert.deepEqual(new Set(probes), new Set(["pinned"]));
	} finally {
		auth.close();
	}
}

async function pausedScenario() {
	const paused = "yolo-auto";
	const now = Date.parse("2026-12-18T00:00:00Z");
	Date.now = () => now;
	const auth = new AuthStorage(sqlite(), options);
	try {
		await auth.credentials.set(paused, { ...account("held"), expires: now + 3_600_000 });
		assert.throws(() => auth.bindLaunchAccount(paused, 1), /active OAuth/);
		setUnpausedProviders([paused]);
		auth.bindLaunchAccount(paused, 1);
		assert.equal(await auth.keys.peek(paused), "held");
		setUnpausedProviders([]);
		assert.deepEqual(auth.credentials.list(paused), []);
		assert.equal(await auth.keys.peek(paused), undefined);
		await assert.rejects(auth.keys.getWithCredential(paused), ProviderDisabledError);
	} finally {
		auth.close();
	}
}

async function localScenario() {
	const store = sqlite();
	const refreshes: number[] = [];
	const auth = new AuthStorage(store, {
		...options,
		async refreshOAuthCredential(_provider, id, credential) {
			refreshes.push(id);
			if (scenario === "revoked") throw new Error('HTTP 400 {"error":"invalid_grant"}');
			return { ...credential, access: "renewed", expires };
		},
	});
	try {
		await auth.credentials.set(provider, [account("sibling"), account("pinned"), { type: "api_key", key: "stored" }]);
		const [sibling, target, apiKey] = auth.credentials.list(provider);
		assert(sibling && target && apiKey);
		const id = target.id;
		assert(auth.sessions.pin(provider, "child", sibling.id));
		assert.equal(await auth.keys.get(provider, "child"), "sibling");
		if (scenario === "local") {
			await auth.usage.reports({ provider });
			assert(auth.usage.history().some(row => row.accountId === "account-sibling"));
			probes.length = 0;
		}
		const source = {
			list: async () => [{ key: "loan", credential: account("lent") }],
			fetch: async () => account("lent"),
		};
		auth.credentials.setSource(provider, source);
		await auth.credentials.revalidate();
		const loan = auth.oauth.accounts(provider).find(row => row.accountId === "account-lent");
		assert(loan);
		if (scenario === "missing") {
			for (const invalid of [0, -1, 1.5, 999, apiKey.id, loan.credentialId]) {
				assert.throws(() => auth.bindLaunchAccount(provider, invalid), /--oauth-account/);
			}
			assert.throws(() => auth.bindLaunchAccount("another-provider", id), /active OAuth/);
			assert(await auth.credentials.removeById(provider, sibling.id));
			assert.throws(() => auth.bindLaunchAccount(provider, sibling.id), /active OAuth/);
			auth.keys.setRuntime(provider, "runtime");
			assert.throws(() => auth.bindLaunchAccount(provider, id), /conflicts/);
			assert.equal(await auth.keys.get(provider), "runtime");
			auth.keys.removeRuntime(provider);
		}
		auth.keys.setConfig(provider, "fallback", { fallback: true });
		auth.bindLaunchAccount(provider, id);
		assert.equal(auth.sessions.pin(provider, "child", sibling.id), false);
		assert.equal(await auth.oauth.accessById(provider, sibling.id), undefined);
		assert.throws(() => auth.bindLaunchAccount(provider, sibling.id), /cannot change/);
		assert.throws(() => auth.keys.setRuntime(provider, "runtime"), /conflicts/);
		assert.throws(() => auth.keys.setConfig(provider, "configured"), /conflicts/);
		auth.credentials.setSource(provider, source);
		await auth.credentials.revalidate();
		if (scenario === "missing") {
			assert.equal(await auth.keys.get(provider), "pinned");
			return;
		}
		if (scenario === "local") {
			await checkSelection(auth, id);
			assert.deepEqual(auth.usage.history().map(row => row.accountId), ["account-pinned"]);
			const alternate = sqlite();
			await alternate.replaceAuthCredentials(provider, [account("other-one"), account("pinned")]);
			const other = new AuthStorage(alternate, options);
			try {
				await other.credentials.reload();
				assert.throws(() => other.bindLaunchAccount(provider, id), /cannot change/);
				await checkUnavailable(other);
			} finally {
				other.close();
			}
			await assert.rejects(auth.replaceStore(sqlite()), /Cannot replace/);
			auth.keys.setRuntime("other-provider", "unrelated");
			assert.equal(await auth.keys.get("other-provider"), "unrelated");
			return;
		}
		if (scenario === "removed") {
			assert(await store.deleteAuthCredential(id, "removed"));
			await auth.credentials.reload();
			await checkUnavailable(auth);
			assert.deepEqual(probes, []);
			return;
		}
		const status = scenario === "quota" ? 429 : scenario === "denied" ? 403 : 401;
		const failure = new ProviderHttpError(status === 429 ? "429" : `${status} authentication_error`, status);
		const sent: string[] = [];
		await assert.rejects(
			withAuth(auth.keys.resolver(provider, { sessionId: "child" }), async key => {
				sent.push(key);
				throw failure;
			}),
			error => error === failure,
		);
		assert.deepEqual(sent, scenario === "retry" ? ["pinned", "renewed"] : ["pinned"]);
		assert.deepEqual(refreshes, status === 401 ? [id] : []);
		assert(store.listAuthCredentials(provider).some(row => row.id === sibling.id));
		if (scenario === "revoked") {
			await checkUnavailable(auth);
		} else {
			assert.deepEqual(auth.blocks.list([sibling.id]), []);
			assert(auth.blocks.list([id]).some(block => block.blockedUntilMs > Date.now()));
			await assert.rejects(auth.keys.getWithCredential(provider, "next"), MissingApiKeyError);
			assert.equal(await auth.keys.peek(provider), undefined);
		}
	} finally {
		auth.close();
	}
}

if (scenario === "broker") await brokerScenario();
else if (scenario === "paused") await pausedScenario();
else await localScenario();
