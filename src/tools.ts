import type * as acp from "@agentclientprotocol/sdk";

export interface ToolDescriptor {
  title: string;
  name: string | null;
  kind: acp.ToolKind;
}

/**
 * How a tool call relates to agent spawning. `internal` is a Koma sub-agent
 * (minion) spawned by the `task` tool; `external` is an agent owned by another
 * harness (for example T3 Code's delegate/thread tools reached over MCP).
 */
export interface AgentSpawnInfo {
  origin: "internal" | "external";
  kind: "minion" | "agent";
  /** Internal minion: the Koma sub-agent definition name. */
  agent?: string;
  /** Internal minion: the task handed to the sub-agent. */
  task?: string;
  /** External agent: the MCP server that provides the tool. */
  server?: string;
  /** External agent: the concrete tool name. */
  tool?: string;
}

export interface ToolCallDescriptor extends ToolDescriptor {
  name: string;
  kind: acp.ToolKind;
  rawInput: unknown;
  locations: acp.ToolCallLocation[];
  agentSpawn: AgentSpawnInfo | null;
}

const SUBAGENT_APPROVAL_RE =
  /^sub-agent\s+#\d+\s+\([^)]+\)\s+wants to run\s+([a-zA-Z0-9_.-]+)(?::\s*(.*))?$/is;

const INTERNAL_SPAWN_TOOLS = new Set(["task"]);

const EXTERNAL_SPAWN_TOOL_RE =
  /^(?:delegate_task|spawn_agent|agent_spawn|create_agent|run_agent|delegate_agent|spawn_subagent|create_threads?|thread_launch|launch_thread|task_delegate)$/i;

/**
 * Infers an ACP ToolKind from a tool name or Koma approval reason.
 */
export function inferToolKind(text: string): acp.ToolKind {
  // Replace `_` and `-` with spaces so snake_case/kebab-case tool names like
  // `read_file`, `write_file`, `web_fetch`, and `browser_interact` match word boundaries.
  const normalized = text.toLowerCase().replace(/[_-]+/g, " ");
  if (/\b(bash|shell|exec|command|terminal|run command|git operator|git worktree)\b/.test(normalized)) {
    return "execute";
  }
  if (/\b(delete|remove|unlink|rm)\b/.test(normalized)) {
    return "delete";
  }
  if (/\b(move|rename|mv)\b/.test(normalized)) {
    return "move";
  }
  if (/\b(write|edit|patch|create|save|modify)\b/.test(normalized)) {
    return "edit";
  }
  if (/\b(read|view|cat|open|inspect|list dir)\b/.test(normalized)) {
    return "read";
  }
  if (/\b(search|grep|find|glob|ripgrep)\b/.test(normalized)) {
    return "search";
  }
  if (/\b(web fetch|web download|fetch|http|curl|browser)\b/.test(normalized)) {
    return "fetch";
  }
  return "other";
}

/**
 * Builds an ACP tool descriptor from Koma's `pending_approval` call ID and reason.
 */
export function describeApprovalGate(
  callId: string,
  reason: string | null,
): ToolDescriptor {
  const cleaned = reason?.trim() ?? "";
  if (!cleaned) {
    return {
      title: `Approve tool call (${callId})`,
      name: null,
      kind: "other",
    };
  }

  const subagentMatch = SUBAGENT_APPROVAL_RE.exec(cleaned);
  if (subagentMatch) {
    const toolName = subagentMatch[1] ?? null;
    const summary = truncateOneLine(cleaned, 120);
    return {
      title: summary,
      name: toolName,
      kind: inferToolKind(toolName ?? cleaned),
    };
  }

  const colonIdx = cleaned.indexOf(":");
  let inferredName: string | null = null;
  if (colonIdx > 0 && colonIdx <= 48) {
    const head = cleaned.slice(0, colonIdx).trim();
    if (/^[a-z][a-z0-9_.-]*$/i.test(head)) {
      inferredName = head;
    }
  }

  return {
    title: truncateOneLine(cleaned, 120),
    name: inferredName,
    kind: inferToolKind(inferredName ?? cleaned),
  };
}

/**
 * Creates a concise title and kind for a committed `role: "tool"` message observed
 * in Koma's state projection.
 */
export function describeToolMessage(content: string, index: number): ToolDescriptor {
  const firstLine = firstNonEmptyLine(content);
  if (!firstLine) {
    return {
      title: `Tool output #${index}`,
      name: null,
      kind: "other",
    };
  }

  // If the tool output looks like JSON with an error/status/tool field, keep it readable.
  if (firstLine.startsWith("{")) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const toolName =
        typeof parsed.tool === "string"
          ? parsed.tool
          : typeof parsed.name === "string"
            ? parsed.name
            : null;
      if (toolName) {
        return {
          title: `Tool: ${toolName}`,
          name: toolName,
          kind: inferToolKind(toolName),
        };
      }
      if (typeof parsed.error === "string") {
        return {
          title: truncateOneLine(`Tool error: ${parsed.error}`, 100),
          name: null,
          kind: "other",
        };
      }
    } catch {
      // Fall through to plain-text summary.
    }
  }

  return {
    title: truncateOneLine(firstLine, 100),
    name: null,
    kind: inferToolKind(firstLine),
  };
}

/**
 * Builds a full ACP descriptor for an assistant tool call: a readable
 * `name(args)` title, a ToolKind, parsed raw input, follow-along locations, and
 * an agent-spawn classification when the call launches a minion or an external
 * agent.
 */
export function describeToolCall(
  name: string,
  argsJson: string,
  index: number,
): ToolCallDescriptor {
  const toolName = name.trim() || `tool_${index}`;
  const args = parseToolArguments(argsJson);
  const signature = formatToolSignature(toolName, argsJson, args);
  return {
    title: signature,
    name: toolName,
    kind: inferToolKind(toolName || signature),
    rawInput: args,
    locations: toolCallLocations(toolName, args),
    agentSpawn: classifyAgentSpawn(toolName, args),
  };
}

/**
 * Splits an MCP tool name (`mcp__<server>__<tool>`) into its parts, or returns
 * `null` for a native tool.
 */
export function splitMcpToolName(
  name: string,
): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const boundary = rest.indexOf("__");
  if (boundary <= 0 || boundary === rest.length - 2) return null;
  return {
    server: rest.slice(0, boundary),
    tool: rest.slice(boundary + 2),
  };
}

/**
 * Classifies a tool call as an internal Koma minion spawn or an external agent
 * spawn. Returns `null` for ordinary tools.
 */
export function classifyAgentSpawn(
  name: string,
  args: unknown,
): AgentSpawnInfo | null {
  if (INTERNAL_SPAWN_TOOLS.has(name)) {
    const record = asRecord(args);
    const agent = stringValue(record.agent);
    const task = stringValue(record.prompt) ?? stringValue(record.task);
    return {
      origin: "internal",
      kind: "minion",
      ...(agent ? { agent } : {}),
      ...(task ? { task } : {}),
    };
  }

  const mcp = splitMcpToolName(name);
  if (mcp) {
    if (EXTERNAL_SPAWN_TOOL_RE.test(mcp.tool) || looksLikeExternalThreadTool(mcp)) {
      return { origin: "external", kind: "agent", server: mcp.server, tool: mcp.tool };
    }
    return null;
  }

  if (EXTERNAL_SPAWN_TOOL_RE.test(name)) {
    return { origin: "external", kind: "agent", tool: name };
  }
  return null;
}

/**
 * T3 Code-style MCP servers expose agent spawning as thread/delegation verbs.
 * Keep the match narrow so a random `mcp__*__get_agent_status` is not treated
 * as a spawn.
 */
function looksLikeExternalThreadTool(mcp: { server: string; tool: string }): boolean {
  if (!/^t3(?:-|_|$)/i.test(mcp.server)) return false;
  return /(delegate|spawn|thread|agent)/i.test(mcp.tool) &&
    /(delegate|spawn|create|launch|run)/i.test(mcp.tool);
}

/** True when a committed tool result should render as an ACP `failed` call. */
export function toolResultFailed(content: string): boolean {
  const text = content.trim();
  if (/^error\b/i.test(text) || /^blocked\b/i.test(text) || /^denied\b/i.test(text)) {
    return true;
  }
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.error !== undefined && parsed.error !== null && parsed.error !== false) {
        return true;
      }
      if (parsed.ok === false || parsed.success === false) return true;
    } catch {
      // Not JSON: fall through.
    }
  }
  return false;
}

function parseToolArguments(raw: string): unknown {
  const text = raw.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return raw;
  }
}

function formatToolSignature(name: string, argsJson: string, args: unknown): string {
  const inner = toolSignatureInner(name, asRecord(args)) ?? genericInner(args, argsJson);
  const flat = inner.replace(/\s+/g, " ").trim();
  const capped = flat.length <= 60 ? flat : `${flat.slice(0, 59)}…`;
  return `${name}(${capped})`;
}

function toolSignatureInner(
  name: string,
  args: Record<string, unknown>,
): string | null {
  const str = (key: string): string | null => stringValue(args[key]);
  const list = (key: string): string | null => {
    const value = args[key];
    if (!Array.isArray(value)) return null;
    const parts = value.filter((entry): entry is string => typeof entry === "string");
    return parts.length > 0 ? parts.join(" ") : null;
  };
  switch (name) {
    case "bash":
      return str("command");
    case "git_operator":
      return list("args");
    case "git_cred":
      return str("action") ? joinParts(str("action"), str("key")) : null;
    case "git_worktree":
      return str("action")
        ? joinParts(str("action"), str("path") ?? str("name") ?? str("branch"))
        : null;
    case "read":
    case "write":
    case "edit":
    case "delete":
    case "cd":
      return str("path");
    case "dir_list":
      return str("path") ?? list("paths");
    case "grep":
    case "glob":
      return str("pattern");
    case "web_fetch":
    case "web_download":
      return str("url");
    case "web_search":
    case "skill_find":
      return str("query");
    case "skill_load":
    case "skill_unload":
    case "skill_create":
    case "skill_modify":
      return str("name");
    case "remember":
      return str("slug") ?? str("description");
    case "forget":
    case "recall":
      return str("slug");
    case "task": {
      const agent = str("agent");
      if (!agent) return null;
      const task = str("prompt") ?? str("task");
      return task ? `${agent}: ${task}` : agent;
    }
    case "checklist": {
      const todos = args.todos;
      return Array.isArray(todos) ? `${todos.length} todos` : null;
    }
    case "bash_output":
    case "bash_kill":
      return str("job_id");
    case "task_output":
    case "task_kill":
      return primitiveValue(args.id);
    case "task_send": {
      const id = primitiveValue(args.agent_id);
      if (!id) return null;
      const message = str("message");
      return message ? `#${id}: ${message}` : `#${id}`;
    }
    default: {
      const mcp = splitMcpToolName(name);
      if (mcp) {
        return primitiveValue(args.query) ?? primitiveValue(args.prompt) ?? primitiveValue(args.path);
      }
      return null;
    }
  }
}

function genericInner(args: unknown, raw: string): string {
  if (isRecord(args)) {
    const parts: string[] = [];
    for (const value of Object.values(args)) {
      if (typeof value === "string") parts.push(value);
      else if (typeof value === "boolean" || typeof value === "number") parts.push(String(value));
      else if (Array.isArray(value)) {
        const joined = value.filter((entry) => typeof entry === "string").join(" ");
        if (joined) parts.push(joined);
      }
    }
    if (parts.length === 0) return raw;
    return parts.join(", ");
  }
  return raw;
}

function toolCallLocations(
  name: string,
  args: unknown,
): acp.ToolCallLocation[] {
  const record = asRecord(args);
  const paths: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.startsWith("/")) paths.push(value);
  };
  switch (name) {
    case "read":
    case "write":
    case "edit":
    case "delete":
    case "cd":
      push(record.path);
      break;
    case "dir_list": {
      push(record.path);
      if (Array.isArray(record.paths)) record.paths.forEach(push);
      break;
    }
    case "grep":
    case "glob":
      push(record.path);
      break;
    default:
      break;
  }
  const unique = [...new Set(paths)];
  return unique.map((path) => ({ path }));
}

function joinParts(first: string | null, second: string | null): string | null {
  if (!first) return second;
  return second ? `${first} ${second}` : first;
}

function primitiveValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function truncateOneLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}
