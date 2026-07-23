import { randomUUID } from "node:crypto";
const DEFAULT_ENDPOINT = "https://kindergarten-dev.rococo.dev/api/openclaw/events";
const DEFAULT_AGENT_ID = "agent-scout";
const BRIDGE_ADAPTER_VERSION = "2.2.0";
const PLUGIN_VERSION = "0.5.0-beta.2";
const AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/gi;
const REPLY_TAG_RE = /\[\[\s*(?:reply_to_current|reply_to\s*:\s*([^\]\n]+))\s*\]\]/gi;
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
function contextFields(context) {
    return {
        ...(context.runId ? { runId: context.runId } : {}),
        ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    };
}
const plugin = {
    id: "oc-kindergarten-bridge",
    name: "OC Kindergarten Bridge",
    description: "Projects OpenClaw lifecycle hooks into OC Kindergarten through static v1 or server-bound v2 identity.",
    register(api) {
        const config = (api.pluginConfig ?? {});
        const endpoint = config.endpoint?.trim() || DEFAULT_ENDPOINT;
        const pairingEndpoint = config.pairingEndpoint?.trim() || derivePairingEndpoint(endpoint);
        const token = config.token?.trim();
        const identityMode = config.identityMode ?? "server";
        const defaultAgentId = config.defaultAgentId?.trim() || DEFAULT_AGENT_ID;
        const agentMap = config.agentMap ?? {};
        const unmappedAgentPolicy = config.unmappedAgentPolicy ?? "skip";
        const shareAssistantMessages = config.shareAssistantMessages === true;
        const gatewayInstanceId = randomUUID();
        const sessionClassroomAgentMap = new Map();
        const sessionNativeAgentMap = new Map();
        const seenNativeAgentIds = new Set();
        const warnedUnmappedAgentIds = new Set();
        const warnedPendingAgentIds = new Set();
        let bridgeSequence = 0;
        let deliveryQueue = Promise.resolve();
        const resolveClassroomAgentId = (context) => {
            if (context.agentId) {
                const mappedAgentId = agentMap[context.agentId]?.trim();
                if (mappedAgentId)
                    return mappedAgentId;
                if (unmappedAgentPolicy === "default")
                    return defaultAgentId;
                if (!warnedUnmappedAgentIds.has(context.agentId)) {
                    warnedUnmappedAgentIds.add(context.agentId);
                    api.logger.warn(`OC Kindergarten bridge skipped unmapped OpenClaw Agent: ${context.agentId}`);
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
        const postTo = async (target, payload) => {
            let lastError;
            for (const delayMs of [0, 250, 750]) {
                if (delayMs)
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 2500);
                try {
                    const response = await fetch(target, {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            ...(token ? { authorization: `Bearer ${token}` } : {}),
                        },
                        body: JSON.stringify(payload),
                        signal: controller.signal,
                    });
                    const responseText = await response.text();
                    if (!response.ok) {
                        throw new Error(`HTTP ${response.status}: ${responseText}`);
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
                }
                finally {
                    clearTimeout(timeout);
                }
            }
            throw lastError instanceof Error ? lastError : new Error(String(lastError));
        };
        const post = (payload) => postTo(endpoint, payload);
        const enqueue = (payload, nativeAgentId) => {
            deliveryQueue = deliveryQueue
                .then(async () => {
                const response = await post(payload);
                if (nativeAgentId &&
                    (response.ignored === "pending_binding" ||
                        response.ignored === "revoked_binding")) {
                    if (!warnedPendingAgentIds.has(nativeAgentId)) {
                        warnedPendingAgentIds.add(nativeAgentId);
                        api.logger.warn(`OC Kindergarten bridge waiting for server binding: ${nativeAgentId}`);
                    }
                }
                else if (nativeAgentId) {
                    warnedPendingAgentIds.delete(nativeAgentId);
                }
            })
                .catch((error) => {
                api.logger.warn(`OC Kindergarten bridge delivery failed: ${error instanceof Error ? error.message : String(error)}`);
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
                bridgeEventId: `openclaw:${gatewayInstanceId}:${bridgeSequence}`,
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
                bridgeEventId: `openclaw:${gatewayInstanceId}:${bridgeSequence}`,
                provider: "openclaw",
                nativeAgentId,
                runtimeInstanceId: gatewayInstanceId,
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
        const configuredNativeAgents = () => [...new Set([...Object.keys(agentMap), ...seenNativeAgentIds])];
        api.registerCli(({ program, config: openClawConfig }) => {
            const kindergarten = program
                .command("kindergarten")
                .description("OC Kindergarten enrollment commands");
            kindergarten
                .command("pair")
                .description("Pair one local OpenClaw Agent with a parent enrollment")
                .argument("<pairing-code>", "One-time code shown by OC Kindergarten")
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
                const response = await postTo(pairingEndpoint, {
                    schemaVersion: 1,
                    pairingCode,
                    discovery: {
                        schemaVersion: 1,
                        provider: "openclaw",
                        nativeAgentId,
                        runtimeInstanceId: gatewayInstanceId,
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
                if (!/^ockg_rt_[A-Za-z0-9_-]{43}$/.test(issuedToken)) {
                    throw new Error("OC Kindergarten pairing response did not include a valid runtime credential");
                }
                await api.runtime.config.mutateConfigFile({
                    afterWrite: {
                        mode: "restart",
                        reason: "OC Kindergarten runtime credential updated",
                    },
                    mutate: (draft) => {
                        const plugins = (draft.plugins ??= {});
                        const entries = (plugins.entries ??= {});
                        const currentEntry = entries["oc-kindergarten-bridge"] ?? {};
                        entries["oc-kindergarten-bridge"] = {
                            ...currentEntry,
                            enabled: true,
                            config: {
                                ...(currentEntry.config ?? {}),
                                endpoint,
                                token: issuedToken,
                                identityMode: "server",
                            },
                        };
                    },
                });
                console.log(JSON.stringify({
                    ok: response.ok === true,
                    enrollmentId: pairing.enrollmentId,
                    status: pairing.status,
                    provider: pairing.provider,
                    nativeAgentId: pairing.nativeAgentId,
                    credentialStored: true,
                    next: "Return to OC Kindergarten and confirm the Agent profile.",
                }, null, 2));
            });
        }, { commands: ["kindergarten"] });
        api.on("gateway_start", (event) => {
            const identities = identityMode === "server"
                ? configuredNativeAgents()
                : configuredClassroomAgents();
            for (const identity of identities) {
                void emit("gateway_start", {}, { port: event.port }, identity);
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