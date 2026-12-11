import type * as acp from "@agentclientprotocol/sdk";

/** A slash command the adapter answers itself instead of forwarding to Koma. */
export interface LocalCommand {
  name: string;
  args: string[];
}

/**
 * Commands advertised to the ACP client even when Koma exposes no skills.
 * `internet` is a reporting command: an ACP session always runs the full
 * internet tier, so there is nothing for the model to do.
 */
export const BUILTIN_COMMANDS: acp.AvailableCommand[] = [
  {
    name: "internet",
    description: "Show the internet tier (ACP sessions always run full)",
    input: { hint: "[full]" },
  },
];

/**
 * Parses a prompt that is exactly one slash command. Any additional non-empty
 * line means the user wrote a normal message that merely starts with `/`, so
 * it must be forwarded to Koma unchanged.
 */
export function parseLocalCommand(text: string): LocalCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;

  const lines = trimmed.split(/\r?\n/);
  if (lines.slice(1).some((line) => line.trim().length > 0)) return null;

  const [head, ...args] = (lines[0] ?? "").trim().split(/\s+/);
  const name = head?.slice(1).toLowerCase();
  if (!name) return null;
  return { name, args };
}

/**
 * Runs a parsed local command. Returns the assistant-visible reply, or `null`
 * when the command is not adapter-local.
 */
export function runLocalCommand(command: LocalCommand): string | null {
  switch (command.name) {
    case "internet":
      return internetReply(command.args);
    default:
      return null;
  }
}

function internetReply(args: readonly string[]): string {
  const target = (args[0] ?? "").toLowerCase();
  if (target === "" || target === "full") {
    return "Internet: full. ACP sessions always use the full internet tier, so there is nothing to change.";
  }
  if (target === "simple") {
    return "Internet: full. ACP sessions do not expose the simple tier; staying on full.";
  }
  return "Usage: /internet [full]. ACP sessions always use the full internet tier.";
}

/**
 * Merges built-in commands with Koma skills, keeping the first description for
 * a duplicated name (a skill can never shadow a built-in command).
 */
export function mergeAvailableCommands(
  builtins: readonly acp.AvailableCommand[],
  skills: readonly acp.AvailableCommand[],
): acp.AvailableCommand[] {
  const seen = new Set<string>();
  const merged: acp.AvailableCommand[] = [];
  for (const command of [...builtins, ...skills]) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    merged.push(command);
  }
  return merged;
}
