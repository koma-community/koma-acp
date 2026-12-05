import type * as acp from "@agentclientprotocol/sdk";

export interface ToolDescriptor {
  title: string;
  name: string | null;
  kind: acp.ToolKind;
}

const SUBAGENT_APPROVAL_RE =
  /^sub-agent\s+#\d+\s+\([^)]+\)\s+wants to run\s+([a-zA-Z0-9_.-]+)(?::\s*(.*))?$/is;

/**
 * Infers an ACP ToolKind from a tool name or Koma approval reason.
 */
export function inferToolKind(text: string): acp.ToolKind {
  // Replace `_` and `-` with spaces so snake_case/kebab-case tool names like
  // `read_file`, `write_file`, `web_fetch`, and `browser_interact` match word boundaries.
  const normalized = text.toLowerCase().replace(/[_-]+/g, " ");
  if (
    /\b(bash|shell|exec|command|terminal|run command|git operator|git worktree)\b/.test(normalized)
  ) {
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
