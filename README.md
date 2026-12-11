# @koma-community/koma-acp

[![Test and publish](https://github.com/koma-community/koma-acp/actions/workflows/publish.yml/badge.svg)](https://github.com/koma-community/koma-acp/actions/workflows/publish.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

An [Agent Client Protocol (ACP v1)](https://agentclientprotocol.com) adapter for [Koma](https://koma.run), powered by [`@koma-community/sdk`](https://github.com/koma-community/sdk) and [`@agentclientprotocol/sdk`](https://github.com/agentclientprotocol/typescript-sdk).

`koma-acp` lets any ACP-compatible client—such as **T3 Code**, **Zed**, Neovim, Emacs, or JetBrains IDEs—drive an installed `koma` executable over newline-delimited JSON-RPC 2.0 (`stdio`).

## Prerequisites

- **Node.js 22 or newer**
- An installed, SDK-capable **`koma`** executable configured with at least one model provider:
  - **macOS / Linux:** `curl -fsSL https://koma.run/install.sh | sh`
  - **Windows (PowerShell):** `irm https://koma.run/install.ps1 | iex`

Verify Koma before setting up the adapter:

```sh
koma --version
koma sdk --help
```

## Installation

### From npm

```sh
npm install -g @koma-community/koma-acp
koma-acp --version
```

### From Git

```sh
git clone https://github.com/koma-community/koma-acp.git
cd koma-acp
npm ci
npm run build
npm link
koma-acp --version
```

Keep the cloned directory in place while using `npm link`. The repository's `package-lock.json` resolves `@koma-community/sdk` from the vendored tarball under `vendor/`.

## Client Setup

### T3 Code

1. On the machine running the T3 Code server, locate the executable:
   ```sh
   command -v koma-acp
   ```
2. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Set the display name to **Koma**, paste the path to `koma-acp` (or `koma-acp` if it is on the server's `PATH`), and leave arguments empty.
4. Save the provider, open a project, and select **Koma** when creating a new thread.

If T3 Code cannot find `koma`, add `--koma` and the absolute path from `command -v koma` as two separate arguments. See the [T3 Code ACP guide](https://t3.codes/docs/providers-acp).

### Zed

Open **Agent Settings → External Agents → Add Agent → Add Custom Agent**, or merge the following entry into your Zed `settings.json`:

```json
{
  "agent_servers": {
    "Koma": {
      "type": "custom",
      "command": "koma-acp",
      "args": []
    }
  }
}
```

Save settings, open the Agent Panel, and choose **Koma** from the new-thread menu. If Zed cannot locate `koma-acp`, set `"command"` to the full path from `command -v koma-acp`. If it cannot locate `koma`, set `"args"` to `["--koma", "/absolute/path/to/koma"]`. See the [Zed external agents guide](https://zed.dev/docs/ai/external-agents).

> **Using `nvm` or another Node version manager?**
> Editors and background servers often launch with a non-interactive `PATH` that points to an older default `node`. Make sure Node.js 22+ is the default (`nvm alias default 22`), or launch `dist/cli.js` with an explicit Node 22+ binary / wrapper script.

## Features

- **Full ACP v1 session lifecycle** — `initialize`, `session/new`, `session/load` (with transcript replay), `session/resume`, `session/list` (coding sessions only), `session/close`, and `session/delete`.
- **Real-time streaming** — translates Koma `output_append` deltas and `state` snapshots into ordered ACP `agent_message_chunk` updates with deduplication and automatic `event_overflow` resync.
- **Structured tool calls** — Koma's assistant `tool_calls` and `tool` results become ACP `tool_call` / `tool_call_update` updates with the real tool name, a `name(args)` title, a `ToolKind`, parsed `rawInput`, follow-along `locations`, and the paired `rawOutput`.
- **Sub-agents vs external agents** — internal Koma minions (`task` calls) are announced as ACP child sessions with `subagent_update` and referenced from the spawn call; external agent spawns (for example T3 Code's `mcp__t3-code__delegate_task`) are tagged as `external` in `_meta.koma.agentSpawn`, so a harness can tell the two apart.
- **Local slash commands** — `/internet` is answered by the adapter and never sent to the model. New and resumed ACP sessions request Koma's `full` internet tier (when the installed Koma exposes `config.internet.set`).
- **Interactive tool approvals & modes** — instant switching via `session/set_mode` and `session/set_config_option`:
  - `ask` *(default)* — forwards Koma's external tool gates to the client through `session/request_permission` (`Allow once`, `Allow all in session`, `Reject`, `Reject all in session`).
  - `auto` — automatically approves tool gates for the rest of the session.
  - `reject` — denies approval-requiring tool gates.
- **Live session configuration options**:
  - `mode` — approval mode (`ask`, `auto`, `reject`)
  - `model` — lists configured Koma models via `config.get` and switches user-owned provider Main models via `session.configure`
  - `thought_level` — reads and updates Koma reasoning effort via `config.effort.get` / `config.effort.set`
  - `planner_model` — assigns or unassigns Koma's Planner model (`category: "model_config"`, inherits Main via `inherit_main` when unassigned)
  - `compactor_model` — assigns or unassigns Koma's Compactor model (`category: "model_config"`, inherits Main via `inherit_main` when unassigned)
  - `safeguard_model` — assigns or unassigns Koma's Safeguard / guardrails classifier model (`category: "model_config"`, fails closed via `unassigned` and never inherits Main)
  - `awareness_model` — assigns or unassigns Koma's project Awareness model (`category: "model_config"`, inherits Main via `inherit_main` when unassigned)
- **Rich prompt inputs** — supports ACP `text`, base64 `image` blocks (written to temporary files ingested by Koma and cleaned up after each turn), embedded `resource` blocks (`pasted_text` or `image_file`), and `resource_link` blocks.
- **Cancellation** — maps ACP `session/cancel` to Koma `session.interrupt(turn_id)` and aborts pending permission prompts.
- **Skills & metadata** — advertises effective Koma skills through `available_commands_update`, plus post-turn `usage_update` and `session_info_update`.

## Architecture

```text
ACP Client (T3 Code / Zed / IDE)
       │  ACP v1 (newline-delimited JSON-RPC 2.0 over stdin/stdout)
       ▼
   koma-acp
       │  @koma-community/sdk (JSONL protocol v1 over stdio)
       ▼
installed `koma sdk serve`
       │  Koma daemon IPC
       ▼
Koma coding session daemon (agent, tools, persistence)
```

## CLI Usage

```sh
koma-acp [options]
```

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--koma <path>` | `KOMA_EXECUTABLE` | `koma` | Path to the `koma` executable |
| `--mode <ask\|auto\|reject>` | `KOMA_ACP_MODE` | `ask` | Initial session approval mode |
| `--model <model-id>` | `KOMA_ACP_MODEL` | *(Koma default)* | Default Koma Main model ID for new sessions |
| `--planner-model <model>` | `KOMA_ACP_PLANNER_MODEL` | *(Koma config)* | Planner role model override for new sessions (UUID, `provider:model_id[@route]`, `model_id`, name, or `inherit_main`) |
| `--compactor-model <model>` | `KOMA_ACP_COMPACTOR_MODEL` | *(Koma config)* | Compactor role model override for new sessions (same formats, or `inherit_main`) |
| `--safeguard-model <model>` | `KOMA_ACP_SAFEGUARD_MODEL` | *(Koma config)* | Safeguard (guardrails) model override for new sessions (same formats, or `unassigned`) |
| `--awareness-model <model>` | `KOMA_ACP_AWARENESS_MODEL` | *(Koma config)* | Awareness role model override for new sessions (same formats, or `inherit_main`) |
| `--no-external-approvals` | — | `false` | Enforce daemon-level `approval: "reject"` with `external_approvals: false` |
| `--timeout-ms <ms>` | — | *(SDK default)* | Timeout for Koma SDK calls in milliseconds |
| `--debug` | `KOMA_ACP_DEBUG=1` | `false` | Write debug diagnostics to `stderr` |
| `-v`, `--version` | — | — | Print version and exit |
| `-h`, `--help` | — | — | Print help text and exit |

> **Transport note:** `stdout` carries ACP JSON-RPC frames exclusively. All logs and diagnostics are written to `stderr`.

## Programmatic Usage

```ts
import { createKomaAcpAgent, serveStdio } from "@koma-community/koma-acp";

// Serve directly over stdin/stdout:
const server = serveStdio({
  executable: "/path/to/koma",
  defaultMode: "ask",
});
await server.closed;

// Or attach the ACP AgentApp to any custom ACP Stream:
const handle = createKomaAcpAgent({ executable: "/path/to/koma" });
const connection = handle.app.connect(customStream);
await connection.closed;
await handle.close();
```

## Development

### Testing & Typechecking

```sh
npm run typecheck
npm test
```

Tests run against a deterministic in-repo fake Koma SDK adapter ([`test/fake-koma-adapter.mjs`](test/fake-koma-adapter.mjs)) driven by `@agentclientprotocol/sdk`'s `client()` builder, verifying the full ACP v1 wire protocol without live LLM credentials.

### Refreshing the Vendored `@koma-community/sdk`

For local development and CI before `@koma-community/sdk` is published on npm, `package-lock.json` points to [`vendor/koma-community-sdk-0.1.0.tgz`](vendor/koma-community-sdk-0.1.0.tgz). The `vendor/` directory is excluded from the published npm tarball (`files` only ships `dist` and `README.md`).

To rebuild and refresh the tarball from a sibling [`../koma-sdk`](https://github.com/koma-community/sdk) checkout without mutating it:

```sh
npm run sync-sdk
npm ci
npm test
```

You can also pass a custom SDK checkout path: `node scripts/sync-koma-sdk.mjs /path/to/koma-sdk`.

## Publishing to npm

Requires an npm account with two-factor authentication (2FA) and publish permissions in the `koma-community` npm organization. **Publish `@koma-community/sdk` first**, because `@koma-community/koma-acp` depends on it.

1. **Initial release (manual):**
   ```sh
   npm login
   npm ci && npm test
   npm publish --access public
   ```
2. **Configure Trusted Publishing for future releases:**
   In the npm package settings for `@koma-community/koma-acp` → **Trusted publishing → GitHub Actions**, configure:

   | Field | Value |
   | --- | --- |
   | Organization | `koma-community` |
   | Repository | `koma-acp` |
   | Workflow filename | `publish.yml` |
   | Environment | *(leave empty)* |

   Enable direct `npm publish`. See [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/).
3. **Subsequent releases (automated via tag):**
   ```sh
   git pull --ff-only
   npm version patch
   git push --follow-tags origin main
   ```
   Pull requests and pushes to `main` run tests; pushing a `v*` tag matching `package.json` tests, verifies installation against npm, and publishes via OIDC.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
