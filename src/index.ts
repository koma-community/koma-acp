import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { createKomaAcpAgent, type KomaAcpAgentHandle } from "./agent.js";
import type { KomaAcpOptions } from "./types.js";

export { createKomaAcpAgent, type KomaAcpAgentHandle } from "./agent.js";
export { KomaSessionBridge, type KomaSessionBridgeOptions } from "./session.js";
export {
  applyInitialRoleModels,
  applyRoleModelSelection,
  AWARENESS_MODEL_CONFIG_ID,
  buildAvailableCommandsFromSkills,
  buildModeState,
  buildSessionConfigSnapshot,
  COMPACTOR_MODEL_CONFIG_ID,
  getModelRoleForConfigId,
  INHERIT_MAIN_VALUE,
  isApprovalMode,
  MODE_CONFIG_ID,
  MODEL_CONFIG_ID,
  PLANNER_MODEL_CONFIG_ID,
  ROLE_MODEL_CONFIG_IDS,
  SAFEGUARD_MODEL_CONFIG_ID,
  THOUGHT_LEVEL_CONFIG_ID,
  UNASSIGNED_MODEL_VALUE,
  type SessionConfigSnapshot,
} from "./config.js";
export { convertPromptToKomaInput, type ConvertedPrompt } from "./prompt.js";
export {
  BUILTIN_COMMANDS,
  mergeAvailableCommands,
  parseLocalCommand,
  runLocalCommand,
  type LocalCommand,
} from "./commands.js";
export {
  classifyAgentSpawn,
  describeApprovalGate,
  describeToolCall,
  describeToolMessage,
  inferToolKind,
  splitMcpToolName,
  toolResultFailed,
  type AgentSpawnInfo,
  type ToolCallDescriptor,
  type ToolDescriptor,
} from "./tools.js";
export { toAcpError } from "./errors.js";
export {
  createStderrLogger,
  type ApprovalMode,
  type KomaAcpLogger,
  type KomaAcpOptions,
  type LogLevel,
  type RoleModelOverrides,
  type SecondaryModelRoleName,
} from "./types.js";

export interface StdioServerHandle {
  readonly agent: KomaAcpAgentHandle;
  readonly connection: acp.AgentConnection;
  /** Resolves once the ACP stdio connection closes and all Koma sessions are detached. */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts the `koma-acp` adapter on stdio (newline-delimited JSON-RPC over stdin/stdout).
 * Diagnostics are written exclusively to stderr.
 */
export function serveStdio(
  options: KomaAcpOptions = {},
  io: {
    input?: Readable;
    output?: Writable;
  } = {},
): StdioServerHandle {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const agent = createKomaAcpAgent(options);

  const stream = acp.ndJsonStream(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    Readable.toWeb(input) as ReadableStream<Uint8Array>,
  );

  const connection = agent.app.connect(stream);
  const closed = connection.closed.finally(() => agent.close());

  return {
    agent,
    connection,
    closed,
    async close() {
      connection.close();
      await closed;
    },
  };
}
