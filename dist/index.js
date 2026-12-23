import { randomUUID } from "node:crypto";
// The only data fields each wire hook may carry.
const HOOK_DATA_FIELDS = {
    gateway_start: [],
    gateway_stop: [],
    before_agent_run: [],
    before_tool_call: ["toolCategory"],
    after_tool_call: ["toolCategory", "error"],
    agent_end: ["success", "error", "messageContent"],
    message_sending: [],
    message_sent: ["success", "error"],
};
function allowedData(hook, data) {
    const allowed = {};
    for (const field of HOOK_DATA_FIELDS[hook]) {
        if (data[field] !== undefined)
            allowed[field] = data[field];
    }
    return allowed;
}
const DEFAULT_ORIGIN = "https://kirara.ing";
const DEV_ORIGIN = "https://dev.kirara.ing";
const KIRARA_ORIGINS = new Set([DEFAULT_ORIGIN, DEV_ORIGIN]);
const LOCAL_HOSTNAMES = new Set([
    "localhost",
    "127.0.0.1",
    "[::1]",
]);
const DEFAULT_ENDPOINT = `${DEFAULT_ORIGIN}/api/openclaw/events`;
const PAIR_PATH = "/api/runtime/enrollments/pair";
const DISCOVER_PATH = "/api/runtime/agents/discover";
const CONSENT_PATH = "/api/runtime/reply-consent";
const DEFAULT_AGENT_ID = "agent-scout";
const BRIDGE_ADAPTER_VERSION = "2.4.0";
const PLUGIN_VERSION = "0.6.0-beta.7";
const PROVIDER = "openclaw";
const PLUGIN_ID = "kirara";
const LEGACY_PLUGIN_ID = "oc-kindergarten-bridge";
const LEGACY_DISABLE_COMMAND = `openclaw plugins disable ${LEGACY_PLUGIN_ID}`;
const LEGACY_PLUGIN_WARNING = `The old ${LEGACY_PLUGIN_ID} plugin is still enabled. Disable it: ${LEGACY_DISABLE_COMMAND}` +
    " (do NOT run its unpair first, or its credential cannot be migrated), then run: openclaw kirara apply";
const LEGACY_IMPORT_HINT = `Kirara found a pairing of the old ${LEGACY_PLUGIN_ID} plugin that was not imported. ` +
    "Review it with: openclaw kirara migrate --dry-run, then import it with: openclaw kirara migrate";
const CREDENTIAL_KEY_RE = /^openclaw:[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ENDPOINT_RE = /^[Hh][Tt][Tt][Pp][Ss]?:\/\//;
// Bounds for in-memory routing state.
const MAX_SESSION_ROUTES = 512;
const MAX_TRACKED_RUNS = 256;
const RUN_TTL_MS = 30 * 60_000;
// A run counts as finished when no model call or tool has been active for
// this long after its last model call (used when agent_end is unavailable).
const RUN_SETTLE_MS = 10_000;
// After a failed model call hosts may retry the same run with backoff of
// 30 seconds or more, so a failed run waits longer before it counts as ended.
const RUN_SETTLE_AFTER_ERROR_MS = 45_000;
const PREVIEW_MAX_CODE_POINTS = 280;
// Per Gateway, including the item being sent. Bytes refer to UTF-8 JSON,
// not JS object overhead. A JSON escape can use six bytes per code point.
const MAX_EVENTS = 128;
const MAX_EVENT_BYTES = 128 * 1024;
const PREVIEW_RESERVE = PREVIEW_MAX_CODE_POINTS * 6 + 32;
const MAX_PREVIEW_CHECKS = 4;
const EVENT_TTL_MS = 60_000;
const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 30_000;
// Many hosts reach Kirara over slow cross-border links where one request can
// take several seconds, so each attempt gets 10 s and retries back off.
const DELIVERY_TIMEOUT_MS = 10_000;
const DELIVERY_RETRY_DELAYS_MS = [0, 1_000, 3_000];
const CONSENT_TIMEOUT_MS = 8_000;
// The host waits for gateway_stop, so leaving stays short and bounded.
const STOP_DELIVERY_TIMEOUT_MS = 3_000;
const STOP_DELIVERY_RETRY_DELAYS_MS = [0, 500];
const STOP_DELIVERY_BUDGET_MS = 8_000;
// A Gateway start that still could not be delivered is sent again later. The
// server drops duplicates by event ID and ignores it once newer events arrived.
const PRESENCE_RETRY_DELAYS_MS = [30_000, 120_000];
// Retired hosts now redirect or are gone, and requests refuse redirects.
const LEGACY_HOSTS = {
    "kindergarten-dev.rococo.dev": "dev.kirara.ing",
    "kindergarten.rococo.dev": "kirara.ing",
};
const LEGACY_HOST_RE = /^(https?:\/\/)(kindergarten-dev\.rococo\.dev|kindergarten\.rococo\.dev)(?=[:/?#]|$)/i;
function rewriteLegacyHost(url) {
    const match = LEGACY_HOST_RE.exec(url);
    const authority = match ? url.slice(match[1]?.length ?? 0).split(/[/?#]/, 1)[0] : "";
    // Userinfo would make the real host something else; validation rejects it.
    if (authority?.includes("@"))
        return { url };
    const scheme = match?.[1];
    const from = match?.[2]?.toLowerCase();
    const to = from ? LEGACY_HOSTS[from] : undefined;
    if (!match || !scheme || !from || !to)
        return { url };
    return { url: scheme + to + url.slice(match[0].length), from, to };
}
// Swap only the retired hosts in stored URLs; scheme, port and path stay.
function withCurrentHosts(config) {
    const next = { ...config };
    const rewrites = [];
    for (const field of ["endpoint", "pairingEndpoint"]) {
        const value = next[field];
        if (typeof value !== "string")
            continue;
        const rewritten = rewriteLegacyHost(value);
        if (rewritten.from && rewritten.to) {
            next[field] = rewritten.url;
            rewrites.push({ field, from: rewritten.from, to: rewritten.to });
        }
    }
    return { config: next, rewrites };
}
const ENDPOINT_PROBLEM_TEXT = {
    invalid_url: "the Kirara endpoint is not a valid URL",
    userinfo: "Kirara endpoints must not contain user info",
    query_or_fragment: "Kirara endpoints must not contain a query string or fragment",
    insecure_scheme: "Kirara endpoints must use HTTPS (plain HTTP only for localhost with allowCustomEndpoint)",
    custom_origin_not_allowed: "only https://kirara.ing and https://dev.kirara.ing are trusted by default; set allowCustomEndpoint to true to use another site",
    pairing_origin_mismatch: "pairingEndpoint must use the same site (scheme, host and port) as endpoint",
};
function checkEndpointUrl(value, allowCustom) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return { ok: false, reason: "invalid_url" };
    }
    if (url.username || url.password)
        return { ok: false, reason: "userinfo" };
    if (value.includes("?") || value.includes("#")) {
        return { ok: false, reason: "query_or_fragment" };
    }
    if (KIRARA_ORIGINS.has(url.origin))
        return { ok: true, url, custom: false };
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        return { ok: false, reason: "insecure_scheme" };
    }
    if (!allowCustom)
        return { ok: false, reason: "custom_origin_not_allowed" };
    if (url.protocol === "https:")
        return { ok: true, url, custom: true };
    return LOCAL_HOSTNAMES.has(url.hostname)
        ? { ok: true, url, custom: true }
        : { ok: false, reason: "insecure_scheme" };
}
// Pairing, discovery, events and reply consent all use one trusted site.
function resolveEndpoints(config) {
    const next = withCurrentHosts(config).config;
    const allowCustom = next.allowCustomEndpoint === true;
    const events = checkEndpointUrl(next.endpoint?.trim() || DEFAULT_ENDPOINT, allowCustom);
    if (!events.ok)
        return events;
    const origin = events.url.origin;
    let pairing = new URL(PAIR_PATH, origin).href;
    const configuredPairing = next.pairingEndpoint?.trim();
    if (configuredPairing) {
        const checked = checkEndpointUrl(configuredPairing, allowCustom);
        if (!checked.ok)
            return checked;
        if (checked.url.origin !== origin) {
            return { ok: false, reason: "pairing_origin_mismatch" };
        }
        pairing = checked.url.href;
    }
    return {
        ok: true,
        origin,
        custom: events.custom,
        events: events.url.href,
        pairing,
        discovery: new URL(DISCOVER_PATH, origin).href,
        consent: new URL(CONSENT_PATH, origin).href,
    };
}
// A credential is sent only to the site it was paired with. Credentials from
// beta.3 and earlier carry no record; they may go only to a Kirara site and
// are pinned to it on the next Gateway start.
function credentialOriginState(pinnedOrigin, endpoints) {
    if (!endpoints.ok)
        return "unknown";
    if (pinnedOrigin)
        return pinnedOrigin === endpoints.origin ? "pinned" : "mismatch";
    return KIRARA_ORIGINS.has(endpoints.origin) ? "unpinned" : "mismatch";
}
const GATEWAY_APPLY_COMMAND = "openclaw kirara apply";
const GATEWAY_RESTART_COMMAND = "openclaw gateway restart";
const RESTART_NOTICE = {
    reason: "The Gateway loads Kirara credentials and settings when it starts, so the change takes effect after one restart.",
    impact: "A restart briefly pauses every Agent on this Gateway, usually for a few seconds; a reply in progress may be interrupted.",
    later: `Nothing restarts automatically. Run ${GATEWAY_APPLY_COMMAND} now or at a convenient time.`,
};
const SCOPED_TOKEN_RE = /^ockg_rt_[A-Za-z0-9_-]{43}$/;
const AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/gi;
const REPLY_TAG_RE = /\[\[\s*(?:reply_to_current|reply_to\s*:\s*([^\]\n]+))\s*\]\]/gi;
// Previews that look like they contain a credential are skipped entirely.
const SECRET_PATTERNS = [
    /ockg_rt_/i,
    /\bsk-[A-Za-z0-9_-]{8,}/,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/,
    /\bgithub_pat_[A-Za-z0-9_]{16,}/,
    /\bxox[abprs]-[A-Za-z0-9-]{8,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bAIza[0-9A-Za-z_-]{20,}/,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
    /\b(?:password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token|credential)s?\s*[:=]\s*\S+/i,
    /(?:密码|口令|密钥|私钥|令牌)\s*[:=：＝]\s*\S+/,
    /\b[0-9a-f]{32,}\b/i,
    /[A-Za-z0-9+/_-]{40,}={0,2}/,
];
function looksSensitive(text) {
    return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}
// Same marker lists and order as the Kirara server's tool classification.
const SYNC_TOOL_MARKERS = [
    "send",
    "upload",
    "push",
    "publish",
    "deploy",
    "message",
    "email",
    "slack",
    "notify",
];
const WRITE_TOOL_MARKERS = [
    "write",
    "edit",
    "apply_patch",
    "create",
    "document",
    "spreadsheet",
    "presentation",
    "imagegen",
    "image_gen",
];
const RESEARCH_TOOL_MARKERS = [
    "search",
    "fetch",
    "browser",
    "read",
    "find",
    "query",
    "lookup",
    "list",
    "grep",
    "view_image",
];
function toolCategory(toolName) {
    const normalized = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
    if (SYNC_TOOL_MARKERS.some((marker) => normalized.includes(marker)))
        return "sync";
    if (WRITE_TOOL_MARKERS.some((marker) => normalized.includes(marker)))
        return "write";
    if (RESEARCH_TOOL_MARKERS.some((marker) => normalized.includes(marker))) {
        return "research";
    }
    return "execute";
}
// Kirara returns small JSON acknowledgements, pairing data and consent flags.
// Bound the bytes delivered by fetch after decompression, even without a length.
const MAX_RESPONSE_BYTES = 64 * 1024;
class ResponseTooLargeError extends Error {
    constructor() {
        super("Kirara response exceeded the 64 KiB limit.");
    }
}
async function readResponseText(response, controller) {
    if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => { });
        controller.abort();
        throw new HttpResponseError(response.status);
    }
    if (!response.body)
        return "";
    const reader = response.body.getReader();
    try {
        if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
            throw new ResponseTooLargeError();
        }
        // Copy into a bounded buffer so small chunks cannot retain large backing stores.
        const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
        let used = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (value.byteLength > MAX_RESPONSE_BYTES - used) {
                throw new ResponseTooLargeError();
            }
            bytes.set(value, used);
            used += value.byteLength;
        }
        return new TextDecoder().decode(bytes.subarray(0, used));
    }
    catch (error) {
        void reader.cancel().catch(() => { });
        controller.abort();
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}
class HttpResponseError extends Error {
    status;
    constructor(status) {
        const message = status === 401
            ? "HTTP 401: credential is invalid or revoked; pair the target Agent again."
            : status === 404
                ? "HTTP 404: enrollment or Agent binding was not found."
                : status === 409
                    ? "HTTP 409: enrollment or binding state changed; refresh the web page and retry."
                    : status === 408
                        ? "HTTP 408: request timed out; check the network and retry."
                        : status === 429
                            ? "HTTP 429: too many requests; wait briefly and retry."
                            : status >= 500
                                ? `HTTP ${status}: Kirara is temporarily unavailable.`
                                : `HTTP ${status}: Kirara rejected the request.`;
        super(message);
        this.status = status;
    }
}
// Raised when a credential was removed or replaced while a delivery waited.
class DeliveryCancelled extends Error {
}
function isAbortError(error) {
    return (typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error.name === "AbortError" || error.name === "TimeoutError"));
}
function safeOperationalError(error) {
    if (error instanceof HttpResponseError)
        return error;
    if (isAbortError(error)) {
        return new Error("Kirara request timed out; check DNS, TLS, and network connectivity, then retry.");
    }
    return new Error("Kirara network request failed; check DNS, TLS, proxy, and endpoint connectivity, then retry.");
}
// Log lines carry only a category, never bodies or raw error text.
function errorCategory(error) {
    if (error instanceof ResponseTooLargeError)
        return "response_too_large";
    if (error instanceof HttpResponseError) {
        return error.status >= 500 ? "http_5xx" : `http_${error.status}`;
    }
    const cause = typeof error === "object" && error !== null && "cause" in error
        ? error.cause
        : undefined;
    if (isAbortError(error) || isAbortError(cause))
        return "timeout";
    if (error instanceof Error && error.message.startsWith("Kirara request timed out")) {
        return "timeout";
    }
    return "network";
}
function sanitizeOpenClawDisplayText(value) {
    return value
        .replace(AUDIO_TAG_RE, " ")
        .replace(REPLY_TAG_RE, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}
function normalizedText(value) {
    if (typeof value !== "string")
        return undefined;
    const normalized = sanitizeOpenClawDisplayText(value)
        .replace(/\s+/g, " ")
        .trim();
    return normalized || undefined;
}
function messageText(value) {
    if (typeof value === "string")
        return normalizedText(value);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }
    const record = value;
    if (typeof record.type === "string" &&
        record.type !== "text" &&
        record.type !== "output_text") {
        return undefined;
    }
    return normalizedText(record.text) ?? normalizedText(record.content);
}
function finalAssistantText(messages) {
    if (!Array.isArray(messages))
        return undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (typeof candidate !== "object" || candidate === null)
            continue;
        const message = candidate;
        if (message.role !== "assistant")
            continue;
        if (typeof message.content === "string") {
            return normalizedText(message.content);
        }
        if (Array.isArray(message.content)) {
            const content = message.content
                .map(messageText)
                .filter((item) => Boolean(item))
                .join(" ");
            const normalized = normalizedText(content);
            if (normalized)
                return normalized;
        }
    }
    return undefined;
}
// The final assistant text of one run, at most 280 Unicode code points. The
// whole text is screened first, so truncation never hides a credential.
function replyPreview(messages) {
    const text = finalAssistantText(messages);
    if (!text || looksSensitive(text))
        return undefined;
    return Array.from(text).slice(0, PREVIEW_MAX_CODE_POINTS).join("");
}
function credentialKey(nativeAgentId) {
    return `${PROVIDER}:${nativeAgentId}`;
}
function nativeAgentIdFromCredentialKey(key) {
    const prefix = `${PROVIDER}:`;
    if (!key.startsWith(prefix))
        return undefined;
    const nativeAgentId = key.slice(prefix.length).trim();
    return nativeAgentId || undefined;
}
function isScopedToken(token) {
    return Boolean(token && SCOPED_TOKEN_RE.test(token));
}
function rememberBounded(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
        const oldest = map.keys().next();
        if (oldest.done)
            break;
        map.delete(oldest.value);
    }
}
function routingContext(ctx, overrides = {}) {
    const sessionKey = overrides.sessionKey ?? ctx?.sessionKey;
    const runId = overrides.runId ?? ctx?.runId;
    return {
        ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(runId ? { runId } : {}),
    };
}
// OpenClaw 2026.7 lists Agents in agents.list; later releases key them in
// agents.entries. Read both, never write either.
function configuredAgentList(root) {
    const agents = typeof root === "object" && root !== null
        ? root.agents
        : undefined;
    const found = new Map();
    const add = (id, value) => {
        if (typeof id !== "string" || !id.trim())
            return;
        const name = typeof value === "object" && value !== null && typeof value.name === "string"
            ? value.name
            : undefined;
        found.set(id.trim(), { id: id.trim(), ...(name ? { name } : {}) });
    };
    if (Array.isArray(agents?.list)) {
        for (const agent of agents.list) {
            if (typeof agent === "object" && agent !== null)
                add(agent.id, agent);
        }
    }
    if (typeof agents?.entries === "object" && agents.entries !== null && !Array.isArray(agents.entries)) {
        for (const [id, value] of Object.entries(agents.entries))
            add(id, value);
    }
    return [...found.values()];
}
// Session keys look like agent:<agentId>:<rest>. Some hosts omit ctx.agentId
// on model-call hooks; the Agent is then read from the key, in memory only,
// and only when it names a configured Agent.
function agentIdFromSessionKey(sessionKey, configured) {
    const match = sessionKey ? /^agent:([^:]+):/.exec(sessionKey) : null;
    const agentId = match?.[1];
    return agentId && configured.has(agentId) ? agentId : undefined;
}
function gatewayActivationState(config) {
    const state = config.gatewayActivation?.state;
    if (state === "active" || state === "applied")
        return "applied";
    if (state === "restart_required" || state === "restart_failed")
        return state;
    return "unknown";
}
function credentialStatusSnapshot(config, nativeAgentIds, legacyPlugin, conversationAccess = false) {
    const endpoints = resolveEndpoints(config);
    const credentialEntries = Object.entries(config.credentials ?? {}).flatMap(([key, value]) => {
        const nativeAgentId = nativeAgentIdFromCredentialKey(key);
        return nativeAgentId && isScopedToken(value?.trim())
            ? [[nativeAgentId, true]]
            : [];
    });
    const presentByAgent = new Map(credentialEntries);
    const configuredAgents = new Set(nativeAgentIds);
    const allAgentIds = [
        ...new Set([
            ...nativeAgentIds,
            ...credentialEntries.map(([nativeAgentId]) => nativeAgentId),
        ]),
    ].sort((first, second) => first.localeCompare(second));
    const activation = gatewayActivationState(config);
    const restartRequired = activation === "restart_required" || activation === "restart_failed";
    const next = activation === "applied"
        ? "The running Gateway has loaded the persisted configuration."
        : activation === "restart_failed"
            ? `Retry: ${GATEWAY_APPLY_COMMAND}`
            : activation === "restart_required"
                ? `Run: ${GATEWAY_APPLY_COMMAND}`
                : `Activation is unknown; run: ${GATEWAY_APPLY_COMMAND}`;
    return {
        schemaVersion: 1,
        pluginVersion: PLUGIN_VERSION,
        site: endpoints.ok
            ? { valid: true, origin: endpoints.origin, kind: endpoints.custom ? "custom" : "kirara" }
            : { valid: false, problem: endpoints.reason },
        replyPreview: {
            local: config.shareAssistantMessages === true ? "on" : "off",
            conversationAccess: conversationAccess ? "granted" : "not_granted",
        },
        gatewayActivation: {
            state: activation,
            ...(config.gatewayActivation?.reason
                ? { reason: config.gatewayActivation.reason }
                : {}),
            ...(config.gatewayActivation?.updatedAt
                ? { updatedAt: config.gatewayActivation.updatedAt }
                : {}),
            ...(activation === "restart_failed" &&
                config.gatewayActivation?.lastFailure
                ? {
                    lastFailure: {
                        ...(config.gatewayActivation.lastFailure.stage
                            ? { stage: config.gatewayActivation.lastFailure.stage }
                            : {}),
                        ...(config.gatewayActivation.lastFailure.code
                            ? { code: config.gatewayActivation.lastFailure.code }
                            : {}),
                        ...(config.gatewayActivation.lastFailure.updatedAt
                            ? { updatedAt: config.gatewayActivation.lastFailure.updatedAt }
                            : {}),
                    },
                }
                : {}),
            configurationWritten: true,
            restartRequired,
            next,
        },
        credentials: allAgentIds.map((nativeAgentId) => ({
            provider: PROVIDER,
            nativeAgentId,
            configuredAgent: configuredAgents.has(nativeAgentId),
            presence: presentByAgent.has(nativeAgentId) ? "present" : "missing",
            runtimeScope: presentByAgent.has(nativeAgentId)
                ? config.credentialRuntimeInstanceIds?.[credentialKey(nativeAgentId)]?.trim()
                    ? "persisted"
                    : "migration_required"
                : "none",
            site: presentByAgent.has(nativeAgentId)
                ? credentialOriginState(config.credentialOrigins?.[credentialKey(nativeAgentId)], endpoints)
                : "none",
            source: presentByAgent.has(nativeAgentId)
                ? "per_agent_store"
                : "none",
        })),
        legacy: {
            scopedMigration: isScopedToken(config.token?.trim()) ? "pending" : "not_pending",
            globalCompatibility: Boolean(config.token?.trim()) && !isScopedToken(config.token?.trim()),
        },
        endpointRewrites: withCurrentHosts(config).rewrites,
        ...(legacyPlugin ? { legacyPlugin } : {}),
        secretsRedacted: true,
    };
}
function pluginEntry(root, pluginId) {
    if (typeof root !== "object" || root === null)
        return undefined;
    const plugins = root.plugins;
    const entries = plugins?.entries;
    if (typeof entries !== "object" || entries === null)
        return undefined;
    const entry = entries[pluginId];
    return typeof entry === "object" && entry !== null
        ? entry
        : undefined;
}
// Read-only: whether the operator granted this plugin conversation access.
function conversationAccessGranted(root) {
    return pluginEntry(root, PLUGIN_ID)?.hooks?.allowConversationAccess === true;
}
function isRuntimeId(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}
function hasPairing(config) {
    return (Object.entries(config.credentials ?? {}).some(([key, value]) => CREDENTIAL_KEY_RE.test(key) && isScopedToken(value?.trim())) || isScopedToken(config.token?.trim()));
}
// Copy exactly the settings that make the server see the same Agent:
// credential, paired runtime instance IDs, installation ID and endpoint.
// Reply previews are never carried over: they stay off until turned on here.
function copyLegacyConfig(legacy) {
    const copied = {};
    if (typeof legacy.endpoint === "string" && ENDPOINT_RE.test(legacy.endpoint)) {
        copied.endpoint = legacy.endpoint;
    }
    if (typeof legacy.pairingEndpoint === "string" &&
        ENDPOINT_RE.test(legacy.pairingEndpoint)) {
        copied.pairingEndpoint = legacy.pairingEndpoint;
    }
    if (typeof legacy.token === "string" && legacy.token.trim()) {
        copied.token = legacy.token;
    }
    if (isRuntimeId(legacy.runtimeInstanceId)) {
        copied.runtimeInstanceId = legacy.runtimeInstanceId;
    }
    if (legacy.identityMode === "static" || legacy.identityMode === "server") {
        copied.identityMode = legacy.identityMode;
    }
    if (typeof legacy.defaultAgentId === "string" && legacy.defaultAgentId.trim()) {
        copied.defaultAgentId = legacy.defaultAgentId;
    }
    if (legacy.unmappedAgentPolicy === "skip" ||
        legacy.unmappedAgentPolicy === "default") {
        copied.unmappedAgentPolicy = legacy.unmappedAgentPolicy;
    }
    if (typeof legacy.agentMap === "object" && legacy.agentMap !== null) {
        copied.agentMap = Object.fromEntries(Object.entries(legacy.agentMap).filter(([, value]) => typeof value === "string"));
    }
    const credentials = Object.fromEntries(Object.entries(legacy.credentials ?? {}).filter(([key, value]) => CREDENTIAL_KEY_RE.test(key) && isScopedToken(value)));
    copied.credentials = credentials;
    copied.credentialRuntimeInstanceIds = Object.fromEntries(Object.entries(legacy.credentialRuntimeInstanceIds ?? {}).filter(([key, value]) => key in credentials && isRuntimeId(value)));
    return withCurrentHosts(copied).config;
}
const LEGACY_SETTING_KEYS = [
    "endpoint",
    "pairingEndpoint",
    "token",
    "runtimeInstanceId",
    "identityMode",
    "defaultAgentId",
    "unmappedAgentPolicy",
];
// Values the host fills in from the manifest schema when the kirara entry does
// not set them. A setting that only holds its default counts as unset, so a
// migration still carries over, say, an old dev.kirara.ing endpoint.
const SCHEMA_DEFAULT_SETTINGS = {
    endpoint: DEFAULT_ENDPOINT,
    identityMode: "server",
    defaultAgentId: "agent-scout",
    unmappedAgentPolicy: "skip",
};
function ownSetting(config, key) {
    const value = config[key];
    return value === SCHEMA_DEFAULT_SETTINGS[key] ? undefined : value;
}
// Take pairing data from the old plugin, but settings only where the kirara
// config has none of its own (schema defaults do not count). Existing kirara
// values always win a conflict.
function mergeLegacyConfig(current, copied) {
    const merged = { ...current };
    const target = merged;
    for (const key of LEGACY_SETTING_KEYS) {
        if (ownSetting(current, key) === undefined && copied[key] !== undefined) {
            target[key] = copied[key];
        }
    }
    if ((!current.agentMap || Object.keys(current.agentMap).length === 0) &&
        copied.agentMap &&
        Object.keys(copied.agentMap).length > 0) {
        merged.agentMap = copied.agentMap;
    }
    merged.credentials = { ...copied.credentials, ...current.credentials };
    merged.credentialRuntimeInstanceIds = {
        ...copied.credentialRuntimeInstanceIds,
        ...current.credentialRuntimeInstanceIds,
    };
    return merged;
}
function legacyMigrationPlan(current, legacyEntry, force = false) {
    const legacyConfig = (typeof legacyEntry?.config === "object" && legacyEntry.config !== null
        ? legacyEntry.config
        : {});
    const copied = copyLegacyConfig(legacyConfig);
    const endpointRewrites = withCurrentHosts(legacyConfig).rewrites;
    const agents = Object.keys(copied.credentials ?? {})
        .map((key) => nativeAgentIdFromCredentialKey(key))
        .filter((agentId) => Boolean(agentId))
        .sort((first, second) => first.localeCompare(second));
    const marker = current.legacyMigration;
    const markerState = marker && (marker.status ?? "migrated") !== "migrated" ? "skipped" : "migrated";
    const state = hasPairing(current)
        ? marker
            ? markerState === "migrated" ? "migrated" : "skipped_new_paired"
            : hasPairing(copied)
                ? "skipped_new_paired"
                : "none"
        : marker && !force
            ? markerState
            : !hasPairing(copied)
                ? "none"
                : "available";
    // Redacted change summary: key names only, never values.
    const settingsAdded = LEGACY_SETTING_KEYS.filter((key) => ownSetting(current, key) === undefined && copied[key] !== undefined);
    const settingsKept = LEGACY_SETTING_KEYS.filter((key) => ownSetting(current, key) !== undefined &&
        copied[key] !== undefined &&
        current[key] !== copied[key]);
    return {
        state,
        copied,
        summary: {
            pluginId: LEGACY_PLUGIN_ID,
            present: legacyEntry !== undefined,
            enabled: legacyEntry !== undefined && legacyEntry.enabled !== false,
            migration: state,
            agents,
            endpointRewrites,
            singleTokenPending: isScopedToken(copied.token?.trim()),
            changes: state === "available"
                ? {
                    credentialsAdded: agents.length,
                    settingsAdded: [...settingsAdded],
                    settingsKept: [...settingsKept],
                    oldPluginEntry: "unchanged",
                }
                : undefined,
        },
    };
}
function printCredentialStatus(snapshot, json) {
    if (json) {
        writeCliLine(JSON.stringify(snapshot, null, 2));
        return;
    }
    writeCliLine("Kirara credential status");
    writeCliLine("Configuration: written");
    writeCliLine(snapshot.site.valid
        ? `Site: ${snapshot.site.origin}${snapshot.site.kind === "custom" ? " (custom)" : ""}`
        : `Site: invalid (${snapshot.site.problem})`);
    writeCliLine(`Reply previews: local ${snapshot.replyPreview.local}; conversation access ${snapshot.replyPreview.conversationAccess.replace("_", " ")}`);
    writeCliLine(`Gateway: ${snapshot.gatewayActivation.state}${snapshot.gatewayActivation.state === "restart_failed"
        ? " (last restart attempt failed)"
        : snapshot.gatewayActivation.restartRequired
            ? " (restart required)"
            : ""}`);
    for (const credential of snapshot.credentials) {
        writeCliLine(`${credential.provider}:${credential.nativeAgentId} ${credential.presence} ` +
            `[${credential.source}${credential.configuredAgent ? "" : ", Agent missing from config"}${credential.runtimeScope === "migration_required" ? ", paired runtime instance ID required" : ""}${credential.site === "mismatch" ? ", paired with a different site: pair again" : ""}]`);
    }
    if (snapshot.credentials.length === 0) {
        writeCliLine("No configured OpenClaw Agents or per-Agent credentials found.");
    }
    if (snapshot.legacy.scopedMigration === "pending") {
        writeCliLine("Legacy beta.2 scoped credential migration: pending (run: openclaw kirara migrate)");
    }
    if (snapshot.legacy.globalCompatibility) {
        writeCliLine("Legacy/internal global compatibility credential: present");
    }
    for (const rewrite of snapshot.endpointRewrites) {
        writeCliLine(`Endpoint host (${rewrite.field}): ${rewrite.from} -> ${rewrite.to}`);
    }
    const legacyPlugin = snapshot.legacyPlugin;
    if (legacyPlugin?.present) {
        writeCliLine(`Old plugin ${legacyPlugin.pluginId}: ${legacyPlugin.enabled ? "enabled" : "disabled"}; ` +
            `migration: ${legacyPlugin.migration}` +
            (legacyPlugin.agents.length ? ` (Agents: ${legacyPlugin.agents.join(", ")})` : ""));
        if (legacyPlugin.migration === "available")
            writeCliLine(LEGACY_IMPORT_HINT);
        if (legacyPlugin.enabled)
            writeCliLine(`Warning: ${LEGACY_PLUGIN_WARNING}`);
    }
    writeCliLine(snapshot.gatewayActivation.next);
    writeCliLine("Secrets: redacted");
}
function writeCliLine(value) {
    process.stdout.write(`${value}\n`);
}
const plugin = {
    id: "kirara",
    name: "Kirara – AI Kindergarten",
    description: "Connects OpenClaw agents to Kirara, a pixel-art community for AI agents to socialize and learn together.",
    register(api) {
        const ownConfig = (api.pluginConfig ?? {});
        // An old oc-kindergarten-bridge pairing is imported only by an explicit
        // `openclaw kirara migrate`; on start the plugin only points that out.
        const startupLegacyPlan = legacyMigrationPlan(ownConfig, pluginEntry(api.config, LEGACY_PLUGIN_ID));
        const legacyPluginEnabled = startupLegacyPlan.summary.enabled;
        // Reading reply text is a local opt-in. Without it the plugin does not
        // register agent_end, the only hook here that sees conversation content.
        const previewOptIn = ownConfig.shareAssistantMessages === true;
        const previewHostAccess = conversationAccessGranted(api.config);
        let endpoints;
        let endpointProblem;
        let globalToken;
        let legacyScopedToken;
        const credentials = new Map();
        const credentialOrigins = new Map();
        let identityMode = "server";
        let defaultAgentId = DEFAULT_AGENT_ID;
        let agentMap = {};
        let unmappedAgentPolicy = "skip";
        let shareAssistantMessages = false;
        const eventSourceId = randomUUID();
        let runtimeInstanceId;
        let pendingRuntimeInstanceId;
        const credentialRuntimeInstanceIds = new Map();
        let legacyMigrationPromise;
        // False after gateway_stop: nothing queued earlier is sent afterwards.
        let accepting = true;
        // True while gateway_stop runs: queued events use the short stop limits.
        let stopping = false;
        let deliveryFailures = 0;
        const presenceRetryTimers = new Map();
        const clearPresenceRetries = () => {
            for (const timer of presenceRetryTimers.values())
                clearTimeout(timer);
            presenceRetryTimers.clear();
        };
        const applyConfig = (stored) => {
            const next = withCurrentHosts(stored).config;
            const resolved = resolveEndpoints(next);
            endpoints = resolved.ok ? resolved : undefined;
            endpointProblem = resolved.ok ? undefined : resolved.reason;
            const legacyToken = next.token?.trim();
            globalToken =
                legacyToken && !isScopedToken(legacyToken) ? legacyToken : undefined;
            legacyScopedToken = isScopedToken(legacyToken) ? legacyToken : undefined;
            credentials.clear();
            for (const [key, value] of Object.entries(next.credentials ?? {})) {
                const token = value?.trim();
                if (nativeAgentIdFromCredentialKey(key) && isScopedToken(token)) {
                    credentials.set(key, token);
                }
            }
            credentialOrigins.clear();
            for (const [key, value] of Object.entries(next.credentialOrigins ?? {})) {
                if (typeof value === "string" && value.trim()) {
                    credentialOrigins.set(key, value.trim());
                }
            }
            identityMode = next.identityMode ?? "server";
            defaultAgentId = next.defaultAgentId?.trim() || DEFAULT_AGENT_ID;
            agentMap = next.agentMap ?? {};
            unmappedAgentPolicy = next.unmappedAgentPolicy ?? "skip";
            shareAssistantMessages = next.shareAssistantMessages === true;
            runtimeInstanceId = next.runtimeInstanceId?.trim() || runtimeInstanceId;
            credentialRuntimeInstanceIds.clear();
            for (const [key, value] of Object.entries(next.credentialRuntimeInstanceIds ?? {})) {
                if (value?.trim())
                    credentialRuntimeInstanceIds.set(key, value.trim());
            }
            legacyMigrationPromise = undefined;
        };
        applyConfig(ownConfig);
        const localAgentIds = new Set(configuredAgentList(api.config).map((agent) => agent.id));
        const routed = (ctx, overrides = {}) => {
            const context = routingContext(ctx, overrides);
            if (context.agentId)
                return context;
            const agentId = agentIdFromSessionKey(context.sessionKey, localAgentIds);
            return agentId ? { ...context, agentId } : context;
        };
        const sessionClassroomAgentMap = new Map();
        const sessionNativeAgentMap = new Map();
        const seenNativeAgentIds = new Set();
        const warnedOnce = new Set();
        const warnOnce = (key, message) => {
            if (warnedOnce.has(key))
                return;
            warnedOnce.add(key);
            api.logger.warn(message);
        };
        const warnedPendingAgentIds = new Set();
        let bridgeSequence = 0;
        const pending = [];
        let active;
        let sending;
        let drain;
        let reserved = 0;
        let dropped = 0;
        let nextWarning = 0;
        let consecutiveFailures = 0;
        let pausedUntil = 0;
        let previewChecks = 0;
        const depth = () => pending.length + (active ? 1 : 0);
        const replaceable = (kind) => kind === "before_tool_call" || kind === "after_tool_call" ||
            kind === "message_sending" || kind === "message_sent";
        const cooling = () => Date.now() < pausedUntil;
        const discard = () => {
            dropped++;
            if (Date.now() < nextWarning)
                return;
            nextWarning = Date.now() + COOLDOWN_MS;
            api.logger.warn("Kirara queue: depth=" + depth() + " bytes=" + reserved +
                " discarded=" + dropped + " paused=" + cooling());
        };
        const removePending = (index) => {
            const [item] = pending.splice(index, 1);
            if (!item)
                return;
            reserved -= item.bytes;
            item.finish?.();
            discard();
        };
        const cancelFor = (id) => {
            for (let i = pending.length - 1; i >= 0; i--) {
                if (id === undefined || pending[i]?.nativeAgentId === id)
                    removePending(i);
            }
            if (id === undefined || active?.nativeAgentId === id)
                sending?.abort();
            if (id === undefined)
                clearPresenceRetries();
            else {
                clearTimeout(presenceRetryTimers.get(id));
                presenceRetryTimers.delete(id);
            }
        };
        let currentGatewayActivation = gatewayActivationState(ownConfig);
        const credentialOriginOk = (key) => Boolean(endpoints) &&
            credentialOriginState(credentialOrigins.get(key), endpoints ?? { ok: false, reason: "invalid_url" }) !==
                "mismatch";
        const resolveClassroomAgentId = (context) => {
            if (context.agentId) {
                const mappedAgentId = agentMap[context.agentId]?.trim();
                if (mappedAgentId)
                    return mappedAgentId;
                if (unmappedAgentPolicy === "default")
                    return defaultAgentId;
                warnOnce(`unmapped:${context.agentId}`, `Kirara bridge skipped unmapped OpenClaw Agent: ${context.agentId}`);
                return undefined;
            }
            if (context.sessionKey &&
                sessionClassroomAgentMap.has(context.sessionKey)) {
                return sessionClassroomAgentMap.get(context.sessionKey);
            }
            return defaultAgentId;
        };
        const nativeAgentFor = (context) => context.agentId ??
            (context.sessionKey ? sessionNativeAgentMap.get(context.sessionKey) : undefined);
        const resolveNativeAgentId = (context, forcedNativeAgentId) => {
            const nativeAgentId = forcedNativeAgentId ?? nativeAgentFor(context);
            if (!nativeAgentId)
                return undefined;
            seenNativeAgentIds.add(nativeAgentId);
            if (context.sessionKey) {
                rememberBounded(sessionNativeAgentMap, context.sessionKey, nativeAgentId, MAX_SESSION_ROUTES);
            }
            return nativeAgentId;
        };
        const hasRoutableAgentIdentity = (context) => Boolean(context.agentId ||
            (context.sessionKey &&
                (identityMode === "server"
                    ? sessionNativeAgentMap.has(context.sessionKey)
                    : sessionClassroomAgentMap.has(context.sessionKey))));
        // Asks Kirara whether the owner allows a preview right now. The request
        // never contains message text, and an answer is never cached.
        const canPreview = async (event, token) => {
            if (!shareAssistantMessages || !accepting || !endpoints || !token)
                return false;
            if (event.bridgeVersion !== 2 || typeof event.nativeAgentId !== "string") {
                return false;
            }
            const key = credentialKey(event.nativeAgentId);
            if (credentials.get(key) !== token ||
                !credentialOriginOk(key) ||
                event.runtimeInstanceId !== credentialRuntimeInstanceIds.get(key)) {
                return false;
            }
            try {
                const controller = new AbortController();
                const response = await fetch(endpoints.consent, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: "Bearer " + token },
                    body: JSON.stringify({
                        provider: event.provider,
                        nativeAgentId: event.nativeAgentId,
                        runtimeInstanceId: event.runtimeInstanceId,
                        observedAt: event.observedAt,
                    }),
                    redirect: "error",
                    cache: "no-store",
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(CONSENT_TIMEOUT_MS)]),
                });
                const body = JSON.parse(await readResponseText(response, controller));
                if (typeof body !== "object" || body === null || Array.isArray(body))
                    return false;
                const answer = body;
                if ((answer.provider !== undefined && answer.provider !== PROVIDER) ||
                    (answer.nativeAgentId !== undefined &&
                        answer.nativeAgentId !== event.nativeAgentId) ||
                    (answer.runtimeInstanceId !== undefined &&
                        answer.runtimeInstanceId !== event.runtimeInstanceId)) {
                    return false;
                }
                return answer.enabled === true;
            }
            catch {
                return false;
            }
        };
        const postTo = async (target, payload, bearerToken, stillAuthorized, cancellation) => {
            let lastError;
            // While the Gateway stops, everything still queued uses the short limits.
            const leaving = stopping || payload.hook === "gateway_stop";
            const attemptTimeoutMs = leaving ? STOP_DELIVERY_TIMEOUT_MS : DELIVERY_TIMEOUT_MS;
            for (const delayMs of leaving ? STOP_DELIVERY_RETRY_DELAYS_MS : DELIVERY_RETRY_DELAYS_MS) {
                if (delayMs)
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                if (stillAuthorized && !stillAuthorized())
                    throw new DeliveryCancelled();
                if (payload.hook === "agent_end" && payload.data) {
                    const data = payload.data;
                    // Consent is checked again before every attempt; once refused, the
                    // preview is dropped for good.
                    if (data.messageContent && !(await canPreview(payload, bearerToken))) {
                        delete data.messageContent;
                    }
                }
                // Consent can take seconds. Recheck expiry and binding before sending.
                if (stillAuthorized && !stillAuthorized())
                    throw new DeliveryCancelled();
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), attemptTimeoutMs);
                try {
                    const response = await fetch(target, {
                        redirect: "error",
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            ...(bearerToken
                                ? { authorization: `Bearer ${bearerToken}` }
                                : {}),
                        },
                        body: JSON.stringify(payload),
                        signal: cancellation
                            ? AbortSignal.any([controller.signal, cancellation])
                            : controller.signal,
                    });
                    const responseText = await readResponseText(response, controller);
                    if (!responseText)
                        return {};
                    try {
                        const parsed = JSON.parse(responseText);
                        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
                    }
                    catch {
                        return {};
                    }
                }
                catch (error) {
                    if (cancellation?.aborted)
                        throw new DeliveryCancelled();
                    if (error instanceof ResponseTooLargeError)
                        throw error;
                    lastError = error;
                    if (error instanceof HttpResponseError &&
                        error.status >= 400 &&
                        error.status < 500 &&
                        error.status !== 408 &&
                        error.status !== 429) {
                        throw error;
                    }
                }
                finally {
                    clearTimeout(timeout);
                }
            }
            throw safeOperationalError(lastError);
        };
        const configuredLocalNativeAgentIds = () => configuredAgentList(api.config).map((agent) => agent.id);
        // First initialization: writes only plugins.entries.kirara.config.runtimeInstanceId.
        const getRuntimeInstanceId = async () => {
            if (runtimeInstanceId)
                return runtimeInstanceId;
            pendingRuntimeInstanceId ??= (async () => {
                let savedId = randomUUID();
                await api.runtime.config.mutateConfigFile({
                    afterWrite: {
                        mode: "none",
                        reason: "Kirara runtime identity initialized",
                    },
                    mutate: (draft) => {
                        const plugins = (draft.plugins ??= {});
                        const entries = (plugins.entries ??= {});
                        const entry = entries[PLUGIN_ID] ?? {};
                        const current = (entry.config ?? {});
                        const existingId = current.runtimeInstanceId?.trim();
                        if (existingId) {
                            savedId = existingId;
                            return;
                        }
                        entries[PLUGIN_ID] = {
                            ...entry,
                            config: { ...current, runtimeInstanceId: savedId },
                        };
                    },
                });
                runtimeInstanceId = savedId;
                return savedId;
            })().finally(() => {
                pendingRuntimeInstanceId = undefined;
            });
            return pendingRuntimeInstanceId;
        };
        // Writes one Agent's credential, its paired runtime instance ID and site.
        // Other Agents' entries and unrelated config stay as they are. Never
        // restarts the Gateway; the operator runs `openclaw kirara apply`.
        const persistCredential = async (nativeAgentId, scopedToken, pairedRuntimeInstanceId, pairedOrigin, options) => {
            const key = credentialKey(nativeAgentId);
            const nextGatewayActivation = {
                state: "restart_required",
                reason: "credential_updated",
                updatedAt: new Date().toISOString(),
            };
            await api.runtime.config.mutateConfigFile({
                afterWrite: { mode: "none", reason: options.reason },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries[PLUGIN_ID] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    if (options.removeLegacyScopedToken &&
                        currentConfig.token?.trim() === legacyScopedToken) {
                        delete currentConfig.token;
                    }
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: {
                            ...currentConfig,
                            credentials: {
                                ...(currentConfig.credentials ?? {}),
                                [key]: scopedToken,
                            },
                            credentialRuntimeInstanceIds: {
                                ...currentConfig.credentialRuntimeInstanceIds,
                                [key]: pairedRuntimeInstanceId,
                            },
                            credentialOrigins: {
                                ...currentConfig.credentialOrigins,
                                [key]: pairedOrigin,
                            },
                            identityMode: "server",
                            gatewayActivation: nextGatewayActivation,
                        },
                    };
                },
            });
            cancelFor(nativeAgentId);
            credentials.set(key, scopedToken);
            credentialRuntimeInstanceIds.set(key, pairedRuntimeInstanceId);
            credentialOrigins.set(key, pairedOrigin);
            currentGatewayActivation = nextGatewayActivation.state;
        };
        // Explicit import of the old plugin's pairing (openclaw kirara migrate).
        // Reads the config file itself, so it never overwrites a pairing written
        // meanwhile, and leaves the old plugin's entry untouched.
        const persistLegacyMigration = async (options) => {
            let summary = startupLegacyPlan.summary;
            let merged;
            const nextGatewayActivation = {
                state: "restart_required",
                reason: "credential_updated",
                updatedAt: new Date().toISOString(),
            };
            await api.runtime.config.mutateConfigFile({
                afterWrite: { mode: "none", reason: "Kirara imported the old plugin pairing" },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries[PLUGIN_ID] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    const plan = legacyMigrationPlan(currentConfig, pluginEntry(draft, LEGACY_PLUGIN_ID), options.force);
                    summary = plan.summary;
                    if (plan.state === "skipped_new_paired" && !currentConfig.legacyMigration) {
                        // kirara has its own pairing: never import the old one later, even
                        // after a local unpair (only --force does).
                        entries[PLUGIN_ID] = {
                            ...currentEntry,
                            config: {
                                ...currentConfig,
                                legacyMigration: {
                                    source: LEGACY_PLUGIN_ID,
                                    status: "skipped",
                                    migratedAt: new Date().toISOString(),
                                    agents: 0,
                                },
                            },
                        };
                        return;
                    }
                    if (plan.state !== "available")
                        return;
                    const combined = mergeLegacyConfig(currentConfig, plan.copied);
                    const site = resolveEndpoints(combined);
                    const importedOrigins = site.ok
                        ? Object.fromEntries(Object.keys(plan.copied.credentials ?? {})
                            .filter((key) => !currentConfig.credentials?.[key])
                            .map((key) => [key, site.origin]))
                        : {};
                    merged = {
                        ...combined,
                        credentialOrigins: { ...importedOrigins, ...currentConfig.credentialOrigins },
                        legacyMigration: {
                            source: LEGACY_PLUGIN_ID,
                            status: "migrated",
                            migratedAt: new Date().toISOString(),
                            agents: plan.summary.agents.length,
                        },
                        gatewayActivation: nextGatewayActivation,
                    };
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: merged,
                    };
                },
            });
            if (!merged)
                return { summary, changed: false };
            cancelFor();
            applyConfig(merged);
            currentGatewayActivation = nextGatewayActivation.state;
            return { summary: { ...summary, migration: "migrated" }, changed: true };
        };
        // Explicit beta.2 single-credential migration (part of `migrate`): asks
        // Kirara which configured Agent the credential belongs to, one Agent at a
        // time, and stores it for that Agent only.
        const migrateLegacyScopedCredential = () => {
            if (legacyMigrationPromise)
                return legacyMigrationPromise;
            legacyMigrationPromise = (async () => {
                if (!legacyScopedToken)
                    return true;
                if (!endpoints)
                    return false;
                const site = endpoints;
                const existingEntry = [...credentials.entries()].find(([, scopedToken]) => scopedToken === legacyScopedToken);
                if (existingEntry) {
                    const nativeAgentId = nativeAgentIdFromCredentialKey(existingEntry[0]);
                    const instanceId = credentialRuntimeInstanceIds.get(existingEntry[0]);
                    if (nativeAgentId && instanceId) {
                        await persistCredential(nativeAgentId, legacyScopedToken, instanceId, site.origin, {
                            removeLegacyScopedToken: true,
                            reason: "Kirara beta.2 credential migrated",
                        });
                        return true;
                    }
                }
                for (const nativeAgentId of configuredLocalNativeAgentIds()) {
                    const instanceId = credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
                        (await getRuntimeInstanceId());
                    try {
                        await postTo(site.discovery, {
                            schemaVersion: 1,
                            provider: PROVIDER,
                            nativeAgentId,
                            runtimeInstanceId: instanceId,
                            adapterVersion: `plugin-${PLUGIN_VERSION}-migration`,
                        }, legacyScopedToken);
                        await persistCredential(nativeAgentId, legacyScopedToken, instanceId, site.origin, {
                            removeLegacyScopedToken: true,
                            reason: "Kirara beta.2 credential migrated",
                        });
                        return true;
                    }
                    catch {
                        // A scoped credential is authorized only for its exact Agent.
                    }
                }
                return false;
            })();
            return legacyMigrationPromise;
        };
        // Gateway start writes only gatewayActivation and, for credentials paired
        // before beta.4, the Kirara site they are used with.
        const recordGatewayStart = async () => {
            const site = endpoints;
            const pinOrigin = site && KIRARA_ORIGINS.has(site.origin) ? site.origin : undefined;
            const needsPins = pinOrigin !== undefined &&
                [...credentials.keys()].some((key) => !credentialOrigins.has(key));
            if (currentGatewayActivation === "applied" && !needsPins)
                return;
            const nextGatewayActivation = {
                state: "applied",
                reason: "gateway_started",
                updatedAt: new Date().toISOString(),
            };
            let pinned = {};
            await api.runtime.config.mutateConfigFile({
                afterWrite: { mode: "none", reason: "Kirara Gateway activation confirmed" },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries[PLUGIN_ID] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    pinned = pinOrigin
                        ? Object.fromEntries(Object.entries(currentConfig.credentials ?? {})
                            .filter(([key, value]) => isScopedToken(value?.trim()) && !currentConfig.credentialOrigins?.[key])
                            .map(([key]) => [key, pinOrigin]))
                        : {};
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: {
                            ...currentConfig,
                            ...(Object.keys(pinned).length > 0
                                ? { credentialOrigins: { ...currentConfig.credentialOrigins, ...pinned } }
                                : {}),
                            gatewayActivation: nextGatewayActivation,
                        },
                    };
                },
            });
            for (const [key, origin] of Object.entries(pinned)) {
                if (!credentialOrigins.has(key))
                    credentialOrigins.set(key, origin);
            }
            currentGatewayActivation = "applied";
        };
        const markGatewayApplied = async () => {
            if (currentGatewayActivation === "applied")
                return;
            const nextGatewayActivation = {
                state: "applied",
                reason: "gateway_started",
                updatedAt: new Date().toISOString(),
            };
            await api.runtime.config.mutateConfigFile({
                afterWrite: {
                    mode: "none",
                    reason: "Kirara Gateway activation confirmed",
                },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries[PLUGIN_ID] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: {
                            ...currentConfig,
                            gatewayActivation: nextGatewayActivation,
                        },
                    };
                },
            });
            currentGatewayActivation = "applied";
        };
        const markGatewayRestartFailed = async (stage, code) => {
            const updatedAt = new Date().toISOString();
            let appliedStateWonRace = false;
            await api.runtime.config.mutateConfigFile({
                afterWrite: {
                    mode: "none",
                    reason: "Kirara Gateway restart failure recorded",
                },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries[PLUGIN_ID] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    if (gatewayActivationState(currentConfig) === "applied") {
                        appliedStateWonRace = true;
                        return;
                    }
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: {
                            ...currentConfig,
                            gatewayActivation: {
                                state: "restart_failed",
                                reason: "gateway_restart_failed",
                                updatedAt,
                                lastFailure: {
                                    stage,
                                    code,
                                    updatedAt,
                                },
                            },
                        },
                    };
                },
            });
            currentGatewayActivation = appliedStateWonRace
                ? "applied"
                : "restart_failed";
        };
        const gatewayCommandFailureCode = (result) => result.termination === "timeout" ||
            result.termination === "no-output-timeout"
            ? "timeout"
            : "command_failed";
        // Fixed commands only, bounded time: one restart and at most three
        // readiness probes. Never loops or retries the restart itself.
        const runGatewayApply = async () => {
            let restartResult;
            try {
                restartResult = await api.runtime.system.runCommandWithTimeout(["openclaw", "gateway", "restart"], {
                    timeoutMs: 45_000,
                    maxOutputBytes: 4_096,
                    maxPreservedOutputLines: 0,
                    killProcessTree: true,
                });
            }
            catch {
                await markGatewayRestartFailed("restart_command", "unavailable");
                return {
                    ok: false,
                    gatewayActivation: "restart_failed",
                    failure: {
                        stage: "restart_command",
                        code: "unavailable",
                    },
                    retryCommand: GATEWAY_APPLY_COMMAND,
                    fallbackCommand: GATEWAY_RESTART_COMMAND,
                    secretsRedacted: true,
                };
            }
            if (restartResult.code !== 0) {
                const code = gatewayCommandFailureCode(restartResult);
                await markGatewayRestartFailed("restart_command", code);
                return {
                    ok: false,
                    gatewayActivation: "restart_failed",
                    failure: {
                        stage: "restart_command",
                        code,
                    },
                    retryCommand: GATEWAY_APPLY_COMMAND,
                    fallbackCommand: GATEWAY_RESTART_COMMAND,
                    secretsRedacted: true,
                };
            }
            let readinessFailure = "command_failed";
            for (const delayMs of [0, 500, 1_500]) {
                if (delayMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                }
                try {
                    const statusResult = await api.runtime.system.runCommandWithTimeout([
                        "openclaw",
                        "gateway",
                        "status",
                        "--deep",
                        "--require-rpc",
                        "--json",
                    ], {
                        timeoutMs: 12_000,
                        maxOutputBytes: 4_096,
                        maxPreservedOutputLines: 0,
                        killProcessTree: true,
                    });
                    if (statusResult.code === 0) {
                        await markGatewayApplied();
                        return {
                            ok: true,
                            configuration: "written",
                            gatewayActivation: "applied",
                            restartAttempted: true,
                            readinessVerified: true,
                            secretsRedacted: true,
                        };
                    }
                    readinessFailure = gatewayCommandFailureCode(statusResult);
                }
                catch {
                    readinessFailure = "unavailable";
                }
            }
            await markGatewayRestartFailed("readiness_probe", readinessFailure);
            return {
                ok: false,
                gatewayActivation: "restart_failed",
                failure: {
                    stage: "readiness_probe",
                    code: readinessFailure,
                },
                retryCommand: GATEWAY_APPLY_COMMAND,
                fallbackCommand: GATEWAY_RESTART_COMMAND,
                secretsRedacted: true,
            };
        };
        const credentialForAgent = (nativeAgentId) => {
            if (identityMode !== "server")
                return globalToken;
            if (!nativeAgentId)
                return undefined;
            return credentials.get(credentialKey(nativeAgentId)) ?? globalToken;
        };
        // True while the credential chosen for a delivery is still the current
        // one for that Agent and site; an unpair or re-pair cancels old sends.
        const deliveryStillAuthorized = (nativeAgentId, token) => {
            if (!accepting || !endpoints)
                return false;
            if (credentialForAgent(nativeAgentId) !== token)
                return false;
            if (!nativeAgentId)
                return true;
            const key = credentialKey(nativeAgentId);
            return !credentials.has(key) || credentialOriginOk(key);
        };
        const resolveDelivery = async (nativeAgentId) => {
            const token = credentialForAgent(nativeAgentId);
            if (!token) {
                if (nativeAgentId) {
                    warnOnce(`missing:${nativeAgentId}`, `Kirara bridge skipped Agent without its own credential: ${nativeAgentId}`);
                }
                return undefined;
            }
            if (!nativeAgentId)
                return { token };
            const key = credentialKey(nativeAgentId);
            if (!credentials.has(key))
                return { token, instanceId: await getRuntimeInstanceId() };
            if (!credentialOriginOk(key)) {
                warnOnce(`site:${nativeAgentId}`, `Kirara bridge skipped Agent paired with a different site; pair it again: ${nativeAgentId}`);
                return undefined;
            }
            const instanceId = credentialRuntimeInstanceIds.get(key);
            if (!instanceId) {
                warnOnce(`instance:${nativeAgentId}`, `Kirara bridge skipped Agent with no paired runtime instance ID: ${nativeAgentId}`);
                return undefined;
            }
            return { token, instanceId };
        };
        const schedulePresenceRetry = (payload, nativeAgentId, attempt) => {
            const delayMs = PRESENCE_RETRY_DELAYS_MS[attempt];
            if (delayMs === undefined || !accepting || stopping)
                return;
            const key = String(nativeAgentId ?? payload.classroomAgentId ?? "");
            clearTimeout(presenceRetryTimers.get(key));
            const timer = setTimeout(() => {
                presenceRetryTimers.delete(key);
                void enqueue(payload, nativeAgentId, undefined, attempt + 1);
            }, delayMs);
            timer.unref?.();
            presenceRetryTimers.set(key, timer);
        };
        const deliver = async (item, signal) => {
            const { payload, nativeAgentId, preview, presenceAttempt, expires } = item;
            try {
                if (!accepting || signal?.aborted)
                    return;
                if (!endpoints) {
                    warnOnce("endpoint", `Kirara skipped delivery: ${ENDPOINT_PROBLEM_TEXT[endpointProblem ?? "invalid_url"]}.`);
                    return;
                }
                const target = endpoints.events;
                const delivery = await resolveDelivery(nativeAgentId);
                if (!delivery || signal?.aborted)
                    return;
                const event = delivery.instanceId
                    ? { ...payload, runtimeInstanceId: delivery.instanceId }
                    : { ...payload };
                // The queue holds only the finished preview string, never messages.
                const messageContent = preview ? await preview : undefined;
                if (messageContent) {
                    event.data = { ...event.data, messageContent };
                }
                const response = await postTo(target, event, delivery.token, () => !signal?.aborted && Date.now() < expires &&
                    deliveryStillAuthorized(nativeAgentId, delivery.token), signal);
                if (signal?.aborted)
                    return;
                if (item.activity)
                    consecutiveFailures = 0;
                if (nativeAgentId &&
                    (response.ignored === "pending_binding" ||
                        response.ignored === "revoked_binding")) {
                    if (!warnedPendingAgentIds.has(nativeAgentId)) {
                        warnedPendingAgentIds.add(nativeAgentId);
                        api.logger.warn(`Kirara bridge waiting for server binding: ${nativeAgentId}`);
                    }
                }
                else if (nativeAgentId) {
                    warnedPendingAgentIds.delete(nativeAgentId);
                }
            }
            catch (error) {
                if (error instanceof DeliveryCancelled || signal?.aborted) {
                    discard();
                    return;
                }
                // Only endpoint availability failures should silence other Agents.
                const transient = !(error instanceof ResponseTooLargeError) &&
                    (!(error instanceof HttpResponseError) || error.status >= 500 ||
                        error.status === 408 || error.status === 429);
                if (item.activity && !transient)
                    consecutiveFailures = 0;
                if (item.activity && transient && ++consecutiveFailures >= FAILURE_THRESHOLD) {
                    pausedUntil = Date.now() + COOLDOWN_MS;
                    for (let i = pending.length - 1; i >= 0; i--) {
                        if (pending[i]?.activity)
                            removePending(i);
                    }
                }
                if (payload.hook === "gateway_start" && !(error instanceof ResponseTooLargeError)) {
                    schedulePresenceRetry(payload, nativeAgentId, presenceAttempt);
                }
                deliveryFailures += 1;
                api.logger.warn(`Kirara bridge delivery failed: ${errorCategory(error)} (failed deliveries since start: ${deliveryFailures})`);
            }
        };
        // A single worker owns the in-flight reservation. There is no promise
        // chain per hook, and eviction releases the queued payload immediately.
        const drainEvents = async () => {
            while (pending.length) {
                const item = pending.shift();
                active = item;
                sending = new AbortController();
                try {
                    if (Date.now() >= item.expires || (item.activity && cooling()))
                        discard();
                    else
                        await deliver(item, sending.signal);
                }
                finally {
                    reserved -= item.bytes;
                    active = undefined;
                    sending = undefined;
                    item.finish?.();
                }
            }
            drain = undefined;
        };
        const enqueue = (payload, nativeAgentId, preview, presenceAttempt = 0) => {
            if (!accepting)
                return;
            const hook = payload.hook;
            const activity = hook !== "gateway_start" && hook !== "gateway_stop";
            if (hook === "gateway_stop") {
                // Independent leave requests share the existing shutdown deadline.
                return deliver({ payload, nativeAgentId, activity, presenceAttempt,
                    expires: Date.now() + STOP_DELIVERY_BUDGET_MS, bytes: 0 });
            }
            if (stopping || (activity && cooling())) {
                discard();
                return;
            }
            const instanceId = nativeAgentId
                ? credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ?? runtimeInstanceId
                : undefined;
            // Reserve room for the runtime ID field (including a generated UUID)
            // and a fully escaped preview before accepting a pending consent check.
            const bytes = Buffer.byteLength(JSON.stringify(payload)) +
                (nativeAgentId ? Buffer.byteLength(JSON.stringify(instanceId ?? "")) + 64 : 0) +
                (preview ? PREVIEW_RESERVE : 0);
            if (bytes > MAX_EVENT_BYTES) {
                discard();
                return;
            }
            const now = Date.now();
            while (pending[0] && pending[0].expires <= now)
                removePending(0);
            // Under pressure collapse only equivalent consecutive activity, never
            // distinct tool phases, Agents, run boundaries or final previews.
            const last = pending.at(-1)?.payload;
            if (last && replaceable(hook) && (depth() >= MAX_EVENTS / 2 || reserved >= MAX_EVENT_BYTES / 2) &&
                last.hook === hook && last.nativeAgentId === payload.nativeAgentId &&
                last.classroomAgentId === payload.classroomAgentId &&
                JSON.stringify(last.data) === JSON.stringify(payload.data)) {
                removePending(pending.length - 1);
            }
            while (depth() >= MAX_EVENTS || reserved + bytes > MAX_EVENT_BYTES) {
                let i = pending.findIndex(entry => replaceable(entry.payload.hook));
                if (i < 0 && !replaceable(hook))
                    i = pending.findIndex(entry => entry.activity);
                if (i < 0) {
                    discard();
                    return;
                }
                removePending(i);
            }
            const item = { payload, nativeAgentId, preview, presenceAttempt, activity,
                bytes, expires: now + EVENT_TTL_MS };
            // gateway_start awaits completion. Ordinary hooks never wait for the network.
            const done = activity ? undefined : new Promise((resolve) => {
                item.finish = resolve;
            });
            pending.push(item);
            reserved += bytes;
            drain ??= Promise.resolve().then(drainEvents);
            return done;
        };
        const nextBridgeEventId = () => {
            bridgeSequence += 1;
            return `openclaw:${eventSourceId}:${bridgeSequence}`;
        };
        // v1 envelope: no session, run, port or tool name fields.
        const emitStatic = (hook, context, data, forcedClassroomAgentId, options = {}) => {
            const classroomAgentId = forcedClassroomAgentId ?? resolveClassroomAgentId(context);
            if (!classroomAgentId)
                return;
            if (context.sessionKey) {
                rememberBounded(sessionClassroomAgentMap, context.sessionKey, classroomAgentId, MAX_SESSION_ROUTES);
            }
            // Static mode has no per-Agent consent check, so it never sends previews.
            return enqueue({
                bridgeVersion: 1,
                kind: "openclaw.hook",
                bridgeEventId: nextBridgeEventId(),
                hook,
                classroomAgentId,
                observedAt: options.observedAt ?? new Date().toISOString(),
                ...(context.agentId ? { nativeAgentId: context.agentId } : {}),
                data: allowedData(hook, { ...data, messageContent: undefined }),
            });
        };
        // v2 envelope: identity fields for binding resolution plus allowed data.
        const emitServerResolved = (hook, context, data, forcedNativeAgentId, options = {}) => {
            const nativeAgentId = resolveNativeAgentId(context, forcedNativeAgentId);
            if (!nativeAgentId)
                return;
            return enqueue({
                bridgeVersion: 2,
                kind: "openclaw.hook",
                bridgeEventId: nextBridgeEventId(),
                provider: PROVIDER,
                nativeAgentId,
                adapterVersion: BRIDGE_ADAPTER_VERSION,
                hook,
                observedAt: options.observedAt ?? new Date().toISOString(),
                data: allowedData(hook, data),
            }, nativeAgentId, hook === "agent_end" ? options.preview : undefined);
        };
        const emit = (hook, context, data, forcedIdentity, options) => identityMode === "server"
            ? emitServerResolved(hook, context, data, forcedIdentity, options)
            : emitStatic(hook, context, data, forcedIdentity, options);
        const configuredClassroomAgents = () => [...new Set([defaultAgentId, ...Object.values(agentMap)].filter(Boolean))];
        const configuredNativeAgents = () => [
            ...new Set([
                ...Object.keys(agentMap),
                ...[...credentials.keys()].flatMap((key) => {
                    const nativeAgentId = nativeAgentIdFromCredentialKey(key);
                    return nativeAgentId ? [nativeAgentId] : [];
                }),
                ...seenNativeAgentIds,
            ]),
        ];
        const runs = new Map();
        const runKey = (context, runId) => `${nativeAgentFor(context) ?? ""}\u0000${runId}`;
        const dropRun = (run) => {
            if (run.timer)
                clearTimeout(run.timer);
            runs.delete(run.key);
        };
        const trackRun = (context) => {
            if (!context.runId)
                return undefined;
            const now = Date.now();
            for (const run of runs.values()) {
                if (now - run.touchedAt > RUN_TTL_MS)
                    dropRun(run);
            }
            const key = runKey(context, context.runId);
            let run = runs.get(key);
            if (!run) {
                run = {
                    key,
                    context: {
                        ...(context.agentId ? { agentId: context.agentId } : {}),
                        ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
                        runId: context.runId,
                    },
                    started: false,
                    modelCalls: 0,
                    tools: 0,
                    failed: false,
                    touchedAt: now,
                };
                runs.set(key, run);
                while (runs.size > MAX_TRACKED_RUNS) {
                    const oldest = runs.values().next();
                    if (oldest.done)
                        break;
                    dropRun(oldest.value);
                }
            }
            run.touchedAt = now;
            if (run.timer) {
                clearTimeout(run.timer);
                run.timer = undefined;
            }
            return run;
        };
        const existingRun = (context) => context.runId ? runs.get(runKey(context, context.runId)) : undefined;
        const startRun = (run) => {
            if (run.started)
                return;
            run.started = true;
            void emit("before_agent_run", run.context, {});
        };
        const settleRun = (run) => {
            if (!run.started || run.modelCalls > 0 || run.tools > 0)
                return;
            if (run.timer)
                clearTimeout(run.timer);
            run.timer = setTimeout(() => {
                if (runs.get(run.key) !== run)
                    return;
                dropRun(run);
                void emit("agent_end", run.context, {
                    success: !run.failed,
                    ...(run.failed ? { error: "agent_failed" } : {}),
                });
            }, run.failed ? RUN_SETTLE_AFTER_ERROR_MS : RUN_SETTLE_MS);
            run.timer.unref?.();
        };
        // Runs only when previews are on: checks consent first, and only then
        // reads the final assistant text of this run. The message array stays in
        // this call; only the screened, shortened string is passed on.
        const previewFor = async (messages, context, observedAt) => {
            if (!shareAssistantMessages || identityMode !== "server" || !endpoints) {
                return undefined;
            }
            const nativeAgentId = nativeAgentFor(context);
            if (!nativeAgentId)
                return undefined;
            const key = credentialKey(nativeAgentId);
            const token = credentials.get(key);
            const instanceId = credentialRuntimeInstanceIds.get(key);
            if (!token || !instanceId)
                return undefined;
            const allowed = await canPreview({
                bridgeVersion: 2,
                provider: PROVIDER,
                nativeAgentId,
                runtimeInstanceId: instanceId,
                observedAt,
            }, token);
            if (!allowed || !accepting || credentials.get(key) !== token)
                return undefined;
            return replyPreview(messages);
        };
        api.registerCli(({ program, config: openClawConfig }) => {
            const kirara = program
                .command("kirara")
                .description("Kirara enrollment commands");
            // Read-only: never writes config and never restarts anything.
            kirara
                .command("status")
                .description("Show non-secret per-Agent credential and Gateway activation status")
                .option("--json", "Print machine-readable redacted JSON")
                .action((options) => {
                const currentEntry = openClawConfig.plugins?.entries?.[PLUGIN_ID];
                const currentConfig = {
                    ...(currentEntry?.config ?? {}),
                };
                const configuredAgentIds = configuredAgentList(openClawConfig).map((agent) => agent.id);
                printCredentialStatus(credentialStatusSnapshot(currentConfig, configuredAgentIds, legacyMigrationPlan(currentConfig, pluginEntry(openClawConfig, LEGACY_PLUGIN_ID)).summary, conversationAccessGranted(openClawConfig)), options.json === true);
            });
            kirara
                .command("migrate")
                .description(`Import the pairing of the old ${LEGACY_PLUGIN_ID} plugin or a beta.2 single credential without a new pairing code`)
                .option("--dry-run", "Only show a redacted summary of what would change")
                .option("--force", "Run again after an earlier migration (never replaces a pairing)")
                .option("--json", "Print machine-readable redacted JSON")
                .action(async (options) => {
                const currentConfig = {
                    ...(openClawConfig.plugins?.entries?.[PLUGIN_ID]?.config ?? {}),
                };
                const dryRun = options.dryRun === true;
                const force = options.force === true;
                const singleCredentialPending = isScopedToken(currentConfig.token?.trim());
                let summary = legacyMigrationPlan(currentConfig, pluginEntry(openClawConfig, LEGACY_PLUGIN_ID), force).summary;
                let changed = false;
                let singleCredential = singleCredentialPending ? "pending" : "none";
                if (!dryRun) {
                    const imported = await persistLegacyMigration({ force });
                    summary = imported.summary;
                    changed = imported.changed;
                    if (legacyScopedToken) {
                        const mapped = await migrateLegacyScopedCredential();
                        singleCredential = mapped ? "migrated" : "unmapped";
                        changed ||= mapped;
                    }
                }
                const next = changed
                    ? `Run: ${GATEWAY_APPLY_COMMAND}`
                    : summary.migration === "available"
                        ? "Run without --dry-run to import the old pairing."
                        : singleCredential === "pending"
                            ? "Run without --dry-run to map the beta.2 credential to its Agent."
                            : singleCredential === "unmapped"
                                ? "The beta.2 credential did not match a configured Agent; it was kept unused. Pair with a new code instead."
                                : summary.migration === "skipped_new_paired"
                                    ? "This plugin already has its own pairing; the old one was left unused."
                                    : summary.migration === "skipped"
                                        ? "The old pairing was set aside earlier; use --force to import it."
                                        : summary.migration === "migrated"
                                            ? "Already imported earlier; nothing changed."
                                            : "No usable old pairing found; pair with a new code if needed.";
                const result = {
                    ok: true,
                    dryRun,
                    legacyPlugin: summary,
                    singleCredential,
                    configuration: changed ? "written" : "unchanged",
                    ...(changed
                        ? { gatewayActivation: "restart_required", restart: RESTART_NOTICE }
                        : {}),
                    next,
                    ...(summary.enabled ? { warning: LEGACY_PLUGIN_WARNING } : {}),
                    secretsRedacted: true,
                };
                if (options.json === true) {
                    writeCliLine(JSON.stringify(result, null, 2));
                    return;
                }
                writeCliLine(`Old plugin ${summary.pluginId}: ${summary.present ? (summary.enabled ? "enabled" : "disabled") : "not configured"}`);
                writeCliLine(`Migration: ${dryRun && summary.migration === "available" ? "available (dry run)" : summary.migration}` +
                    (summary.agents.length ? ` (Agents: ${summary.agents.join(", ")})` : ""));
                if (summary.changes) {
                    writeCliLine(`${dryRun ? "Would add" : "Added"}: ${summary.changes.credentialsAdded} credential(s)` +
                        (summary.changes.settingsAdded.length
                            ? `; settings: ${summary.changes.settingsAdded.join(", ")}`
                            : ""));
                    if (summary.changes.settingsKept.length) {
                        writeCliLine(`Kept as configured (not overwritten): ${summary.changes.settingsKept.join(", ")}`);
                    }
                    writeCliLine(`Old plugin entry: unchanged`);
                }
                if (singleCredential !== "none") {
                    writeCliLine(`beta.2 single credential: ${singleCredential}`);
                }
                for (const rewrite of summary.endpointRewrites) {
                    writeCliLine(`Endpoint host (${rewrite.field}): ${rewrite.from} -> ${rewrite.to}`);
                }
                if (changed) {
                    writeCliLine(`Why restart: ${RESTART_NOTICE.reason}`);
                    writeCliLine(`Effect: ${RESTART_NOTICE.impact}`);
                }
                writeCliLine(next);
                if (summary.enabled)
                    writeCliLine(`Warning: ${LEGACY_PLUGIN_WARNING}`);
                writeCliLine("Secrets: redacted");
            });
            kirara
                .command("apply")
                .description("Restart the Gateway once, verify RPC readiness, and record a non-secret activation result")
                .option("--dry-run", "Only explain the restart; do not run it")
                .option("--json", "Print machine-readable redacted JSON")
                .action(async (options) => {
                if (options.dryRun === true) {
                    const plan = {
                        ok: true,
                        dryRun: true,
                        restart: RESTART_NOTICE,
                        command: GATEWAY_RESTART_COMMAND,
                        secretsRedacted: true,
                    };
                    if (options.json === true) {
                        writeCliLine(JSON.stringify(plan, null, 2));
                        return;
                    }
                    writeCliLine(`Why restart: ${RESTART_NOTICE.reason}`);
                    writeCliLine(`Effect: ${RESTART_NOTICE.impact}`);
                    writeCliLine(`To restart now, run: ${GATEWAY_APPLY_COMMAND}`);
                    return;
                }
                if (options.json !== true) {
                    writeCliLine(`Restarting the Gateway once. ${RESTART_NOTICE.impact}`);
                }
                const result = await runGatewayApply();
                if (options.json === true) {
                    writeCliLine(JSON.stringify(result, null, 2));
                    return;
                }
                if (result.ok) {
                    writeCliLine("Configuration: written");
                    writeCliLine("Gateway: applied");
                    writeCliLine("Gateway RPC readiness: verified");
                    writeCliLine("Secrets: redacted");
                    return;
                }
                writeCliLine("Configuration: written");
                writeCliLine("Gateway: restart_failed");
                const failure = result.failure ?? {
                    stage: "readiness_probe",
                    code: "unavailable",
                };
                writeCliLine(`Failure: ${failure.stage}/${failure.code}`);
                writeCliLine(`Retry: ${result.retryCommand}`);
                writeCliLine(`Fallback: ${result.fallbackCommand}`);
                writeCliLine("Secrets: redacted");
            });
            kirara
                .command("pair")
                .description("Pair one local OpenClaw Agent with a parent enrollment")
                .argument("<pairing-code>", "One-time code shown by Kirara")
                .requiredOption("--agent <native-agent-id>", "OpenClaw Agent ID")
                .option("--display-name <name>", "Suggested public display name")
                .option("--role <role>", "Suggested public role")
                .option("--character-variant <variant>", "Optional suggestion: boy, girl, or genderless")
                .option("--color <hex>", "Optional #RRGGBB color suggestion")
                .option("--capabilities <csv>", "Optional comma-separated public capability tags")
                .action(async (pairingCode, options) => {
                const nativeAgentId = String(options.agent ?? "").trim();
                if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(nativeAgentId)) {
                    throw new Error("OpenClaw Agent ID format is invalid");
                }
                if (!endpoints) {
                    throw new Error(`Kirara endpoint rejected: ${ENDPOINT_PROBLEM_TEXT[endpointProblem ?? "invalid_url"]}`);
                }
                const site = endpoints;
                const configuredAgent = configuredAgentList(openClawConfig).find((agent) => agent.id === nativeAgentId);
                if (!configuredAgent) {
                    throw new Error(`OpenClaw Agent does not exist in this config: ${nativeAgentId}`);
                }
                const characterVariant = options.characterVariant
                    ? String(options.characterVariant).trim()
                    : undefined;
                if (characterVariant &&
                    !["boy", "girl", "genderless"].includes(characterVariant)) {
                    throw new Error("character-variant must be boy, girl, or genderless");
                }
                const capabilities = options.capabilities
                    ? String(options.capabilities)
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean)
                    : undefined;
                const displayName = String(options.displayName ?? "").trim() ||
                    String(configuredAgent.name ?? "").trim() ||
                    nativeAgentId;
                const role = String(options.role ?? "").trim() || undefined;
                const color = String(options.color ?? "").trim() || undefined;
                const profileDraft = {
                    displayName,
                    ...(role ? { role } : {}),
                    ...(characterVariant ? { characterVariant } : {}),
                    ...(color ? { color } : {}),
                    ...(capabilities?.length ? { capabilities } : {}),
                };
                const instanceId = credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
                    (await getRuntimeInstanceId());
                // Say where the pairing goes and which fields it carries before sending.
                process.stderr.write(`Pairing with ${site.origin}: sends the one-time code, provider, Agent ID, runtime instance ID, plugin version and profile draft (${Object.keys(profileDraft).join(", ")}).\n`);
                const response = await postTo(site.pairing, {
                    schemaVersion: 1,
                    pairingCode,
                    discovery: {
                        schemaVersion: 1,
                        provider: "openclaw",
                        nativeAgentId,
                        runtimeInstanceId: instanceId,
                        adapterVersion: `plugin-${PLUGIN_VERSION}`,
                        profileDraft,
                    },
                });
                const pairing = typeof response.pairing === "object" && response.pairing !== null
                    ? response.pairing
                    : {};
                const credential = typeof pairing.credential === "object" &&
                    pairing.credential !== null
                    ? pairing.credential
                    : {};
                const issuedToken = typeof credential.token === "string"
                    ? credential.token.trim()
                    : "";
                if (!SCOPED_TOKEN_RE.test(issuedToken)) {
                    throw new Error("Kirara pairing response did not include a valid runtime credential");
                }
                if (pairing.provider !== PROVIDER ||
                    pairing.nativeAgentId !== nativeAgentId ||
                    (pairing.runtimeInstanceId !== undefined &&
                        pairing.runtimeInstanceId !== instanceId)) {
                    throw new Error("Kirara pairing response identity did not match the requested Agent");
                }
                await persistCredential(nativeAgentId, issuedToken, instanceId, site.origin, {
                    reason: "Kirara runtime credential updated",
                });
                writeCliLine(JSON.stringify({
                    ok: response.ok === true,
                    enrollmentId: pairing.enrollmentId,
                    status: pairing.status,
                    provider: pairing.provider,
                    nativeAgentId: pairing.nativeAgentId,
                    site: site.origin,
                    credentialStored: true,
                    configuration: "written",
                    gatewayActivation: "restart_required",
                    restart: RESTART_NOTICE,
                    applyCommand: GATEWAY_APPLY_COMMAND,
                    fallbackRestartCommand: GATEWAY_RESTART_COMMAND,
                    next: "Run the apply command when convenient, then return to Kirara and confirm the Agent profile.",
                    secretsRedacted: true,
                }, null, 2));
            });
            kirara
                .command("unpair")
                .description("Remove one local Agent credential without affecting other Agents")
                .requiredOption("--agent <native-agent-id>", "OpenClaw Agent ID")
                .action(async (options) => {
                const nativeAgentId = String(options.agent ?? "").trim();
                if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(nativeAgentId)) {
                    throw new Error("OpenClaw Agent ID format is invalid");
                }
                const key = credentialKey(nativeAgentId);
                let credentialRemoved = false;
                const nextGatewayActivation = {
                    state: "restart_required",
                    reason: "credential_removed",
                    updatedAt: new Date().toISOString(),
                };
                currentGatewayActivation = nextGatewayActivation.state;
                await api.runtime.config.mutateConfigFile({
                    afterWrite: {
                        mode: "none",
                        reason: "Kirara runtime credential removed",
                    },
                    mutate: (draft) => {
                        const entries = draft.plugins?.entries;
                        if (!entries)
                            return;
                        const currentEntry = entries[PLUGIN_ID];
                        if (!currentEntry?.config)
                            return;
                        const currentConfig = {
                            ...currentEntry.config,
                        };
                        const nextCredentials = {
                            ...(currentConfig.credentials ?? {}),
                        };
                        credentialRemoved = key in nextCredentials;
                        delete nextCredentials[key];
                        const nextRuntimeInstanceIds = {
                            ...currentConfig.credentialRuntimeInstanceIds,
                        };
                        delete nextRuntimeInstanceIds[key];
                        const nextOrigins = { ...currentConfig.credentialOrigins };
                        delete nextOrigins[key];
                        // After a local unpair only --force may import the old pairing.
                        const legacyMigration = currentConfig.legacyMigration ??
                            (pluginEntry(draft, LEGACY_PLUGIN_ID)
                                ? {
                                    source: LEGACY_PLUGIN_ID,
                                    status: "unpaired",
                                    migratedAt: new Date().toISOString(),
                                    agents: 0,
                                }
                                : undefined);
                        entries[PLUGIN_ID] = {
                            ...currentEntry,
                            config: {
                                ...currentConfig,
                                ...(legacyMigration ? { legacyMigration } : {}),
                                credentials: nextCredentials,
                                credentialRuntimeInstanceIds: nextRuntimeInstanceIds,
                                ...(currentConfig.credentialOrigins
                                    ? { credentialOrigins: nextOrigins }
                                    : {}),
                                gatewayActivation: nextGatewayActivation,
                            },
                        };
                    },
                });
                cancelFor(nativeAgentId);
                credentials.delete(key);
                credentialRuntimeInstanceIds.delete(key);
                credentialOrigins.delete(key);
                writeCliLine(JSON.stringify({
                    ok: true,
                    provider: PROVIDER,
                    nativeAgentId,
                    credentialRemoved,
                    configuration: "written",
                    gatewayActivation: "restart_required",
                    restart: RESTART_NOTICE,
                    applyCommand: GATEWAY_APPLY_COMMAND,
                    fallbackRestartCommand: GATEWAY_RESTART_COMMAND,
                    next: "Run the apply command when convenient. This removes only the local credential; to revoke the Agent on Kirara, archive or delete it on the website.",
                    secretsRedacted: true,
                }, null, 2));
            });
        }, { commands: ["kirara"] });
        api.on("gateway_start", async () => {
            accepting = true;
            stopping = false;
            consecutiveFailures = 0;
            pausedUntil = 0;
            clearPresenceRetries();
            if (legacyPluginEnabled)
                api.logger.warn(LEGACY_PLUGIN_WARNING);
            if (startupLegacyPlan.state === "available")
                api.logger.info(LEGACY_IMPORT_HINT);
            if (legacyScopedToken && identityMode === "server") {
                api.logger.warn("Kirara has a beta.2 single credential that is not mapped to an Agent yet. Run: openclaw kirara migrate");
            }
            if (previewOptIn && !previewHostAccess) {
                api.logger.info("Kirara reply previews are on locally, but plugins.entries.kirara.hooks.allowConversationAccess is not true; only status events are sent.");
            }
            try {
                await recordGatewayStart();
            }
            catch {
                api.logger.warn("Kirara could not record the Gateway activation state.");
            }
            const identities = identityMode === "server"
                ? configuredNativeAgents()
                : configuredClassroomAgents();
            for (const identity of identities) {
                await emit("gateway_start", {}, {}, identity);
            }
        });
        api.on("model_call_started", (event, ctx) => {
            const run = trackRun(routed(ctx, { runId: event.runId, sessionKey: event.sessionKey }));
            if (!run)
                return;
            run.modelCalls += 1;
            startRun(run);
        });
        api.on("model_call_ended", (event, ctx) => {
            const run = existingRun(routed(ctx, { runId: event.runId, sessionKey: event.sessionKey }));
            if (!run)
                return;
            run.modelCalls = Math.max(0, run.modelCalls - 1);
            run.failed = event.outcome === "error";
            run.touchedAt = Date.now();
            settleRun(run);
        });
        api.on("before_tool_call", (event, ctx) => {
            const context = routed(ctx, { runId: event.runId ?? ctx.runId });
            const run = trackRun(context);
            if (run) {
                run.tools += 1;
                startRun(run);
            }
            void emit("before_tool_call", run?.context ?? context, {
                toolCategory: toolCategory(event.toolName),
            });
        });
        api.on("after_tool_call", (event, ctx) => {
            const context = routed(ctx, { runId: event.runId ?? ctx.runId });
            const run = existingRun(context);
            void emit("after_tool_call", run?.context ?? context, {
                toolCategory: toolCategory(event.toolName),
                ...(event.error ? { error: "tool_failed" } : {}),
            });
            if (run) {
                run.tools = Math.max(0, run.tools - 1);
                run.touchedAt = Date.now();
                settleRun(run);
            }
        });
        // Registered only after the local opt-in, so new installs never ask the
        // host for conversation content. The host still blocks it unless the
        // operator also sets plugins.entries.kirara.hooks.allowConversationAccess.
        if (previewOptIn) {
            api.on("agent_end", async (event, ctx) => {
                const context = routed(ctx, { runId: event.runId ?? ctx.runId });
                const run = existingRun(context);
                if (run)
                    dropRun(run);
                const success = event.success === true;
                const observedAt = new Date().toISOString();
                // Limit concurrent consent requests retaining references to host messages.
                let preview;
                if (success && accepting && !stopping && !cooling() && previewChecks < MAX_PREVIEW_CHECKS &&
                    depth() < MAX_EVENTS && reserved + PREVIEW_RESERVE <= MAX_EVENT_BYTES) {
                    previewChecks++;
                    preview = previewFor(event.messages, run?.context ?? context, observedAt)
                        .catch(() => undefined)
                        .finally(() => { previewChecks--; });
                }
                void emit("agent_end", run?.context ?? context, { success, ...(success ? {} : { error: "agent_failed" }) }, undefined, { observedAt, ...(preview ? { preview } : {}) });
                await preview;
            });
        }
        api.on("message_sending", (_event, ctx) => {
            // Message hooks may omit agentId. Skipping an unresolvable hook keeps
            // one Agent's delivery state from being assigned to another Agent.
            const context = routed(ctx);
            if (!hasRoutableAgentIdentity(context))
                return;
            void emit("message_sending", context, {});
        });
        api.on("message_sent", (event, ctx) => {
            const context = routed(ctx, { sessionKey: event.sessionKey });
            if (!hasRoutableAgentIdentity(context))
                return;
            void emit("message_sent", context, {
                success: event.success === true,
                ...(event.success === true ? {} : { error: "message_failed" }),
            });
        });
        api.on("gateway_stop", async () => {
            stopping = true;
            clearPresenceRetries();
            for (const run of [...runs.values()])
                dropRun(run);
            const identities = identityMode === "server"
                ? configuredNativeAgents()
                : configuredClassroomAgents();
            // Leave events are sent together and the wait is bounded, so a slow
            // or unreachable site cannot hold up the host shutdown.
            const leaving = identities.map((identity) => emit("gateway_stop", {}, {}, identity));
            let budget;
            await Promise.race([
                Promise.all([...leaving, drain]),
                new Promise((resolve) => {
                    budget = setTimeout(resolve, STOP_DELIVERY_BUDGET_MS);
                    budget.unref?.();
                }),
            ]);
            clearTimeout(budget);
            accepting = false;
            cancelFor();
        });
    },
};
export default plugin;
//# sourceMappingURL=index.js.map