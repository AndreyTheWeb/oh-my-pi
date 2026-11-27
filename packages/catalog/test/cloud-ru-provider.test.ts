import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKey, getEnvApiKeyName } from "@oh-my-pi/pi-ai/env-api-key";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isCatalogDescriptor, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { cloudRuModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { normalizeCloudRuBaseUrl } from "@oh-my-pi/pi-catalog/wire/cloud-ru";

/**
 * Rows mirror live `https://foundation-models.api.cloud.ru/v1/models` payloads:
 * `context_length` / `max_model_len`, `function_calling`, `reasoning`, and
 * `metadata` (`name`, `type`, `endpoints`, `input_modalities`,
 * `output_modalities`, `is_billable`, plus RUB token rates).
 */
const CLOUD_RU_ROWS: Record<string, unknown>[] = [
	{
		id: "ai-sage/GigaChat3-10B-A1.8B",
		object: "model",
		owned_by: "ai-sage",
		context_length: 262_144,
		max_model_len: 262_144,
		function_calling: true,
		structure_output: true,
		metadata: {
			company: "ai-sage",
			name: "GigaChat3-10B-A1.8B",
			provider: "cloud.ru",
			type: "llm",
			is_billable: true,
			prompt_tokens_cost: 12.2,
			generated_tokens_cost: 12.2,
			input_modalities: ["text"],
			output_modalities: ["text"],
			endpoints: [
				{ path: "/v1/chat/completions", method: "POST" },
				{ path: "/v1/completions", method: "POST" },
			],
		},
	},
	{
		id: "Qwen/Qwen3.5-397B-A17B",
		object: "model",
		owned_by: "Qwen",
		context_length: 262_144,
		max_model_len: 262_144,
		function_calling: true,
		reasoning: true,
		metadata: {
			company: "Alibaba Cloud",
			name: "Qwen3.5-397B-A17B",
			provider: "cloud.ru",
			type: "llm",
			is_billable: true,
			prompt_tokens_cost: 915,
			generated_tokens_cost: 1085.8,
			input_modalities: ["text", "image"],
			output_modalities: ["text"],
			endpoints: [{ path: "/v1/chat/completions", method: "POST" }],
		},
	},
	{
		id: "google/gemini-3.1-flash-lite-image",
		object: "model",
		owned_by: "google",
		context_length: 65_536,
		function_calling: false,
		metadata: {
			name: "Gemini 3.1 Flash Lite Image",
			provider: "external",
			type: "llm",
			is_billable: false,
			input_modalities: ["text", "image"],
			output_modalities: ["text", "image"],
			endpoints: [{ path: "/v1/chat/completions", method: "POST" }],
		},
	},
	{
		id: "BAAI/bge-m3",
		object: "model",
		owned_by: "BAAI",
		context_length: 8_192,
		metadata: {
			name: "bge-m3",
			provider: "cloud.ru",
			type: "embedder",
			input_modalities: ["text"],
			output_modalities: ["embedding"],
			endpoints: [{ path: "/v1/embeddings", method: "POST" }],
		},
	},
	{
		id: "BAAI/bge-reranker-v2-m3",
		object: "model",
		owned_by: "BAAI",
		context_length: 8_192,
		metadata: {
			name: "bge-reranker-v2-m3",
			provider: "cloud.ru",
			type: "rerank",
			input_modalities: ["text"],
			output_modalities: ["text"],
			endpoints: [{ path: "/v1/rerank", method: "POST" }],
		},
	},
	{
		id: "deepseek-ai/DeepSeek-OCR-2",
		object: "model",
		owned_by: "DeepSeek",
		context_length: 8_192,
		metadata: {
			name: "DeepSeek-OCR-2",
			provider: "cloud.ru",
			type: "image+text-to-text",
			input_modalities: ["image", "text"],
			output_modalities: ["text"],
			endpoints: [{ path: "/v1/chat/completions", method: "POST" }],
		},
	},
];

function cloudRuModelsFetch(): { calls: string[]; authorizations: (string | null)[]; fetch: FetchImpl } {
	const calls: string[] = [];
	const authorizations: (string | null)[] = [];
	const fetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		calls.push(String(input));
		authorizations.push(new Headers(init?.headers).get("authorization"));
		return Response.json({ object: "list", data: CLOUD_RU_ROWS });
	};
	return { calls, authorizations, fetch };
}

async function discover(fetch: FetchImpl, baseUrl?: string) {
	const options = cloudRuModelManagerOptions({ apiKey: "cloudru-secret", fetch, baseUrl });
	const specs = (await options.fetchDynamicModels?.()) ?? [];
	return specs.map(spec => buildModel(spec as ModelSpec<"openai-completions">));
}

const originalApiKey = Bun.env.CLOUD_RU_API_KEY;
const originalBaseUrl = Bun.env.CLOUD_RU_BASE_URL;

afterEach(() => {
	if (originalApiKey === undefined) delete Bun.env.CLOUD_RU_API_KEY;
	else Bun.env.CLOUD_RU_API_KEY = originalApiKey;
	if (originalBaseUrl === undefined) delete Bun.env.CLOUD_RU_BASE_URL;
	else Bun.env.CLOUD_RU_BASE_URL = originalBaseUrl;
	vi.restoreAllMocks();
});

describe("Cloud.ru Foundation Models provider support", () => {
	test("maps LLM capabilities, filters non-LLM endpoints, and keeps RUB rates out of USD cost", async () => {
		const { calls, authorizations, fetch } = cloudRuModelsFetch();
		const models = await discover(fetch);

		expect(calls).toEqual(["https://foundation-models.api.cloud.ru/v1/models"]);
		expect(authorizations).toEqual(["Bearer cloudru-secret"]);
		expect(models.map(model => model.id)).toEqual([
			"ai-sage/GigaChat3-10B-A1.8B",
			"google/gemini-3.1-flash-lite-image",
			"Qwen/Qwen3.5-397B-A17B",
		]);

		const gigachat = models.find(model => model.id === "ai-sage/GigaChat3-10B-A1.8B");
		expect(gigachat).toMatchObject({
			name: "GigaChat3-10B-A1.8B",
			api: "openai-completions",
			provider: "cloud-ru",
			baseUrl: "https://foundation-models.api.cloud.ru/v1",
			contextWindow: 262_144,
			reasoning: false,
			input: ["text"],
			// RUB rates must not be surfaced as USD per million tokens.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			pricingStatus: "unknown",
		});
		expect(gigachat?.compat).toMatchObject({
			supportsDeveloperRole: false,
			supportsStore: false,
			maxTokensField: "max_tokens",
		});

		const qwen = models.find(model => model.id === "Qwen/Qwen3.5-397B-A17B");
		expect(qwen).toMatchObject({
			name: "Qwen3.5-397B-A17B",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 262_144,
		});
		// Qwen on Cloud.ru speaks the OpenAI gateway dialect and omits
		// unadvertised `reasoning_effort` / DashScope `enable_thinking`.
		expect(qwen?.compat).toMatchObject({
			thinkingFormat: "openai",
			supportsReasoningEffort: false,
			omitReasoningEffort: true,
			reasoningContentField: "reasoning_content",
		});

		const noToolsFree = models.find(model => model.id === "google/gemini-3.1-flash-lite-image");
		expect(noToolsFree?.supportsTools).toBe(false);
		expect(noToolsFree?.pricingStatus).toBe("free");
	});

	test("normalizes CLOUD_RU_BASE_URL and scopes the model cache to the endpoint without credential", async () => {
		Bun.env.CLOUD_RU_BASE_URL = "https://proxy.cloud-ru.example/";
		const { calls, fetch } = cloudRuModelsFetch();
		const models = await discover(fetch);

		expect(calls).toEqual(["https://proxy.cloud-ru.example/v1/models"]);
		expect(models[0]?.baseUrl).toBe("https://proxy.cloud-ru.example/v1");
		expect(normalizeCloudRuBaseUrl("   ")).toBe("https://foundation-models.api.cloud.ru/v1");

		const viaManager = cloudRuModelManagerOptions().cacheProviderId;
		expect(viaManager).toBe(resolveModelCacheProviderId("cloud-ru", {}));
		expect(viaManager).toBe(
			resolveModelCacheProviderId("cloud-ru", { baseUrl: "https://proxy.cloud-ru.example/v1/", apiKey: "other" }),
		);

		delete Bun.env.CLOUD_RU_BASE_URL;
		expect(resolveModelCacheProviderId("cloud-ru", {})).not.toBe(viaManager);
	});

	test("resolves CLOUD_RU_API_KEY env fallback without enrolling in catalog generation", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "cloud-ru");
		expect(isCatalogDescriptor(descriptor!)).toBe(false);
		expect(getEnvApiKeyName("cloud-ru")).toBe("CLOUD_RU_API_KEY");

		Bun.env.CLOUD_RU_API_KEY = "env-cloudru-secret";
		expect(getEnvApiKey("cloud-ru")).toBe("env-cloudru-secret");
	});

	test("validates /login cloud-ru via chat completions, rejects invalid key secrets, and tolerates model restrictions", async () => {
		expect(getOAuthProviders().find(item => item.id === "cloud-ru")?.name).toBe("Cloud.ru");
		const login = getProviderDefinition("cloud-ru")?.login;
		expect(login).toBeDefined();

		// Cloud.ru returns HTTP 400 `invalid api key secret` for a bad bearer;
		// login must reject it rather than treating 400 as a non-auth probe error.
		const invalidKeyFetch: FetchImpl = async () =>
			Response.json({ code: "InvalidArgument", message: "invalid api key secret" }, { status: 400 });
		await expect(
			login?.({ onAuth: vi.fn(), onPrompt: async () => "bad-secret", fetch: invalidKeyFetch }),
		).rejects.toThrow(/invalid api key secret/);

		// A valid key scoped to other models may receive 403 on the default probe
		// model; `optional=#true trust-forbidden=#true` lets the key be saved.
		const modelRestrictedFetch: FetchImpl = async () =>
			Response.json({ message: "model access denied for this key" }, { status: 403 });
		await expect(
			login?.({ onAuth: vi.fn(), onPrompt: async () => "  Bearer scoped-secret  ", fetch: modelRestrictedFetch }),
		).resolves.toBe("scoped-secret");
	});

	test("persists /login cloud-ru credentials in AuthStorage", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-cloud-ru-login-"));
		const dbPath = path.join(tempDir, "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const authStorage = new AuthStorage(store);
		try {
			delete Bun.env.CLOUD_RU_API_KEY;
			const requests: { url: string; auth: string | null }[] = [];
			const probeFetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
				requests.push({
					url: String(input),
					auth: new Headers(init?.headers).get("authorization"),
				});
				return Response.json({ id: "chatcmpl-1", choices: [{ message: { role: "assistant", content: "pong" } }] });
			};

			await authStorage.oauth.login("cloud-ru", {
				onAuth: () => {},
				onPrompt: async () => "  Bearer my-cloudru-secret  ",
				fetch: probeFetch,
			});

			expect(requests).toEqual([
				{
					url: "https://foundation-models.api.cloud.ru/v1/chat/completions",
					auth: "Bearer my-cloudru-secret",
				},
			]);
			const db = new Database(dbPath, { readonly: true });
			try {
				const row = db
					.query("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = 'cloud-ru'")
					.get() as { count: number };
				expect(row.count).toBe(1);
			} finally {
				db.close();
			}
			expect(await authStorage.keys.get("cloud-ru", "session-cloud-ru")).toBe("my-cloudru-secret");
		} finally {
			store.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
