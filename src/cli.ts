#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isApprovalMode } from "./config.js";
import { serveStdio } from "./index.js";
import {
  createStderrLogger,
  type ApprovalMode,
  type KomaAcpOptions,
  type RoleModelOverrides,
} from "./types.js";

const PACKAGE_VERSION = readPackageVersion();

const HELP_TEXT = `koma-acp v${PACKAGE_VERSION} — Agent Client Protocol (ACP) adapter for Koma

Usage:
  koma-acp [options]

Options:
  --koma <path>                Path to the koma executable (env: KOMA_EXECUTABLE, default: koma)
  --mode <ask|auto|reject>     Initial approval mode (env: KOMA_ACP_MODE, default: ask)
  --model <model-id>           Default Koma Main model id for new sessions (env: KOMA_ACP_MODEL)
  --planner-model <model>      Planner role model override for new sessions (env: KOMA_ACP_PLANNER_MODEL)
  --compactor-model <model>    Compactor role model override for new sessions (env: KOMA_ACP_COMPACTOR_MODEL)
  --safeguard-model <model>    Safeguard (guardrails) model override for new sessions (env: KOMA_ACP_SAFEGUARD_MODEL)
  --awareness-model <model>    Awareness role model override for new sessions (env: KOMA_ACP_AWARENESS_MODEL)
  --no-external-approvals      Disable Koma external approvals (forces daemon reject policy)
  --timeout-ms <ms>            Koma SDK request timeout in milliseconds
  --debug                      Enable debug logging on stderr (env: KOMA_ACP_DEBUG=1)
  -v, --version                Print version and exit
  -h, --help                   Print this help text and exit

Transport:
  Speaks ACP v1 (newline-delimited JSON-RPC 2.0) on stdin/stdout.
  All logs and diagnostics are written strictly to stderr.
`;

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export interface ParsedCli {
  action: "serve" | "help" | "version";
  options: KomaAcpOptions;
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCli {
  let executable = env.KOMA_EXECUTABLE?.trim() || undefined;
  let defaultModelId = env.KOMA_ACP_MODEL?.trim() || undefined;
  const roleModels: RoleModelOverrides = {
    ...(env.KOMA_ACP_PLANNER_MODEL?.trim() ? { planner: env.KOMA_ACP_PLANNER_MODEL.trim() } : {}),
    ...(env.KOMA_ACP_COMPACTOR_MODEL?.trim()
      ? { compactor: env.KOMA_ACP_COMPACTOR_MODEL.trim() }
      : {}),
    ...(env.KOMA_ACP_SAFEGUARD_MODEL?.trim()
      ? { safeguard: env.KOMA_ACP_SAFEGUARD_MODEL.trim() }
      : {}),
    ...(env.KOMA_ACP_AWARENESS_MODEL?.trim()
      ? { awareness: env.KOMA_ACP_AWARENESS_MODEL.trim() }
      : {}),
  };
  let debug = env.KOMA_ACP_DEBUG === "1" || env.KOMA_ACP_DEBUG === "true";
  let externalApprovals = true;
  let timeoutMs: number | undefined;

  let defaultMode: ApprovalMode = "ask";
  const envMode = env.KOMA_ACP_MODE?.trim();
  if (envMode) {
    if (!isApprovalMode(envMode)) {
      throw new Error(`Invalid KOMA_ACP_MODE "${envMode}". Expected ask, auto, or reject.`);
    }
    defaultMode = envMode;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "-h":
      case "--help":
        return { action: "help", options: {} };
      case "-v":
      case "--version":
        return { action: "version", options: {} };
      case "--debug":
        debug = true;
        break;
      case "--no-external-approvals":
        externalApprovals = false;
        defaultMode = "reject";
        break;
      case "--koma": {
        const value = argv[++i];
        if (!value) throw new Error("--koma requires a path argument");
        executable = value;
        break;
      }
      case "--mode": {
        const value = argv[++i];
        if (!value || !isApprovalMode(value)) {
          throw new Error(`--mode requires one of: ask, auto, reject (got "${value ?? ""}")`);
        }
        defaultMode = value;
        break;
      }
      case "--model": {
        const value = argv[++i];
        if (!value) throw new Error("--model requires a model id argument");
        defaultModelId = value;
        break;
      }
      case "--planner-model": {
        const value = argv[++i];
        if (!value) throw new Error("--planner-model requires a model argument");
        roleModels.planner = value;
        break;
      }
      case "--compactor-model": {
        const value = argv[++i];
        if (!value) throw new Error("--compactor-model requires a model argument");
        roleModels.compactor = value;
        break;
      }
      case "--safeguard-model": {
        const value = argv[++i];
        if (!value) throw new Error("--safeguard-model requires a model argument");
        roleModels.safeguard = value;
        break;
      }
      case "--awareness-model": {
        const value = argv[++i];
        if (!value) throw new Error("--awareness-model requires a model argument");
        roleModels.awareness = value;
        break;
      }
      case "--timeout-ms": {
        const value = argv[++i];
        const parsed = Number(value);
        if (!value || !Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`--timeout-ms requires a positive number (got "${value ?? ""}")`);
        }
        timeoutMs = parsed;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!externalApprovals && defaultMode !== "reject") {
    throw new Error("--no-external-approvals cannot be combined with --mode ask or auto");
  }

  return {
    action: "serve",
    options: {
      executable,
      defaultMode,
      defaultModelId,
      ...(Object.keys(roleModels).length > 0 ? { roleModels } : {}),
      externalApprovals,
      timeoutMs,
      debug,
      version: PACKAGE_VERSION,
    },
  };
}

async function main(): Promise<void> {
  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(process.argv.slice(2), process.env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n\n${HELP_TEXT}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.action === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (parsed.action === "version") {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }

  const logger = createStderrLogger(Boolean(parsed.options.debug));
  const server = serveStdio({ ...parsed.options, logger });

  const shutdown = (signal: string) => {
    logger("info", `Received ${signal}; shutting down koma-acp`);
    void server.close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  logger("debug", "koma-acp listening on stdio");
  await server.closed;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[koma-acp] [error] Fatal error: ${msg}\n`);
    process.exit(1);
  });
}
