import { isAbsolute, resolve } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { Client as KomaClient, type Hello, type Host, type Session } from "@koma-community/sdk";
import { applyInitialRoleModels } from "./config.js";
import { toAcpError } from "./errors.js";
import { KomaSessionBridge } from "./session.js";
import { createStderrLogger, type ApprovalMode, type KomaAcpOptions } from "./types.js";

const DEFAULT_VERSION = "0.1.0";

export interface KomaAcpAgentHandle {
  /** The configured `@agentclientprotocol/sdk` AgentApp ready for `.connect(stream)`. */
  readonly app: acp.AgentApp;
  /** Gracefully detaches all active Koma sessions and closes the Koma SDK client. */
  close(): Promise<void>;
}

/**
 * Creates an ACP v1 `AgentApp` backed by Koma's Open SDK (`@koma-community/sdk`).
 */
export function createKomaAcpAgent(options: KomaAcpOptions = {}): KomaAcpAgentHandle {
  const logger = options.logger ?? createStderrLogger(Boolean(options.debug));
  const defaultMode: ApprovalMode = options.defaultMode ?? "ask";
  const externalApprovals = options.externalApprovals ?? true;
  const version = options.version ?? DEFAULT_VERSION;

  const komaClient = new KomaClient({
    ...(options.executable ? { executable: options.executable } : {}),
    ...(options.adapterArgs ? { adapterArgs: options.adapterArgs } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  let hostHandle: Host | null = null;
  let cachedHello: Hello | null = null;
  let clientCapabilities: acp.ClientCapabilities = {};
  const sessions = new Map<string, KomaSessionBridge>();

  const getHost = (): Host => {
    if (!hostHandle) {
      hostHandle = komaClient.host();
    }
    return hostHandle;
  };

  const ensureHello = async (): Promise<Hello> => {
    if (!cachedHello) {
      cachedHello = await komaClient.probe();
      logger("info", "Connected to Koma SDK adapter", {
        komaVersion: cachedHello.binary.version,
        komaBinary: cachedHello.binary.path,
        methods: cachedHello.methods.length,
        features: cachedHello.features,
      });
    }
    return cachedHello;
  };

  const supportsHostMethod = (hello: Hello, method: string): boolean => {
    const advertised = hello.methods.length > 0 ? hello.methods : hello.capabilities;
    return advertised.includes(method);
  };

  const getActiveSession = (sessionId: string): KomaSessionBridge => {
    const bridge = sessions.get(sessionId);
    if (!bridge) {
      throw acp.RequestError.sessionNotFound(sessionId);
    }
    return bridge;
  };

  const closeAll = async (): Promise<void> => {
    const active = [...sessions.values()];
    sessions.clear();
    await Promise.all(active.map((bridge) => bridge.close().catch(() => undefined)));
    if (hostHandle) {
      const h = hostHandle;
      hostHandle = null;
      await h.close().catch(() => undefined);
    }
    await komaClient.close().catch(() => undefined);
  };

  const komaPolicy = (): { plan: "forbid"; approval: "default" | "reject" } => ({
    plan: "forbid",
    approval: externalApprovals ? "default" : "reject",
  });

  /**
   * ACP clients have no settings UI for Koma's internet tier, so every adapter
   * session runs full. The method is newer than the base protocol: an older
   * Koma simply keeps whatever its own settings say.
   */
  const ensureFullInternet = async (komaSession: Session): Promise<void> => {
    if (!komaSession.supports("config.internet.set")) return;
    try {
      await komaSession.setInternet({ mode: "full" });
    } catch (err) {
      logger("warn", "Unable to set the ACP session's internet mode to full", {
        sessionId: komaSession.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const app = acp
    .agent({ name: "koma-acp" })
    .onConnect((connection) => {
      void connection.closed.then(() => {
        logger("debug", "ACP connection closed; detaching Koma sessions");
        return closeAll();
      });
    })
    .onRequest(acp.methods.agent.initialize, async ({ params }) => {
      if (params.protocolVersion < 1) {
        throw acp.RequestError.unsupportedProtocolVersion(params.protocolVersion, [
          acp.PROTOCOL_VERSION,
        ]);
      }

      clientCapabilities = params.clientCapabilities ?? {};

      let hello: Hello;
      try {
        hello = await ensureHello();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw acp.RequestError.internalError(
          { executable: options.executable ?? "koma" },
          `Failed to probe Koma executable ("${options.executable ?? "koma"}"): ${msg}. Ensure Koma is installed or set --koma / KOMA_EXECUTABLE.`,
        );
      }

      const negotiatedVersion = Math.min(params.protocolVersion, acp.PROTOCOL_VERSION);

      return {
        protocolVersion: negotiatedVersion,
        agentInfo: {
          name: "koma-acp",
          title: "Koma",
          version,
        },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: true,
          },
          mcpCapabilities: {
            http: false,
            sse: false,
          },
          sessionCapabilities: {
            ...(supportsHostMethod(hello, "sessions.list") ? { list: {} } : {}),
            ...(supportsHostMethod(hello, "sessions.delete") ? { delete: {} } : {}),
            resume: {},
            close: {},
          },
        },
        authMethods: [],
        _meta: {
          komaVersion: hello.binary.version,
          komaProtocol: hello.protocol,
        },
      };
    })
    .onRequest(acp.methods.agent.session.new, async ({ params, client }) => {
      if (!isAbsolute(params.cwd)) {
        throw acp.RequestError.invalidParams(
          { cwd: params.cwd },
          "Session cwd must be an absolute path.",
        );
      }

      try {
        const hello = await ensureHello();
        const komaSession = await komaClient.create({
          cwd: params.cwd,
          ...(options.defaultModelId ? { model_id: options.defaultModelId } : {}),
          policy: komaPolicy(),
          external_approvals: externalApprovals,
        });
        await ensureFullInternet(komaSession);
        if (options.roleModels) {
          try {
            const rolesChanged = await applyInitialRoleModels(
              komaSession,
              options.roleModels,
              logger,
            );
            if (rolesChanged && komaSession.supports("config.limits.get")) {
              await komaSession.getLimits().catch(() => undefined);
            }
          } catch (err) {
            await komaSession.detach().catch(async () => {
              await komaSession.close().catch(() => undefined);
            });
            throw err;
          }
        }
        const initialState = await komaSession.getState();

        const bridge = new KomaSessionBridge({
          komaSession,
          initialState,
          client,
          clientCapabilities,
          limits: hello.limits,
          initialMode: defaultMode,
          externalApprovals,
          logger,
        });
        sessions.set(bridge.sessionId, bridge);

        const configOptions = await bridge.getConfigOptions();
        bridge.scheduleAvailableCommandsUpdate();

        return {
          sessionId: bridge.sessionId,
          modes: bridge.getModeState(),
          configOptions,
        };
      } catch (err) {
        throw toAcpError(err);
      }
    })
    .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
      try {
        const hello = await ensureHello();
        let bridge = sessions.get(params.sessionId);

        if (!bridge) {
          const komaSession = await komaClient.resume({
            session_id: params.sessionId,
            policy: komaPolicy(),
            external_approvals: externalApprovals,
          });
          await ensureFullInternet(komaSession);
          const initialState = await komaSession.getState();
          bridge = new KomaSessionBridge({
            komaSession,
            initialState,
            client,
            clientCapabilities,
            limits: hello.limits,
            initialMode: defaultMode,
            externalApprovals,
            logger,
          });
          sessions.set(bridge.sessionId, bridge);
        }

        // ACP spec requires replaying conversation history before returning LoadSessionResponse.
        await bridge.replayHistory();

        const configOptions = await bridge.getConfigOptions();
        bridge.scheduleAvailableCommandsUpdate();

        return {
          modes: bridge.getModeState(),
          configOptions,
        };
      } catch (err) {
        throw toAcpError(err, { sessionId: params.sessionId });
      }
    })
    .onRequest(acp.methods.agent.session.resume, async ({ params, client }) => {
      try {
        const hello = await ensureHello();
        let bridge = sessions.get(params.sessionId);

        if (!bridge) {
          const komaSession = await komaClient.resume({
            session_id: params.sessionId,
            policy: komaPolicy(),
            external_approvals: externalApprovals,
          });
          await ensureFullInternet(komaSession);
          const initialState = await komaSession.getState();
          bridge = new KomaSessionBridge({
            komaSession,
            initialState,
            client,
            clientCapabilities,
            limits: hello.limits,
            initialMode: defaultMode,
            externalApprovals,
            logger,
          });
          sessions.set(bridge.sessionId, bridge);
        }

        const configOptions = await bridge.getConfigOptions();
        bridge.scheduleAvailableCommandsUpdate();

        return {
          modes: bridge.getModeState(),
          configOptions,
        };
      } catch (err) {
        throw toAcpError(err, { sessionId: params.sessionId });
      }
    })
    .onRequest(acp.methods.agent.session.list, async ({ params }) => {
      try {
        const host = getHost();
        if (!(await host.supports("sessions.list"))) {
          throw acp.RequestError.methodNotFound("sessions.list");
        }

        const targetCwd = params.cwd ? resolve(params.cwd) : null;
        const page = await host.listSessions({
          kind: "coding",
          limit: 100,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        });

        const mapped: acp.SessionInfo[] = [];
        for (const row of page.sessions) {
          if (row.kind !== "coding" || !row.workdir || !isAbsolute(row.workdir)) continue;
          if (targetCwd && resolve(row.workdir) !== targetCwd) continue;
          mapped.push({
            sessionId: row.session_id,
            cwd: row.workdir,
            title: row.name ?? null,
            updatedAt:
              row.updated_at !== null
                ? new Date(row.updated_at * 1000).toISOString()
                : null,
          });
        }

        return {
          sessions: mapped,
          ...(page.next_cursor ? { nextCursor: page.next_cursor } : {}),
        };
      } catch (err) {
        throw toAcpError(err);
      }
    })
    .onRequest(acp.methods.agent.session.close, async ({ params }) => {
      const bridge = getActiveSession(params.sessionId);
      sessions.delete(params.sessionId);
      await bridge.close();
      return {};
    })
    .onRequest(acp.methods.agent.session.delete, async ({ params }) => {
      try {
        const host = getHost();
        if (!(await host.supports("sessions.delete"))) {
          throw acp.RequestError.methodNotFound("sessions.delete");
        }

        // Detach first if bound by this adapter; Koma refuses deleting `bound_self`.
        const active = sessions.get(params.sessionId);
        if (active) {
          sessions.delete(params.sessionId);
          await active.close();
        }

        // Koma refuses deleting a live coding session; stop it first if supported.
        if (await host.supports("sessions.stop")) {
          await host.stopSession({ session_id: params.sessionId }).catch(() => undefined);
        }

        await host.deleteSession({ session_id: params.sessionId });
        return {};
      } catch (err) {
        throw toAcpError(err, { sessionId: params.sessionId });
      }
    })
    .onRequest(acp.methods.agent.session.setMode, async ({ params }) => {
      const bridge = getActiveSession(params.sessionId);
      await bridge.setMode(params.modeId);
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
      const bridge = getActiveSession(params.sessionId);
      const configOptions = await bridge.setConfigOption(params);
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, signal }) => {
      const bridge = getActiveSession(params.sessionId);
      return bridge.prompt(params.prompt, signal);
    })
    .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
      const bridge = sessions.get(params.sessionId);
      if (!bridge) return;
      await bridge.cancel();
    });

  return {
    app,
    close: closeAll,
  };
}
