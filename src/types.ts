import type { ModelRoleName } from "@koma-community/sdk";

export type ApprovalMode = "ask" | "auto" | "reject";

export type SecondaryModelRoleName = Exclude<ModelRoleName, "main">;

export type RoleModelOverrides = Partial<Record<SecondaryModelRoleName, string>>;

export type LogLevel = "debug" | "info" | "warn" | "error";

export type KomaAcpLogger = (
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
) => void;

export interface KomaAcpOptions {
  /** Path to the installed `koma` executable. Defaults to `koma` on PATH. */
  executable?: string;
  /** Override arguments passed to the executable (default `['sdk', 'serve']`). Useful for tests. */
  adapterArgs?: readonly string[];
  /** Extra environment variables for the Koma SDK subprocesses. */
  env?: NodeJS.ProcessEnv;
  /** Default request timeout (ms) for Koma SDK calls. */
  timeoutMs?: number;
  /** Initial ACP session mode. Defaults to `"ask"`. */
  defaultMode?: ApprovalMode;
  /** Optional default Koma model slug/id passed to `create`. */
  defaultModelId?: string;
  /**
   * Optional per-role model overrides applied on new sessions (`planner`,
   * `compactor`, `safeguard`, `awareness`). Accepts a Koma model UUID,
   * `provider:model_id` (optionally with `@route`), `model_id`, display name,
   * `"inherit_main"` (planner/compactor/awareness), or `"unassigned"` (safeguard).
   */
  roleModels?: RoleModelOverrides;
  /**
   * Enable Koma's external tool approval channel so `koma-acp` can forward tool
   * gates via ACP `session/request_permission` and switch between `ask`, `auto`,
   * and `reject` live. Defaults to `true`. Set to `false` to enforce daemon-level
   * `{ plan: "forbid", approval: "reject" }` with no external approvals.
   */
  externalApprovals?: boolean;
  /** Emit debug logs to stderr when using the default logger. */
  debug?: boolean;
  /** Custom logger (must never write to stdout when serving ACP over stdio). */
  logger?: KomaAcpLogger;
  /** Agent version string reported in `initialize`. */
  version?: string;
}

export function createStderrLogger(debug = false): KomaAcpLogger {
  return (level, message, meta) => {
    if (level === "debug" && !debug) return;
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    process.stderr.write(`[koma-acp] [${level}] ${message}${suffix}\n`);
  };
}
