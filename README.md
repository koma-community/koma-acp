# koma-acp

An [Agent Client Protocol (ACP)](https://agentclientprotocol.com) adapter for [Koma](https://koma.run), built with `@koma-community/sdk` and `@agentclientprotocol/sdk` (ACP v1).

`koma-acp` lets any ACP-compatible client (such as **Zed**, **T3 Code**, Neovim, Emacs, or JetBrains IDEs) drive an installed `koma` binary over stdio JSON-RPC 2.0.

## Architecture

```text
ACP Client (Zed / T3 Code / IDE)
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

## Features

- **Full ACP v1 session lifecycle**: `initialize`, `session/new`, `session/load` (with transcript replay), `session/resume`, `session/list` (coding sessions only), `session/close`, and `session/delete`.
- **Real-time streaming**: bridges Koma `output_append` and `state` snapshots into ordered ACP `agent_message_chunk` notifications with automatic deduplication and `event_overflow` resync.
- **Interactive tool approvals & modes**:
  - `ask` *(default)* — forwards Koma's external tool gates to the ACP client via `session/request_permission` (`Allow once`, `Allow all in session`, `Reject`, `Reject all in session`).
  - `auto` — automatically approves tool gates in the current session.
  - `reject` — denies approval-requiring tool gates.
  - Supports instant switching via `session/set_mode` and `session/set_config_option`.
- **Dynamic configuration options**:
  - `mode` (approval mode)
  - `model` (reads Koma's configured models via `config.get` and switches user-provider Main models live via `session.configure`)
  - `thought_level` (reads & updates Koma's reasoning effort via `config.effort.get` / `config.effort.set`)
- **Rich prompt inputs**: handles ACP `text`, base64 `image` blocks (materialized as temporary image files ingested by Koma and cleaned up after submit), embedded `resource` blocks (as Koma `pasted_text` or image attachments), and `resource_link` blocks.
- **Turn cancellation**: maps ACP `session/cancel` to Koma `session.interrupt(turn_id)` and cancels pending permission requests.
- **Skills & metadata**: advertises effective Koma skills via `available_commands_update`, plus post-turn `usage_update` and `session_info_update`.

## Prerequisites

- **Node.js >= 22**
- An installed SDK-capable **`koma`** executable (`koma sdk --help` should succeed)

## Install from Git

On the machine that runs the agent, configure Koma with your provider and model, then run:

```sh
koma sdk --help
git clone https://github.com/koma-community/koma-acp.git
cd koma-acp
npm ci
npm run build
npm link
koma-acp --version
```

Keep the checkout in place while using the linked command. The lockfile uses the SDK tarball included in this repository.

## T3 Code

1. On the T3 Code server, run `command -v koma-acp` to find the installed executable.
2. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Enter **Koma** as the display name, paste the executable path, and leave the arguments empty.
4. Save the provider, open a project, and select **Koma** for a new thread.

If the server cannot find Koma, add `--koma` and the absolute path printed by `command -v koma` as two separate arguments. [T3 Code ACP guide](https://t3.codes/docs/providers-acp)

## Zed

Open **Agent Settings → External Agents → Add Agent → Add Custom Agent**. Merge this entry into your settings:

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

Save the settings, open the Agent Panel, and select **Koma** from the new-thread menu. If Zed cannot find the adapter, set `command` to the absolute path printed by `command -v koma-acp`. If it cannot find Koma, set `args` to `["--koma", "/absolute/path/to/koma"]`. Both editors need Node.js 22+ on their process PATH. [Zed external agents guide](https://zed.dev/docs/ai/external-agents)

## CLI Usage

```bash
koma-acp [options]
```

| Flag | Env var | Default | Description |
| --- | --- | --- | --- |
| `--koma <path>` | `KOMA_EXECUTABLE` | `koma` | Path to the `koma` executable |
| `--mode <ask\|auto\|reject>` | `KOMA_ACP_MODE` | `ask` | Initial session approval mode |
| `--model <model-id>` | `KOMA_ACP_MODEL` | *(Koma default)* | Default model ID for new sessions |
| `--no-external-approvals` | — | `false` | Enforce daemon-level `approval: "reject"` with `external_approvals: false` |
| `--timeout-ms <ms>` | — | *(SDK default)* | Timeout for Koma SDK calls |
| `--debug` | `KOMA_ACP_DEBUG=1` | `false` | Write debug diagnostics to `stderr` |

> **Note:** `stdout` is reserved exclusively for ACP JSON-RPC frames. All diagnostics are written to `stderr`.

### Programmatic Usage

```ts
import { createKomaAcpAgent, serveStdio } from "@koma-community/koma-acp";

// Serve directly over stdin/stdout:
const server = serveStdio({
  executable: "/path/to/koma",
  defaultMode: "ask",
});
await server.closed;

// Or wire the ACP AgentApp to any custom ACP Stream:
const handle = createKomaAcpAgent({ executable: "/path/to/koma" });
const connection = handle.app.connect(customStream);
await connection.closed;
await handle.close();
```

## Refreshing the Vendored `@koma-community/sdk`

`@koma-community/sdk` is vendored as a prebuilt tarball in `vendor/koma-community-sdk-0.1.0.tgz` so `koma-acp` builds and installs cleanly without mutating the `../koma` repository. When `../koma-sdk` changes, refresh the tarball with:

```bash
npm run sync-sdk
npm ci
npm run build
```

## Testing

```bash
npm test
```

Tests run against an in-repo deterministic fake Koma SDK adapter (`test/fake-koma-adapter.mjs`) using `@agentclientprotocol/sdk`'s `client()` builder, verifying the entire ACP v1 wire lifecycle without requiring live LLM provider credentials.

## Publishing to npm

Use an npm account with two-factor authentication and publish access to the `koma-community` organization. For the initial release, run `npm login`, `npm ci`, `npm test`, and `npm publish --access public` from this repository. Publish the SDK before the ACP adapter.

For subsequent releases, open the npm package settings and add a GitHub Actions trusted publisher. Set the organization to `koma-community`, repository to `koma-acp`, and workflow filename to `publish.yml`. Leave the environment empty and enable direct publishing. Configure this when you are ready to release the next version. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

On an up-to-date `main`, run `npm version patch` and `git push --follow-tags origin main`. Pull requests and pushes to main run tests. A version tag such as `v0.1.1` also publishes the tested tarball after the tag matches the package version.

## License

Koma ACP is licensed under the [Apache License, Version 2.0](LICENSE).
