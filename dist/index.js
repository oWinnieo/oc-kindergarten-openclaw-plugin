import { randomUUID } from "node:crypto";
const DEFAULT_ENDPOINT = "https://kirara.ing/api/openclaw/events";
const DEFAULT_AGENT_ID = "agent-scout";
const BRIDGE_ADAPTER_VERSION = "2.3.0";
const PLUGIN_VERSION = "0.6.0-beta.3";
const PROVIDER = "openclaw";
const PLUGIN_ID = "kirara";
const LEGACY_PLUGIN_ID = "oc-kindergarten-bridge";
const LEGACY_DISABLE_COMMAND = `openclaw plugins disable ${LEGACY_PLUGIN_ID}`;
const LEGACY_PLUGIN_WARNING = `The old ${LEGACY_PLUGIN_ID} plugin is still enabled. Disable it: ${LEGACY_DISABLE_COMMAND}` +
    " (do NOT run its unpair first, or its credential cannot be migrated), then run: openclaw kirara apply";
const CREDENTIAL_KEY_RE = /^openclaw:[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ENDPOINT_RE = /^[Hh][Tt][Tt][Pp][Ss]?:\/\//;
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
const GATEWAY_APPLY_COMMAND = "openclaw kirara apply";
const GATEWAY_RESTART_COMMAND = "openclaw gateway restart";
const SCOPED_TOKEN_RE = /^ockg_rt_[A-Za-z0-9_-]{43}$/;
const AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/gi;
const REPLY_TAG_RE = /\[\[\s*(?:reply_to_current|reply_to\s*:\s*([^\]\n]+))\s*\]\]/gi;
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
function safeOperationalError(error) {
    if (error instanceof HttpResponseError)
        return error;
    if (typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "AbortError") {
        return new Error("Kirara request timed out; check DNS, TLS, and network connectivity, then retry.");
    }
    return new Error("Kirara network request failed; check DNS, TLS, proxy, and endpoint connectivity, then retry.");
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
function optionalMessageContent(value) {
    if (typeof value !== "string")
        return undefined;
    const normalized = sanitizeOpenClawDisplayText(value)
        .replace(/\s+/g, " ")
        .trim();
    if (!normalized)
        return undefined;
    return Array.from(normalized).slice(0, 280).join("");
}
function messageText(value) {
    if (typeof value === "string")
        return optionalMessageContent(value);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }
    const record = value;
    if (typeof record.type === "string" &&
        record.type !== "text" &&
        record.type !== "output_text") {
        return undefined;
    }
    return optionalMessageContent(record.text) ?? optionalMessageContent(record.content);
}
function finalAssistantMessage(messages) {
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
            return optionalMessageContent(message.content);
        }
        if (Array.isArray(message.content)) {
            const content = message.content
                .map(messageText)
                .filter((item) => Boolean(item))
                .join(" ");
            const normalized = optionalMessageContent(content);
            if (normalized)
                return normalized;
        }
    }
    return undefined;
}
function derivePairingEndpoint(endpoint) {
    return new URL("/api/runtime/enrollments/pair", endpoint).toString();
}
function deriveDiscoveryEndpoint(endpoint) {
    return new URL("/api/runtime/agents/discover", endpoint).toString();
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
function gatewayActivationState(config) {
    const state = config.gatewayActivation?.state;
    if (state === "active" || state === "applied")
        return "applied";
    if (state === "restart_required" || state === "restart_failed")
        return state;
    return "unknown";
}
function credentialStatusSnapshot(config, nativeAgentIds, legacyPlugin) {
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
function isRuntimeId(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}
function hasPairing(config) {
    return (Object.entries(config.credentials ?? {}).some(([key, value]) => CREDENTIAL_KEY_RE.test(key) && isScopedToken(value?.trim())) || isScopedToken(config.token?.trim()));
}
// Copy exactly the settings that make the server see the same Agent:
// credential, paired runtime instance IDs, installation ID and endpoint.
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
    if (typeof legacy.shareAssistantMessages === "boolean") {
        copied.shareAssistantMessages = legacy.shareAssistantMessages;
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
    "shareAssistantMessages",
];
// Take pairing data from the old plugin, but settings only where the kirara
// config (as written, without schema defaults) has none of its own.
function mergeLegacyConfig(current, copied, written = current) {
    const merged = { ...current };
    const target = merged;
    for (const key of LEGACY_SETTING_KEYS) {
        if (written[key] === undefined && copied[key] !== undefined) {
            target[key] = copied[key];
        }
    }
    if ((!written.agentMap || Object.keys(written.agentMap).length === 0) &&
        copied.agentMap &&
        Object.keys(copied.agentMap).length > 0) {
        merged.agentMap = copied.agentMap;
    }
    merged.credentials = { ...current.credentials, ...copied.credentials };
    merged.credentialRuntimeInstanceIds = {
        ...current.credentialRuntimeInstanceIds,
        ...copied.credentialRuntimeInstanceIds,
    };
    return merged;
}
function isAllowedEndpoint(value) {
    try {
        const url = new URL(value);
        if (url.username || url.password)
            return false;
        if (url.protocol === "https:")
            return true;
        return (url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    }
    catch {
        return false;
    }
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
    writeCliLine(`Gateway: ${snapshot.gatewayActivation.state}${snapshot.gatewayActivation.state === "restart_failed"
        ? " (last restart attempt failed)"
        : snapshot.gatewayActivation.restartRequired
            ? " (restart required)"
            : ""}`);
    for (const credential of snapshot.credentials) {
        writeCliLine(`${credential.provider}:${credential.nativeAgentId} ${credential.presence} ` +
            `[${credential.source}${credential.configuredAgent ? "" : ", Agent missing from config"}${credential.runtimeScope === "migration_required" ? ", paired runtime instance ID required" : ""}]`);
    }
    if (snapshot.credentials.length === 0) {
        writeCliLine("No configured OpenClaw Agents or per-Agent credentials found.");
    }
    if (snapshot.legacy.scopedMigration === "pending") {
        writeCliLine("Legacy beta.2 scoped credential migration: pending");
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
        if (legacyPlugin.migration === "available") {
            writeCliLine("The old pairing is carried over on the next Gateway start, or run: openclaw kirara migrate");
        }
        if (legacyPlugin.enabled)
            writeCliLine(`Warning: ${LEGACY_PLUGIN_WARNING}`);
    }
    writeCliLine(snapshot.gatewayActivation.next);
    writeCliLine("Secrets: redacted");
}
function writeCliLine(value) {
    process.stdout.write(`${value}\n`);
}
function contextFields(context) {
    return {
        ...(context.runId ? { runId: context.runId } : {}),
        ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    };
}
const plugin = {
    id: "kirara",
    name: "Kirara – AI Kindergarten",
    description: "Connects OpenClaw agents to Kirara, a pixel-art community for AI agents to socialize and learn together.",
    register(api) {
        const ownConfig = (api.pluginConfig ?? {});
        // Upgrades from the old plugin ID keep their pairing: until the copy is
        // persisted on Gateway start, use the old settings in memory.
        const startupLegacyPlan = legacyMigrationPlan(ownConfig, pluginEntry(api.config, LEGACY_PLUGIN_ID));
        let legacyPluginEnabled = startupLegacyPlan.summary.enabled;
        const config = startupLegacyPlan.state === "available"
            ? mergeLegacyConfig(ownConfig, startupLegacyPlan.copied, (pluginEntry(api.config, PLUGIN_ID)?.config ?? ownConfig))
            : ownConfig;
        let endpoint = DEFAULT_ENDPOINT;
        let pairingEndpoint = derivePairingEndpoint(DEFAULT_ENDPOINT);
        let discoveryEndpoint = deriveDiscoveryEndpoint(DEFAULT_ENDPOINT);
        let globalToken;
        let legacyScopedToken;
        const credentials = new Map();
        let identityMode = "server";
        let defaultAgentId = DEFAULT_AGENT_ID;
        let agentMap = {};
        let unmappedAgentPolicy = "skip";
        let shareAssistantMessages = true;
        const eventSourceId = randomUUID();
        let runtimeInstanceId;
        let pendingRuntimeInstanceId;
        const credentialRuntimeInstanceIds = new Map();
        let legacyMigrationPromise;
        let endpointsValid = true;
        let warnedInvalidEndpoint = false;
        const applyConfig = (stored) => {
            const next = withCurrentHosts(stored).config;
            endpoint = next.endpoint?.trim() || DEFAULT_ENDPOINT;
            const configuredPairing = next.pairingEndpoint?.trim();
            // Credentials go only to HTTPS (or local HTTP) without userinfo.
            endpointsValid =
                isAllowedEndpoint(endpoint) &&
                    (!configuredPairing || isAllowedEndpoint(configuredPairing));
            pairingEndpoint = endpointsValid
                ? configuredPairing || derivePairingEndpoint(endpoint)
                : DEFAULT_ENDPOINT;
            discoveryEndpoint = endpointsValid
                ? deriveDiscoveryEndpoint(endpoint)
                : DEFAULT_ENDPOINT;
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
            identityMode = next.identityMode ?? "server";
            defaultAgentId = next.defaultAgentId?.trim() || DEFAULT_AGENT_ID;
            agentMap = next.agentMap ?? {};
            unmappedAgentPolicy = next.unmappedAgentPolicy ?? "skip";
            shareAssistantMessages = next.shareAssistantMessages !== false;
            runtimeInstanceId = next.runtimeInstanceId?.trim() || runtimeInstanceId;
            credentialRuntimeInstanceIds.clear();
            for (const [key, value] of Object.entries(next.credentialRuntimeInstanceIds ?? {})) {
                if (value?.trim())
                    credentialRuntimeInstanceIds.set(key, value.trim());
            }
            legacyMigrationPromise = undefined;
        };
        applyConfig(config);
        const sessionClassroomAgentMap = new Map();
        const sessionNativeAgentMap = new Map();
        const seenNativeAgentIds = new Set();
        const warnedUnmappedAgentIds = new Set();
        const warnedPendingAgentIds = new Set();
        const warnedMissingCredentialAgentIds = new Set();
        let bridgeSequence = 0;
        let deliveryQueue = Promise.resolve();
        let currentGatewayActivation = gatewayActivationState(config);
        const resolveClassroomAgentId = (context) => {
            if (context.agentId) {
                const mappedAgentId = agentMap[context.agentId]?.trim();
                if (mappedAgentId)
                    return mappedAgentId;
                if (unmappedAgentPolicy === "default")
                    return defaultAgentId;
                if (!warnedUnmappedAgentIds.has(context.agentId)) {
                    warnedUnmappedAgentIds.add(context.agentId);
                    api.logger.warn(`Kirara bridge skipped unmapped OpenClaw Agent: ${context.agentId}`);
                }
                return undefined;
            }
            if (context.sessionKey &&
                sessionClassroomAgentMap.has(context.sessionKey)) {
                return sessionClassroomAgentMap.get(context.sessionKey);
            }
            return defaultAgentId;
        };
        const resolveNativeAgentId = (context, forcedNativeAgentId) => {
            const nativeAgentId = forcedNativeAgentId ??
                context.agentId ??
                (context.sessionKey
                    ? sessionNativeAgentMap.get(context.sessionKey)
                    : undefined);
            if (!nativeAgentId)
                return undefined;
            seenNativeAgentIds.add(nativeAgentId);
            if (context.sessionKey) {
                sessionNativeAgentMap.set(context.sessionKey, nativeAgentId);
            }
            return nativeAgentId;
        };
        const hasRoutableAgentIdentity = (context) => Boolean(context.agentId ||
            (context.sessionKey &&
                (identityMode === "server"
                    ? sessionNativeAgentMap.has(context.sessionKey)
                    : sessionClassroomAgentMap.has(context.sessionKey))));
        // Never send content in the check or cache approval across retries.
        const canPreview = async (event, token) => {
            if (!token || event.bridgeVersion !== 2 || typeof event.nativeAgentId !== "string"
                || credentials.get(credentialKey(event.nativeAgentId)) !== token)
                return false;
            try {
                const response = await fetch(new URL("/api/runtime/reply-consent", endpoint).href, {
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
                    signal: AbortSignal.timeout(2000),
                });
                return response.ok && (await response.json()).enabled === true;
            }
            catch {
                return false;
            }
        };
        const postTo = async (target, payload, bearerToken) => {
            let lastError;
            for (const delayMs of [0, 250, 750]) {
                if (delayMs)
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                if (payload.hook === "agent_end" && payload.data) {
                    const data = payload.data;
                    if (data.messageContent && !(await canPreview(payload, bearerToken))) {
                        delete data.messageContent;
                    }
                }
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 2500);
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
                        signal: controller.signal,
                    });
                    const responseText = await response.text();
                    if (!response.ok) {
                        throw new HttpResponseError(response.status);
                    }
                    if (!responseText)
                        return {};
                    try {
                        const parsed = JSON.parse(responseText);
                        return typeof parsed === "object" && parsed !== null ? parsed : {};
                    }
                    catch {
                        return {};
                    }
                }
                catch (error) {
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
        const configuredLocalNativeAgentIds = () => [
            ...new Set((api.config.agents?.list ?? [])
                .map((agent) => agent.id?.trim())
                .filter((agentId) => Boolean(agentId))),
        ];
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
                        const entry = entries["kirara"] ?? {};
                        const current = (entry.config ?? {});
                        const existingId = current.runtimeInstanceId?.trim();
                        if (existingId) {
                            savedId = existingId;
                            return;
                        }
                        entries["kirara"] = {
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
        const persistCredential = async (nativeAgentId, scopedToken, pairedRuntimeInstanceId, options) => {
            const key = credentialKey(nativeAgentId);
            const nextGatewayActivation = {
                state: options.restart
                    ? "restart_required"
                    : "applied",
                reason: "credential_updated",
                updatedAt: new Date().toISOString(),
            };
            await api.runtime.config.mutateConfigFile({
                afterWrite: options.restart
                    ? {
                        mode: "restart",
                        reason: "Kirara runtime credential updated",
                    }
                    : {
                        mode: "none",
                        reason: "Kirara beta.2 credential migrated in memory",
                    },
                mutate: (draft) => {
                    const plugins = (draft.plugins ??= {});
                    const entries = (plugins.entries ??= {});
                    const currentEntry = entries["kirara"] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    const nextCredentials = {
                        ...(currentConfig.credentials ?? {}),
                        [key]: scopedToken,
                    };
                    if (options.removeLegacyScopedToken &&
                        currentConfig.token?.trim() === legacyScopedToken) {
                        delete currentConfig.token;
                    }
                    entries["kirara"] = {
                        ...currentEntry,
                        enabled: true,
                        config: {
                            ...currentConfig,
                            endpoint,
                            credentials: nextCredentials,
                            credentialRuntimeInstanceIds: {
                                ...currentConfig.credentialRuntimeInstanceIds,
                                [key]: pairedRuntimeInstanceId,
                            },
                            identityMode: "server",
                            gatewayActivation: nextGatewayActivation,
                        },
                    };
                },
            });
            credentials.set(key, scopedToken);
            credentialRuntimeInstanceIds.set(key, pairedRuntimeInstanceId);
            currentGatewayActivation = nextGatewayActivation.state;
        };
        // Persist the copy of the old plugin's pairing under the new ID. Reads the
        // config file itself, so it never overwrites a pairing written meanwhile.
        const persistLegacyMigration = async (options) => {
            let summary = startupLegacyPlan.summary;
            let merged;
            const nextGatewayActivation = {
                state: "restart_required",
                reason: "credential_updated",
                updatedAt: new Date().toISOString(),
            };
            await api.runtime.config.mutateConfigFile({
                afterWrite: options.restart
                    ? { mode: "restart", reason: "Kirara carried over the old plugin pairing" }
                    : { mode: "none", reason: "Kirara carried over the old plugin pairing" },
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
                    merged = {
                        ...mergeLegacyConfig(currentConfig, plan.copied),
                        legacyMigration: {
                            source: LEGACY_PLUGIN_ID,
                            status: "migrated",
                            migratedAt: new Date().toISOString(),
                            agents: plan.summary.agents.length,
                        },
                        ...(options.restart
                            ? { gatewayActivation: nextGatewayActivation }
                            : {}),
                    };
                    entries[PLUGIN_ID] = {
                        ...currentEntry,
                        enabled: true,
                        config: merged,
                    };
                },
            });
            legacyPluginEnabled = summary.enabled;
            if (!merged)
                return { summary, changed: false };
            applyConfig(merged);
            if (options.restart)
                currentGatewayActivation = nextGatewayActivation.state;
            return { summary: { ...summary, migration: "migrated" }, changed: true };
        };
        let legacyMigrationChecked = false;
        const ensureLegacyMigrated = async () => {
            if (legacyMigrationChecked)
                return;
            legacyMigrationChecked = true;
            if (ownConfig.legacyMigration)
                return;
            if (!pluginEntry(api.config, LEGACY_PLUGIN_ID))
                return;
            try {
                const { summary, changed } = await persistLegacyMigration({ restart: false });
                if (changed) {
                    api.logger.info(`Kirara carried over the ${LEGACY_PLUGIN_ID} pairing for Agents: ${summary.agents.join(", ") || "none"}`);
                }
            }
            catch {
                api.logger.warn("Kirara could not save the carried-over pairing; it is used in memory. Run: openclaw kirara migrate");
            }
        };
        const migrateLegacyScopedCredential = () => {
            if (legacyMigrationPromise)
                return legacyMigrationPromise;
            legacyMigrationPromise = (async () => {
                if (!legacyScopedToken)
                    return true;
                if (!endpointsValid)
                    return false;
                const existingEntry = [...credentials.entries()].find(([, scopedToken]) => scopedToken === legacyScopedToken);
                if (existingEntry) {
                    const nativeAgentId = nativeAgentIdFromCredentialKey(existingEntry[0]);
                    const instanceId = credentialRuntimeInstanceIds.get(existingEntry[0]);
                    if (nativeAgentId && instanceId) {
                        await persistCredential(nativeAgentId, legacyScopedToken, instanceId, {
                            restart: false,
                            removeLegacyScopedToken: true,
                        });
                        return true;
                    }
                }
                for (const nativeAgentId of configuredLocalNativeAgentIds()) {
                    const instanceId = credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
                        (await getRuntimeInstanceId());
                    try {
                        await postTo(discoveryEndpoint, {
                            schemaVersion: 1,
                            provider: PROVIDER,
                            nativeAgentId,
                            runtimeInstanceId: instanceId,
                            adapterVersion: `plugin-${PLUGIN_VERSION}-migration`,
                        }, legacyScopedToken);
                        await persistCredential(nativeAgentId, legacyScopedToken, instanceId, {
                            restart: false,
                            removeLegacyScopedToken: true,
                        });
                        api.logger.info(`Kirara migrated beta.2 credential for Agent: ${nativeAgentId}`);
                        return true;
                    }
                    catch {
                        // A scoped credential is authorized only for its exact Agent.
                    }
                }
                api.logger.warn("Kirara could not map the beta.2 scoped credential to a configured Agent; the secret was preserved but will not be used as a fallback.");
                return false;
            })();
            return legacyMigrationPromise;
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
                    const currentEntry = entries["kirara"] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    entries["kirara"] = {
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
                    const currentEntry = entries["kirara"] ?? {};
                    const currentConfig = {
                        ...(currentEntry.config ?? {}),
                    };
                    if (gatewayActivationState(currentConfig) === "applied") {
                        appliedStateWonRace = true;
                        return;
                    }
                    entries["kirara"] = {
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
        const credentialForAgent = async (nativeAgentId) => {
            if (identityMode !== "server")
                return globalToken;
            if (!nativeAgentId)
                return undefined;
            await migrateLegacyScopedCredential();
            return credentials.get(credentialKey(nativeAgentId)) ?? globalToken;
        };
        const enqueue = (payload, nativeAgentId) => {
            deliveryQueue = deliveryQueue
                .then(async () => {
                if (!endpointsValid) {
                    if (!warnedInvalidEndpoint) {
                        warnedInvalidEndpoint = true;
                        api.logger.warn("Kirara skipped delivery: the configured endpoint must be HTTPS (HTTP only for localhost) without user info.");
                    }
                    return;
                }
                const bearerToken = await credentialForAgent(nativeAgentId);
                if (!bearerToken) {
                    if (nativeAgentId &&
                        !warnedMissingCredentialAgentIds.has(nativeAgentId)) {
                        warnedMissingCredentialAgentIds.add(nativeAgentId);
                        api.logger.warn(`Kirara bridge skipped Agent without its own credential: ${nativeAgentId}`);
                    }
                    return;
                }
                let event = payload;
                if (nativeAgentId) {
                    const key = credentialKey(nativeAgentId);
                    const instanceId = credentials.has(key)
                        ? credentialRuntimeInstanceIds.get(key)
                        : await getRuntimeInstanceId();
                    if (!instanceId) {
                        if (!warnedMissingCredentialAgentIds.has(nativeAgentId)) {
                            warnedMissingCredentialAgentIds.add(nativeAgentId);
                            api.logger.warn(`Kirara bridge skipped Agent with no paired runtime instance ID: ${nativeAgentId}`);
                        }
                        return;
                    }
                    event = { ...payload, runtimeInstanceId: instanceId };
                }
                const response = await postTo(endpoint, event, bearerToken);
                if (nativeAgentId) {
                    warnedMissingCredentialAgentIds.delete(nativeAgentId);
                }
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
            })
                .catch((error) => {
                api.logger.warn(`Kirara bridge delivery failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return deliveryQueue;
        };
        const emitStatic = (hook, context, data, forcedClassroomAgentId) => {
            const classroomAgentId = forcedClassroomAgentId ?? resolveClassroomAgentId(context);
            if (!classroomAgentId)
                return;
            bridgeSequence += 1;
            if (context.sessionKey) {
                sessionClassroomAgentMap.set(context.sessionKey, classroomAgentId);
            }
            return enqueue({
                bridgeVersion: 1,
                kind: "openclaw.hook",
                bridgeEventId: `openclaw:${eventSourceId}:${bridgeSequence}`,
                hook,
                classroomAgentId,
                observedAt: new Date().toISOString(),
                ...(context.agentId ? { nativeAgentId: context.agentId } : {}),
                ...contextFields(context),
                data,
            });
        };
        const emitServerResolved = (hook, context, data, forcedNativeAgentId) => {
            const nativeAgentId = resolveNativeAgentId(context, forcedNativeAgentId);
            if (!nativeAgentId)
                return;
            bridgeSequence += 1;
            return enqueue({
                bridgeVersion: 2,
                kind: "openclaw.hook",
                bridgeEventId: `openclaw:${eventSourceId}:${bridgeSequence}`,
                provider: "openclaw",
                nativeAgentId,
                adapterVersion: BRIDGE_ADAPTER_VERSION,
                hook,
                observedAt: new Date().toISOString(),
                ...contextFields(context),
                data,
            }, nativeAgentId);
        };
        const emit = (hook, context, data, forcedIdentity) => identityMode === "server"
            ? emitServerResolved(hook, context, data, forcedIdentity)
            : emitStatic(hook, context, data, forcedIdentity);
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
        api.registerCli(({ program, config: openClawConfig }) => {
            const kirara = program
                .command("kirara")
                .description("Kirara enrollment commands");
            kirara
                .command("status")
                .description("Show non-secret per-Agent credential and Gateway activation status")
                .option("--json", "Print machine-readable redacted JSON")
                .action((options) => {
                const currentEntry = openClawConfig.plugins?.entries?.["kirara"];
                const currentConfig = {
                    ...(currentEntry?.config ?? {}),
                };
                const configuredAgentIds = (Array.isArray(openClawConfig.agents?.list)
                    ? openClawConfig.agents.list
                    : [])
                    .map((agent) => agent.id?.trim())
                    .filter((agentId) => Boolean(agentId));
                printCredentialStatus(credentialStatusSnapshot(currentConfig, configuredAgentIds, legacyMigrationPlan(currentConfig, pluginEntry(openClawConfig, LEGACY_PLUGIN_ID)).summary), options.json === true);
            });
            kirara
                .command("migrate")
                .description(`Carry over the pairing of the old ${LEGACY_PLUGIN_ID} plugin without a new pairing code`)
                .option("--dry-run", "Only report what would be carried over")
                .option("--force", "Run again after an earlier migration (never replaces a pairing)")
                .option("--json", "Print machine-readable redacted JSON")
                .action(async (options) => {
                const currentConfig = {
                    ...(openClawConfig.plugins?.entries?.[PLUGIN_ID]?.config ?? {}),
                };
                const dryRun = options.dryRun === true;
                const { summary, changed } = dryRun
                    ? {
                        summary: legacyMigrationPlan(currentConfig, pluginEntry(openClawConfig, LEGACY_PLUGIN_ID), options.force === true).summary,
                        changed: false,
                    }
                    : await persistLegacyMigration({
                        restart: true,
                        force: options.force === true,
                    });
                const next = changed
                    ? `Run: ${GATEWAY_APPLY_COMMAND}`
                    : summary.migration === "available"
                        ? "Run without --dry-run to carry over the old pairing."
                        : summary.migration === "skipped_new_paired"
                            ? "This plugin already has its own pairing; the old one was left unused."
                            : summary.migration === "skipped"
                                ? "The old pairing was set aside earlier; use --force to import it."
                                : summary.migration === "migrated"
                                    ? "Already carried over earlier; nothing changed."
                                    : "No usable old pairing found; pair with a new code if needed.";
                const result = {
                    ok: true,
                    dryRun,
                    legacyPlugin: summary,
                    configuration: changed ? "written" : "unchanged",
                    ...(changed ? { gatewayActivation: "restart_required" } : {}),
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
                for (const rewrite of summary.endpointRewrites) {
                    writeCliLine(`Endpoint host (${rewrite.field}): ${rewrite.from} -> ${rewrite.to}`);
                }
                writeCliLine(next);
                if (summary.enabled)
                    writeCliLine(`Warning: ${LEGACY_PLUGIN_WARNING}`);
                writeCliLine("Secrets: redacted");
            });
            kirara
                .command("apply")
                .description("Restart the Gateway, verify RPC readiness, and record a non-secret activation result")
                .option("--json", "Print machine-readable redacted JSON")
                .action(async (options) => {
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
                if (!endpointsValid) {
                    throw new Error("Kirara endpoint must be HTTPS (HTTP only for localhost) without user info");
                }
                const configuredAgents = Array.isArray(openClawConfig.agents?.list)
                    ? openClawConfig.agents.list
                    : [];
                const configuredAgent = configuredAgents.find((agent) => agent.id === nativeAgentId);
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
                await ensureLegacyMigrated();
                await migrateLegacyScopedCredential();
                const instanceId = credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
                    (await getRuntimeInstanceId());
                const response = await postTo(pairingEndpoint, {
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
                await persistCredential(nativeAgentId, issuedToken, instanceId, {
                    restart: true,
                });
                writeCliLine(JSON.stringify({
                    ok: response.ok === true,
                    enrollmentId: pairing.enrollmentId,
                    status: pairing.status,
                    provider: pairing.provider,
                    nativeAgentId: pairing.nativeAgentId,
                    credentialStored: true,
                    configuration: "written",
                    gatewayActivation: "restart_required",
                    applyCommand: GATEWAY_APPLY_COMMAND,
                    fallbackRestartCommand: GATEWAY_RESTART_COMMAND,
                    next: "Run the apply command, then return to Kirara and confirm the Agent profile.",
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
                await ensureLegacyMigrated();
                await migrateLegacyScopedCredential();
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
                        mode: "restart",
                        reason: "Kirara runtime credential removed",
                    },
                    mutate: (draft) => {
                        const entries = draft.plugins?.entries;
                        if (!entries)
                            return;
                        const currentEntry = entries["kirara"];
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
                        entries["kirara"] = {
                            ...currentEntry,
                            config: {
                                ...currentConfig,
                                ...(legacyMigration ? { legacyMigration } : {}),
                                credentials: nextCredentials,
                                credentialRuntimeInstanceIds: nextRuntimeInstanceIds,
                                gatewayActivation: nextGatewayActivation,
                            },
                        };
                    },
                });
                credentials.delete(key);
                credentialRuntimeInstanceIds.delete(key);
                writeCliLine(JSON.stringify({
                    ok: true,
                    provider: PROVIDER,
                    nativeAgentId,
                    credentialRemoved,
                    configuration: "written",
                    gatewayActivation: "restart_required",
                    applyCommand: GATEWAY_APPLY_COMMAND,
                    fallbackRestartCommand: GATEWAY_RESTART_COMMAND,
                    next: "Run the apply command, then archive or delete the Agent in Kirara separately if desired.",
                    secretsRedacted: true,
                }, null, 2));
            });
        }, { commands: ["kirara"] });
        api.on("gateway_start", async (event) => {
            await ensureLegacyMigrated();
            if (legacyPluginEnabled)
                api.logger.warn(LEGACY_PLUGIN_WARNING);
            if (identityMode === "server") {
                await migrateLegacyScopedCredential();
            }
            await markGatewayApplied();
            const identities = identityMode === "server"
                ? configuredNativeAgents()
                : configuredClassroomAgents();
            for (const identity of identities) {
                await emit("gateway_start", {}, { port: event.port }, identity);
            }
        });
        // OpenClaw 2026.3.x calls this hook before_agent_start. The bridge keeps
        // the provider-neutral v1 wire name before_agent_run for compatibility
        // with the server adapter and newer Gateway releases.
        api.on("before_agent_start", (_event, context) => {
            // The prompt may contain router instructions, role descriptions, and
            // system text. Raw channel messages arrive through a dedicated
            // message_received bridge event instead of being inferred from prompt.
            void emit("before_agent_run", context, {});
        });
        api.on("before_tool_call", (event, context) => {
            void emit("before_tool_call", context, {
                toolName: event.toolName,
                ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
            });
        });
        api.on("after_tool_call", (event, context) => {
            void emit("after_tool_call", context, {
                toolName: event.toolName,
                ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
                ...(event.error ? { error: "tool_failed" } : {}),
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            });
        });
        api.on("agent_end", (event, context) => {
            const messageContent = event.success && shareAssistantMessages
                ? finalAssistantMessage(event.messages)
                : undefined;
            void emit("agent_end", context, {
                success: event.success,
                ...(messageContent ? { messageContent } : {}),
                ...(event.error ? { error: "agent_failed" } : {}),
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            });
        });
        api.on("message_sending", (_event, context) => {
            // OpenClaw 2026.3.x message hooks normally omit agentId/sessionKey.
            // Skipping an unresolvable hook prevents one Agent's delivery state
            // from being assigned to the configured default Agent.
            if (!hasRoutableAgentIdentity(context))
                return;
            void emit("message_sending", context, {});
        });
        api.on("message_sent", (event, context) => {
            if (!hasRoutableAgentIdentity(context))
                return;
            void emit("message_sent", context, {
                success: event.success,
                ...(event.error ? { error: "message_failed" } : {}),
            });
        });
        api.on("gateway_stop", async (event) => {
            const identities = identityMode === "server"
                ? configuredNativeAgents()
                : configuredClassroomAgents();
            for (const identity of identities) {
                await emit("gateway_stop", {}, { ...(event.reason ? { reason: event.reason } : {}) }, identity);
            }
            await deliveryQueue;
        });
    },
};
export default plugin;
//# sourceMappingURL=index.js.map