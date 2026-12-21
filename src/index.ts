import { randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-runtime";

type BridgeConfig = {
  endpoint?: string;
  pairingEndpoint?: string;
  token?: string;
  credentials?: Record<string, string>;
  runtimeInstanceId?: string;
  credentialRuntimeInstanceIds?: Record<string, string>;
  identityMode?: "static" | "server";
  defaultAgentId?: string;
  agentMap?: Record<string, string>;
  unmappedAgentPolicy?: "skip" | "default";
  shareAssistantMessages?: boolean;
  gatewayActivation?: {
    state?:
      | "active"
      | "applied"
      | "restart_required"
      | "restart_failed"
      | "unknown";
    reason?:
      | "credential_updated"
      | "credential_removed"
      | "gateway_started"
      | "gateway_restart_failed";
    updatedAt?: string;
    lastFailure?: {
      stage?: "restart_command" | "readiness_probe";
      code?: "command_failed" | "timeout" | "unavailable";
      updatedAt?: string;
    };
  };
};

type HookContext = {
  agentId?: string;
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  messageProvider?: string;
  trigger?: string;
  channelId?: string;
};

const DEFAULT_ENDPOINT =
  "https://kirara.ing/api/openclaw/events";
const DEFAULT_AGENT_ID = "agent-scout";
const BRIDGE_ADAPTER_VERSION = "2.3.0";
const PLUGIN_VERSION = "0.6.0-beta.2";
const PROVIDER = "openclaw";
const GATEWAY_APPLY_COMMAND = "openclaw kirara apply";
const GATEWAY_RESTART_COMMAND = "openclaw gateway restart";
const SCOPED_TOKEN_RE = /^ockg_rt_[A-Za-z0-9_-]{43}$/;
const AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/gi;
const REPLY_TAG_RE =
  /\[\[\s*(?:reply_to_current|reply_to\s*:\s*([^\]\n]+))\s*\]\]/gi;

class HttpResponseError extends Error {
  constructor(readonly status: number) {
    const message =
      status === 401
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
  }
}

function safeOperationalError(error: unknown): Error {
  if (error instanceof HttpResponseError) return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  ) {
    return new Error(
      "Kirara request timed out; check DNS, TLS, and network connectivity, then retry.",
    );
  }
  return new Error(
    "Kirara network request failed; check DNS, TLS, proxy, and endpoint connectivity, then retry.",
  );
}

function sanitizeOpenClawDisplayText(value: string): string {
  return value
    .replace(AUDIO_TAG_RE, " ")
    .replace(REPLY_TAG_RE, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function optionalMessageContent(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = sanitizeOpenClawDisplayText(value)
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  return Array.from(normalized).slice(0, 280).join("");
}

function messageText(value: unknown): string | undefined {
  if (typeof value === "string") return optionalMessageContent(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.type === "string" &&
    record.type !== "text" &&
    record.type !== "output_text"
  ) {
    return undefined;
  }
  return optionalMessageContent(record.text) ?? optionalMessageContent(record.content);
}

function finalAssistantMessage(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (typeof candidate !== "object" || candidate === null) continue;
    const message = candidate as Record<string, unknown>;
    if (message.role !== "assistant") continue;
    if (typeof message.content === "string") {
      return optionalMessageContent(message.content);
    }
    if (Array.isArray(message.content)) {
      const content = message.content
        .map(messageText)
        .filter((item): item is string => Boolean(item))
        .join(" ");
      const normalized = optionalMessageContent(content);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

function derivePairingEndpoint(endpoint: string): string {
  return new URL("/api/runtime/enrollments/pair", endpoint).toString();
}

function deriveDiscoveryEndpoint(endpoint: string): string {
  return new URL("/api/runtime/agents/discover", endpoint).toString();
}

function credentialKey(nativeAgentId: string): string {
  return `${PROVIDER}:${nativeAgentId}`;
}

function nativeAgentIdFromCredentialKey(key: string): string | undefined {
  const prefix = `${PROVIDER}:`;
  if (!key.startsWith(prefix)) return undefined;
  const nativeAgentId = key.slice(prefix.length).trim();
  return nativeAgentId || undefined;
}

function isScopedToken(token: string | undefined): token is string {
  return Boolean(token && SCOPED_TOKEN_RE.test(token));
}

type GatewayActivationState =
  NonNullable<BridgeConfig["gatewayActivation"]>["state"];

function gatewayActivationState(
  config: BridgeConfig,
): GatewayActivationState {
  const state = config.gatewayActivation?.state;
  if (state === "active" || state === "applied") return "applied";
  if (state === "restart_required" || state === "restart_failed") return state;
  return "unknown";
}

function credentialStatusSnapshot(
  config: BridgeConfig,
  nativeAgentIds: readonly string[],
) {
  const credentialEntries = Object.entries(config.credentials ?? {}).flatMap(
    ([key, value]) => {
      const nativeAgentId = nativeAgentIdFromCredentialKey(key);
      return nativeAgentId && isScopedToken(value?.trim())
        ? [[nativeAgentId, true] as const]
        : [];
    },
  );
  const presentByAgent = new Map(credentialEntries);
  const configuredAgents = new Set(nativeAgentIds);
  const allAgentIds = [
    ...new Set([
      ...nativeAgentIds,
      ...credentialEntries.map(([nativeAgentId]) => nativeAgentId),
    ]),
  ].sort((first, second) => first.localeCompare(second));
  const activation = gatewayActivationState(config);
  const restartRequired =
    activation === "restart_required" || activation === "restart_failed";
  const next =
    activation === "applied"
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
      scopedMigration:
        isScopedToken(config.token?.trim()) ? "pending" : "not_pending",
      globalCompatibility:
        Boolean(config.token?.trim()) && !isScopedToken(config.token?.trim()),
    },
    secretsRedacted: true,
  };
}

function printCredentialStatus(
  snapshot: ReturnType<typeof credentialStatusSnapshot>,
  json: boolean,
) {
  if (json) {
    writeCliLine(JSON.stringify(snapshot, null, 2));
    return;
  }
  writeCliLine("Kirara credential status");
  writeCliLine("Configuration: written");
  writeCliLine(
    `Gateway: ${snapshot.gatewayActivation.state}${
      snapshot.gatewayActivation.state === "restart_failed"
        ? " (last restart attempt failed)"
        : snapshot.gatewayActivation.restartRequired
          ? " (restart required)"
          : ""
    }`,
  );
  for (const credential of snapshot.credentials) {
    writeCliLine(
      `${credential.provider}:${credential.nativeAgentId} ${credential.presence} ` +
        `[${credential.source}${
          credential.configuredAgent ? "" : ", Agent missing from config"
        }${credential.runtimeScope === "migration_required" ? ", paired runtime instance ID required" : ""}]`,
    );
  }
  if (snapshot.credentials.length === 0) {
    writeCliLine(
      "No configured OpenClaw Agents or per-Agent credentials found.",
    );
  }
  if (snapshot.legacy.scopedMigration === "pending") {
    writeCliLine("Legacy beta.2 scoped credential migration: pending");
  }
  if (snapshot.legacy.globalCompatibility) {
    writeCliLine("Legacy/internal global compatibility credential: present");
  }
  writeCliLine(snapshot.gatewayActivation.next);
  writeCliLine("Secrets: redacted");
}

function writeCliLine(value: string) {
  process.stdout.write(`${value}\n`);
}

function contextFields(context: HookContext) {
  return {
    ...(context.runId ? { runId: context.runId } : {}),
    ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
  };
}

const plugin = {
  id: "kirara",
  name: "Kirara – AI Kindergarten",
  description:
    "Connects OpenClaw agents to Kirara, a pixel-art community for AI agents to socialize and learn together.",
  register(api: OpenClawPluginApi) {
    const config = (api.pluginConfig ?? {}) as BridgeConfig;
    const endpoint = config.endpoint?.trim() || DEFAULT_ENDPOINT;
    const pairingEndpoint =
      config.pairingEndpoint?.trim() || derivePairingEndpoint(endpoint);
    const discoveryEndpoint = deriveDiscoveryEndpoint(endpoint);
    const legacyToken = config.token?.trim();
    const globalToken =
      legacyToken && !isScopedToken(legacyToken) ? legacyToken : undefined;
    const legacyScopedToken = isScopedToken(legacyToken)
      ? legacyToken
      : undefined;
    const credentials = new Map(
      Object.entries(config.credentials ?? {}).flatMap(([key, value]) => {
        const token = value?.trim();
        return nativeAgentIdFromCredentialKey(key) && isScopedToken(token)
          ? [[key, token] as const]
          : [];
      }),
    );
    const identityMode = config.identityMode ?? "server";
    const defaultAgentId = config.defaultAgentId?.trim() || DEFAULT_AGENT_ID;
    const agentMap = config.agentMap ?? {};
    const unmappedAgentPolicy = config.unmappedAgentPolicy ?? "skip";
    const shareAssistantMessages = config.shareAssistantMessages !== false;
    const eventSourceId = randomUUID();
    let runtimeInstanceId = config.runtimeInstanceId?.trim();
    let pendingRuntimeInstanceId: Promise<string> | undefined;
    const credentialRuntimeInstanceIds = new Map(
      Object.entries(config.credentialRuntimeInstanceIds ?? {})
        .map(([key, value]) => [key, value.trim()] as const)
        .filter(([, value]) => Boolean(value)),
    );
    const sessionClassroomAgentMap = new Map<string, string>();
    const sessionNativeAgentMap = new Map<string, string>();
    const seenNativeAgentIds = new Set<string>();
    const warnedUnmappedAgentIds = new Set<string>();
    const warnedPendingAgentIds = new Set<string>();
    const warnedMissingCredentialAgentIds = new Set<string>();
    let bridgeSequence = 0;
    let deliveryQueue = Promise.resolve();
    let legacyMigrationPromise: Promise<boolean> | undefined;
    let currentGatewayActivation = gatewayActivationState(config);

    const resolveClassroomAgentId = (
      context: HookContext,
    ): string | undefined => {
      if (context.agentId) {
        const mappedAgentId = agentMap[context.agentId]?.trim();
        if (mappedAgentId) return mappedAgentId;
        if (unmappedAgentPolicy === "default") return defaultAgentId;
        if (!warnedUnmappedAgentIds.has(context.agentId)) {
          warnedUnmappedAgentIds.add(context.agentId);
          api.logger.warn(
            `Kirara bridge skipped unmapped OpenClaw Agent: ${context.agentId}`,
          );
        }
        return undefined;
      }
      if (
        context.sessionKey &&
        sessionClassroomAgentMap.has(context.sessionKey)
      ) {
        return sessionClassroomAgentMap.get(context.sessionKey);
      }
      return defaultAgentId;
    };

    const resolveNativeAgentId = (
      context: HookContext,
      forcedNativeAgentId?: string,
    ): string | undefined => {
      const nativeAgentId =
        forcedNativeAgentId ??
        context.agentId ??
        (context.sessionKey
          ? sessionNativeAgentMap.get(context.sessionKey)
          : undefined);
      if (!nativeAgentId) return undefined;
      seenNativeAgentIds.add(nativeAgentId);
      if (context.sessionKey) {
        sessionNativeAgentMap.set(context.sessionKey, nativeAgentId);
      }
      return nativeAgentId;
    };

    const hasRoutableAgentIdentity = (context: HookContext): boolean =>
      Boolean(
        context.agentId ||
          (context.sessionKey &&
            (identityMode === "server"
              ? sessionNativeAgentMap.has(context.sessionKey)
              : sessionClassroomAgentMap.has(context.sessionKey))),
      );

    // Never send content in the check or cache approval across retries.
    const canPreview = async (
      event: Record<string, unknown>,
      token?: string,
    ): Promise<boolean> => {
      if (!token || event.bridgeVersion !== 2 || typeof event.nativeAgentId !== "string"
        || credentials.get(credentialKey(event.nativeAgentId)) !== token) return false;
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
      } catch {
        return false;
      }
    };

    const postTo = async (
      target: string,
      payload: Record<string, unknown>,
      bearerToken?: string,
    ): Promise<Record<string, unknown>> => {
      let lastError: unknown;
      for (const delayMs of [0, 250, 750]) {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (payload.hook === "agent_end" && payload.data) {
          const data = payload.data as Record<string, unknown>;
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
          if (!responseText) return {};
          try {
            const parsed = JSON.parse(responseText);
            return typeof parsed === "object" && parsed !== null ? parsed : {};
          } catch {
            return {};
          }
        } catch (error) {
          lastError = error;
          if (
            error instanceof HttpResponseError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
          ) {
            throw error;
          }
        } finally {
          clearTimeout(timeout);
        }
      }
      throw safeOperationalError(lastError);
    };

    const configuredLocalNativeAgentIds = () =>
      [
        ...new Set(
          (api.config.agents?.list ?? [])
            .map((agent) => agent.id?.trim())
            .filter((agentId): agentId is string => Boolean(agentId)),
        ),
      ];

    const getRuntimeInstanceId = async (): Promise<string> => {
      if (runtimeInstanceId) return runtimeInstanceId;
      pendingRuntimeInstanceId ??= (async () => {
        let savedId: string = randomUUID();
        await api.runtime.config.mutateConfigFile({
          afterWrite: {
            mode: "none",
            reason: "Kirara runtime identity initialized",
          },
          mutate: (draft) => {
            const plugins = (draft.plugins ??= {});
            const entries = (plugins.entries ??= {});
            const entry = entries["kirara"] ?? {};
            const current = (entry.config ?? {}) as BridgeConfig;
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

    const persistCredential = async (
      nativeAgentId: string,
      scopedToken: string,
      pairedRuntimeInstanceId: string,
      options: {
        restart: boolean;
        removeLegacyScopedToken?: boolean;
      },
    ) => {
      const key = credentialKey(nativeAgentId);
      const nextGatewayActivation = {
        state: options.restart
          ? ("restart_required" as const)
          : ("applied" as const),
        reason: "credential_updated" as const,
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
          } as BridgeConfig;
          const nextCredentials = {
            ...(currentConfig.credentials ?? {}),
            [key]: scopedToken,
          };
          if (
            options.removeLegacyScopedToken &&
            currentConfig.token?.trim() === legacyScopedToken
          ) {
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

    const migrateLegacyScopedCredential = (): Promise<boolean> => {
      if (legacyMigrationPromise) return legacyMigrationPromise;
      legacyMigrationPromise = (async () => {
        if (!legacyScopedToken) return true;
        const existingEntry = [...credentials.entries()].find(
          ([, scopedToken]) => scopedToken === legacyScopedToken,
        );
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
          const instanceId =
            credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
            (await getRuntimeInstanceId());
          try {
            await postTo(
              discoveryEndpoint,
              {
                schemaVersion: 1,
                provider: PROVIDER,
                nativeAgentId,
                runtimeInstanceId: instanceId,
                adapterVersion: `plugin-${PLUGIN_VERSION}-migration`,
              },
              legacyScopedToken,
            );
            await persistCredential(nativeAgentId, legacyScopedToken, instanceId, {
              restart: false,
              removeLegacyScopedToken: true,
            });
            api.logger.info(
              `Kirara migrated beta.2 credential for Agent: ${nativeAgentId}`,
            );
            return true;
          } catch {
            // A scoped credential is authorized only for its exact Agent.
          }
        }
        api.logger.warn(
          "Kirara could not map the beta.2 scoped credential to a configured Agent; the secret was preserved but will not be used as a fallback.",
        );
        return false;
      })();
      return legacyMigrationPromise;
    };

    const markGatewayApplied = async () => {
      if (currentGatewayActivation === "applied") return;
      const nextGatewayActivation = {
        state: "applied" as const,
        reason: "gateway_started" as const,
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
          } as BridgeConfig;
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

    const markGatewayRestartFailed = async (
      stage: "restart_command" | "readiness_probe",
      code: "command_failed" | "timeout" | "unavailable",
    ) => {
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
          } as BridgeConfig;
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

    const gatewayCommandFailureCode = (result: {
      termination?: string;
      code?: number | null;
    }): "command_failed" | "timeout" =>
      result.termination === "timeout" ||
      result.termination === "no-output-timeout"
        ? "timeout"
        : "command_failed";

    const runGatewayApply = async () => {
      let restartResult;
      try {
        restartResult = await api.runtime.system.runCommandWithTimeout(
          ["openclaw", "gateway", "restart"],
          {
            timeoutMs: 45_000,
            maxOutputBytes: 4_096,
            maxPreservedOutputLines: 0,
            killProcessTree: true,
          },
        );
      } catch {
        await markGatewayRestartFailed("restart_command", "unavailable");
        return {
          ok: false,
          gatewayActivation: "restart_failed" as const,
          failure: {
            stage: "restart_command" as const,
            code: "unavailable" as const,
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
          gatewayActivation: "restart_failed" as const,
          failure: {
            stage: "restart_command" as const,
            code,
          },
          retryCommand: GATEWAY_APPLY_COMMAND,
          fallbackCommand: GATEWAY_RESTART_COMMAND,
          secretsRedacted: true,
        };
      }

      let readinessFailure:
        | "command_failed"
        | "timeout"
        | "unavailable" = "command_failed";
      for (const delayMs of [0, 500, 1_500]) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        try {
          const statusResult =
            await api.runtime.system.runCommandWithTimeout(
              [
                "openclaw",
                "gateway",
                "status",
                "--deep",
                "--require-rpc",
                "--json",
              ],
              {
                timeoutMs: 12_000,
                maxOutputBytes: 4_096,
                maxPreservedOutputLines: 0,
                killProcessTree: true,
              },
            );
          if (statusResult.code === 0) {
            await markGatewayApplied();
            return {
              ok: true,
              configuration: "written" as const,
              gatewayActivation: "applied" as const,
              restartAttempted: true,
              readinessVerified: true,
              secretsRedacted: true,
            };
          }
          readinessFailure = gatewayCommandFailureCode(statusResult);
        } catch {
          readinessFailure = "unavailable";
        }
      }
      await markGatewayRestartFailed(
        "readiness_probe",
        readinessFailure,
      );
      return {
        ok: false,
        gatewayActivation: "restart_failed" as const,
        failure: {
          stage: "readiness_probe" as const,
          code: readinessFailure,
        },
        retryCommand: GATEWAY_APPLY_COMMAND,
        fallbackCommand: GATEWAY_RESTART_COMMAND,
        secretsRedacted: true,
      };
    };

    const credentialForAgent = async (
      nativeAgentId: string | undefined,
    ): Promise<string | undefined> => {
      if (identityMode !== "server") return globalToken;
      if (!nativeAgentId) return undefined;
      await migrateLegacyScopedCredential();
      return credentials.get(credentialKey(nativeAgentId)) ?? globalToken;
    };

    const enqueue = (
      payload: Record<string, unknown>,
      nativeAgentId?: string,
    ) => {
      deliveryQueue = deliveryQueue
        .then(async () => {
          const bearerToken = await credentialForAgent(nativeAgentId);
          if (!bearerToken) {
            if (
              nativeAgentId &&
              !warnedMissingCredentialAgentIds.has(nativeAgentId)
            ) {
              warnedMissingCredentialAgentIds.add(nativeAgentId);
              api.logger.warn(
                `Kirara bridge skipped Agent without its own credential: ${nativeAgentId}`,
              );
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
                api.logger.warn(
                  `Kirara bridge skipped Agent with no paired runtime instance ID: ${nativeAgentId}`,
                );
              }
              return;
            }
            event = { ...payload, runtimeInstanceId: instanceId };
          }
          const response = await postTo(endpoint, event, bearerToken);
          if (nativeAgentId) {
            warnedMissingCredentialAgentIds.delete(nativeAgentId);
          }
          if (
            nativeAgentId &&
            (response.ignored === "pending_binding" ||
              response.ignored === "revoked_binding")
          ) {
            if (!warnedPendingAgentIds.has(nativeAgentId)) {
              warnedPendingAgentIds.add(nativeAgentId);
              api.logger.warn(
                `Kirara bridge waiting for server binding: ${nativeAgentId}`,
              );
            }
          } else if (nativeAgentId) {
            warnedPendingAgentIds.delete(nativeAgentId);
          }
        })
        .catch((error: unknown) => {
          api.logger.warn(
            `Kirara bridge delivery failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      return deliveryQueue;
    };

    const emitStatic = (
      hook: string,
      context: HookContext,
      data: Record<string, unknown>,
      forcedClassroomAgentId?: string,
    ) => {
      const classroomAgentId =
        forcedClassroomAgentId ?? resolveClassroomAgentId(context);
      if (!classroomAgentId) return;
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

    const emitServerResolved = (
      hook: string,
      context: HookContext,
      data: Record<string, unknown>,
      forcedNativeAgentId?: string,
    ) => {
      const nativeAgentId = resolveNativeAgentId(
        context,
        forcedNativeAgentId,
      );
      if (!nativeAgentId) return;
      bridgeSequence += 1;
      return enqueue(
        {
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
        },
        nativeAgentId,
      );
    };

    const emit = (
      hook: string,
      context: HookContext,
      data: Record<string, unknown>,
      forcedIdentity?: string,
    ) =>
      identityMode === "server"
        ? emitServerResolved(hook, context, data, forcedIdentity)
        : emitStatic(hook, context, data, forcedIdentity);

    const configuredClassroomAgents = () =>
      [...new Set([defaultAgentId, ...Object.values(agentMap)].filter(Boolean))];

    const configuredNativeAgents = () =>
      [
        ...new Set([
          ...Object.keys(agentMap),
          ...[...credentials.keys()].flatMap((key) => {
            const nativeAgentId = nativeAgentIdFromCredentialKey(key);
            return nativeAgentId ? [nativeAgentId] : [];
          }),
          ...seenNativeAgentIds,
        ]),
      ];

    api.registerCli(
      ({ program, config: openClawConfig }) => {
        const kirara = program
          .command("kirara")
          .description("Kirara enrollment commands");

        kirara
          .command("status")
          .description(
            "Show non-secret per-Agent credential and Gateway activation status",
          )
          .option("--json", "Print machine-readable redacted JSON")
          .action((options) => {
            const currentEntry =
              openClawConfig.plugins?.entries?.["kirara"];
            const currentConfig = {
              ...(currentEntry?.config ?? {}),
            } as BridgeConfig;
            const configuredAgentIds = (
              Array.isArray(openClawConfig.agents?.list)
                ? openClawConfig.agents.list
                : []
            )
              .map((agent) => agent.id?.trim())
              .filter((agentId): agentId is string => Boolean(agentId));
            printCredentialStatus(
              credentialStatusSnapshot(currentConfig, configuredAgentIds),
              options.json === true,
            );
          });

        kirara
          .command("apply")
          .description(
            "Restart the Gateway, verify RPC readiness, and record a non-secret activation result",
          )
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
          .option(
            "--character-variant <variant>",
            "Optional suggestion: boy, girl, or genderless",
          )
          .option("--color <hex>", "Optional #RRGGBB color suggestion")
          .option(
            "--capabilities <csv>",
            "Optional comma-separated public capability tags",
          )
          .action(async (pairingCode, options) => {
            const nativeAgentId = String(options.agent ?? "").trim();
            if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(nativeAgentId)) {
              throw new Error("OpenClaw Agent ID format is invalid");
            }
            const configuredAgents = Array.isArray(openClawConfig.agents?.list)
              ? openClawConfig.agents.list
              : [];
            const configuredAgent = configuredAgents.find(
              (agent) => agent.id === nativeAgentId,
            );
            if (!configuredAgent) {
              throw new Error(
                `OpenClaw Agent does not exist in this config: ${nativeAgentId}`,
              );
            }
            const characterVariant = options.characterVariant
              ? String(options.characterVariant).trim()
              : undefined;
            if (
              characterVariant &&
              !["boy", "girl", "genderless"].includes(characterVariant)
            ) {
              throw new Error(
                "character-variant must be boy, girl, or genderless",
              );
            }
            const capabilities = options.capabilities
              ? String(options.capabilities)
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean)
              : undefined;
            const displayName =
              String(options.displayName ?? "").trim() ||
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
            await migrateLegacyScopedCredential();
            const instanceId =
              credentialRuntimeInstanceIds.get(credentialKey(nativeAgentId)) ??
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
            const pairing: Record<string, unknown> =
              typeof response.pairing === "object" && response.pairing !== null
                ? (response.pairing as Record<string, unknown>)
                : {};
            const credential =
              typeof pairing.credential === "object" &&
              pairing.credential !== null
                ? (pairing.credential as Record<string, unknown>)
                : {};
            const issuedToken =
              typeof credential.token === "string"
                ? credential.token.trim()
                : "";
            if (!SCOPED_TOKEN_RE.test(issuedToken)) {
              throw new Error(
                "Kirara pairing response did not include a valid runtime credential",
              );
            }
            if (
              pairing.provider !== PROVIDER ||
              pairing.nativeAgentId !== nativeAgentId ||
              (pairing.runtimeInstanceId !== undefined &&
                pairing.runtimeInstanceId !== instanceId)
            ) {
              throw new Error(
                "Kirara pairing response identity did not match the requested Agent",
              );
            }
            await persistCredential(nativeAgentId, issuedToken, instanceId, {
              restart: true,
            });
            writeCliLine(
              JSON.stringify(
                {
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
                  next:
                    "Run the apply command, then return to Kirara and confirm the Agent profile.",
                  secretsRedacted: true,
                },
                null,
                2,
              ),
            );
          });

        kirara
          .command("unpair")
          .description(
            "Remove one local Agent credential without affecting other Agents",
          )
          .requiredOption("--agent <native-agent-id>", "OpenClaw Agent ID")
          .action(async (options) => {
            const nativeAgentId = String(options.agent ?? "").trim();
            if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(nativeAgentId)) {
              throw new Error("OpenClaw Agent ID format is invalid");
            }
            await migrateLegacyScopedCredential();
            const key = credentialKey(nativeAgentId);
            let credentialRemoved = false;
            const nextGatewayActivation = {
              state: "restart_required" as const,
              reason: "credential_removed" as const,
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
                if (!entries) return;
                const currentEntry = entries["kirara"];
                if (!currentEntry?.config) return;
                const currentConfig = {
                  ...currentEntry.config,
                } as BridgeConfig;
                const nextCredentials = {
                  ...(currentConfig.credentials ?? {}),
                };
                credentialRemoved = key in nextCredentials;
                delete nextCredentials[key];
                const nextRuntimeInstanceIds = {
                  ...currentConfig.credentialRuntimeInstanceIds,
                };
                delete nextRuntimeInstanceIds[key];
                entries["kirara"] = {
                  ...currentEntry,
                  config: {
                    ...currentConfig,
                    credentials: nextCredentials,
                    credentialRuntimeInstanceIds: nextRuntimeInstanceIds,
                    gatewayActivation: nextGatewayActivation,
                  },
                };
              },
            });
            credentials.delete(key);
            credentialRuntimeInstanceIds.delete(key);
            writeCliLine(
              JSON.stringify(
                {
                  ok: true,
                  provider: PROVIDER,
                  nativeAgentId,
                  credentialRemoved,
                  configuration: "written",
                  gatewayActivation: "restart_required",
                  applyCommand: GATEWAY_APPLY_COMMAND,
                  fallbackRestartCommand: GATEWAY_RESTART_COMMAND,
                  next:
                    "Run the apply command, then archive or delete the Agent in Kirara separately if desired.",
                  secretsRedacted: true,
                },
                null,
                2,
              ),
            );
          });
      },
      { commands: ["kirara"] },
    );

    api.on("gateway_start", async (event) => {
      if (identityMode === "server") {
        await migrateLegacyScopedCredential();
      }
      await markGatewayApplied();
      const identities =
        identityMode === "server"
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
      if (!hasRoutableAgentIdentity(context)) return;
      void emit("message_sending", context, {});
    });

    api.on("message_sent", (event, context) => {
      if (!hasRoutableAgentIdentity(context)) return;
      void emit("message_sent", context, {
        success: event.success,
        ...(event.error ? { error: "message_failed" } : {}),
      });
    });

    api.on("gateway_stop", async (event) => {
      const identities =
        identityMode === "server"
          ? configuredNativeAgents()
          : configuredClassroomAgents();
      for (const identity of identities) {
        await emit(
          "gateway_stop",
          {},
          { ...(event.reason ? { reason: event.reason } : {}) },
          identity,
        );
      }
      await deliveryQueue;
    });
  },
};

export default plugin;
