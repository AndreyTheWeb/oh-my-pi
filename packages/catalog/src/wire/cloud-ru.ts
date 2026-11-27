/**
 * Cloud.ru Foundation Models gateway endpoint, shared by discovery, cache
 * scoping, and custom/proxy base-URL normalization.
 */
export const CLOUD_RU_API_BASE_URL = "https://foundation-models.api.cloud.ru/v1";

/**
 * Resolve a configured Cloud.ru base URL onto the gateway's `/v1` surface.
 *
 * Blank or whitespace-only values resolve to the canonical Foundation Models
 * host; custom origins gain a trailing `/v1` segment when omitted so discovery
 * and cache namespaces agree across callers.
 */
export function normalizeCloudRuBaseUrl(baseUrl?: string): string {
	const trimmed = baseUrl?.trim().replace(/\/+$/, "");
	if (!trimmed) return CLOUD_RU_API_BASE_URL;
	return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}
