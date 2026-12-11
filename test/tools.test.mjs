import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk";
import { SdkError } from "@koma-community/sdk";
import { parseCliArgs } from "../dist/cli.js";
import { mergeAvailableCommands, parseLocalCommand, runLocalCommand } from "../dist/commands.js";
import { toAcpError } from "../dist/errors.js";
import {
  classifyAgentSpawn,
  describeApprovalGate,
  describeToolCall,
  describeToolMessage,
  inferToolKind,
  splitMcpToolName,
  toolResultFailed,
} from "../dist/tools.js";

test("inferToolKind categorizes common Koma tools", () => {
  assert.equal(inferToolKind("bash: ls -la"), "execute");
  assert.equal(inferToolKind("write: src/app.ts"), "edit");
  assert.equal(inferToolKind("delete file /tmp/a"), "delete");
  assert.equal(inferToolKind("web_fetch https://example.com"), "fetch");
  assert.equal(inferToolKind("grep pattern"), "search");
  assert.equal(inferToolKind("read_file README.md"), "read");
  assert.equal(inferToolKind("mystery"), "other");
});

test("describeApprovalGate parses standard and sub-agent approval reasons", () => {
  const std = describeApprovalGate("call-1", "bash: rm -rf ./build");
  assert.equal(std.name, "bash");
  assert.equal(std.kind, "execute");
  assert.equal(std.title, "bash: rm -rf ./build");

  const sub = describeApprovalGate(
    "subagent-2:c1",
    "sub-agent #2 (scout) wants to run git_operator: push origin main",
  );
  assert.equal(sub.name, "git_operator");
  assert.equal(sub.kind, "execute");
  assert.match(sub.title, /sub-agent #2/);
});

test("describeToolMessage summarizes JSON and plain tool output", () => {
  const jsonDesc = describeToolMessage('{"tool":"read_file","ok":true}', 1);
  assert.equal(jsonDesc.name, "read_file");
  assert.equal(jsonDesc.kind, "read");

  const plainDesc = describeToolMessage("\n   hello world\nsecond line", 2);
  assert.equal(plainDesc.title, "hello world");
});

test("describeToolCall builds ACP metadata and classifies agent spawns", () => {
  const read = describeToolCall("read", '{"path":"/tmp/a.txt"}', 1);
  assert.equal(read.title, "read(/tmp/a.txt)");
  assert.equal(read.kind, "read");
  assert.deepEqual(read.rawInput, { path: "/tmp/a.txt" });
  assert.deepEqual(read.locations, [{ path: "/tmp/a.txt" }]);
  assert.equal(read.agentSpawn, null);

  const minion = describeToolCall(
    "task",
    '{"agent":"researcher","prompt":"find docs","run_in_background":false}',
    2,
  );
  assert.match(minion.title, /^task\(researcher: find docs\)$/);
  assert.deepEqual(minion.agentSpawn, {
    origin: "internal",
    kind: "minion",
    agent: "researcher",
    task: "find docs",
  });

  const external = describeToolCall(
    "mcp__t3-code__delegate_task",
    '{"task":"build the app"}',
    3,
  );
  assert.equal(external.agentSpawn.origin, "external");
  assert.equal(external.agentSpawn.kind, "agent");
  assert.equal(external.agentSpawn.server, "t3-code");
  assert.equal(external.agentSpawn.tool, "delegate_task");

  // Messaging a minion is not spawning one.
  assert.equal(classifyAgentSpawn("task_send", { agent_id: 1 }), null);
  assert.equal(classifyAgentSpawn("mcp__t3-code__t3_thread_read", {}), null);
  assert.deepEqual(splitMcpToolName("mcp__srv__tool"), { server: "srv", tool: "tool" });
  assert.equal(splitMcpToolName("bash"), null);
});

test("toolResultFailed recognizes Koma error envelopes", () => {
  assert.equal(toolResultFailed("error: permission denied"), true);
  assert.equal(toolResultFailed('{"error":"approval_rejected","executed":false}'), true);
  assert.equal(toolResultFailed('{"ok":false}'), true);
  assert.equal(toolResultFailed("a.txt\n(exit 0)"), false);
});

test("slash commands: /internet is adapter-local, multi-line text is not", () => {
  assert.deepEqual(parseLocalCommand("  /Internet  full "), { name: "internet", args: ["full"] });
  assert.equal(parseLocalCommand("/internet full\nand then run tests"), null);
  assert.equal(parseLocalCommand("hello"), null);
  assert.equal(runLocalCommand(parseLocalCommand("/skill review-diff")), null);

  for (const text of ["/internet", "/internet full", "/internet simple"]) {
    const reply = runLocalCommand(parseLocalCommand(text));
    assert.match(reply, /full/i, text);
  }
  assert.match(runLocalCommand(parseLocalCommand("/internet turbo")), /Usage:/);

  const merged = mergeAvailableCommands(
    [{ name: "internet", description: "builtin" }],
    [
      { name: "internet", description: "skill shadow" },
      { name: "review-diff", description: "skill" },
    ],
  );
  assert.deepEqual(merged.map((c) => c.name), ["internet", "review-diff"]);
  assert.equal(merged[0].description, "builtin");
});

test("toAcpError maps Koma SdkError codes to ACP JSON-RPC error codes", () => {
  const notFound = toAcpError(new SdkError("not_found", "unknown session"), {
    sessionId: "sess-1",
  });
  assert.ok(notFound instanceof RequestError);
  assert.equal(notFound.code, -32002);
  assert.deepEqual(notFound.data, { sessionId: "sess-1" });

  const invalid = toAcpError(new SdkError("invalid_input", "bad cwd"));
  assert.equal(invalid.code, -32602);

  const unsupported = toAcpError(new SdkError("unsupported_method", "no", "not_sent", undefined, "usage.query"));
  assert.equal(unsupported.code, -32601);
});

test("parseCliArgs parses flags and env defaults accurately", () => {
  const res = parseCliArgs(
    ["--koma", "/opt/koma", "--mode", "auto", "--model", "claude-sonnet", "--timeout-ms", "45000", "--debug"],
    {},
  );
  assert.equal(res.action, "serve");
  assert.equal(res.options.executable, "/opt/koma");
  assert.equal(res.options.defaultMode, "auto");
  assert.equal(res.options.defaultModelId, "claude-sonnet");
  assert.equal(res.options.roleModels, undefined);
  assert.equal(res.options.timeoutMs, 45000);
  assert.equal(res.options.debug, true);
  assert.equal(res.options.externalApprovals, true);

  const envRoles = parseCliArgs([], {
    KOMA_ACP_PLANNER_MODEL: "openai:o3",
    KOMA_ACP_COMPACTOR_MODEL: "gpt-4.1-mini",
    KOMA_ACP_SAFEGUARD_MODEL: "unassigned",
    KOMA_ACP_AWARENESS_MODEL: "inherit_main",
  });
  assert.deepEqual(envRoles.options.roleModels, {
    planner: "openai:o3",
    compactor: "gpt-4.1-mini",
    safeguard: "unassigned",
    awareness: "inherit_main",
  });

  const cliOverride = parseCliArgs(
    [
      "--planner-model",
      "anthropic:claude-opus",
      "--compactor-model",
      "alpha-mini",
      "--safeguard-model",
      "clf-1",
      "--awareness-model",
      "fast-aware",
    ],
    {
      KOMA_ACP_PLANNER_MODEL: "ignored",
    },
  );
  assert.deepEqual(cliOverride.options.roleModels, {
    planner: "anthropic:claude-opus",
    compactor: "alpha-mini",
    safeguard: "clf-1",
    awareness: "fast-aware",
  });

  assert.throws(
    () => parseCliArgs(["--no-external-approvals", "--mode", "ask"], {}),
    /cannot be combined/,
  );
});
