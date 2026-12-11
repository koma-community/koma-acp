import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import { createKomaAcpAgent, serveStdio } from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_ADAPTER = join(__dirname, "fake-koma-adapter.mjs");

function makeHarness(extraOptions = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), "koma-acp-e2e-"));
  const stateFile = join(tempDir, "state.json");
  const workspaceDir = tempDir;

  const handle = createKomaAcpAgent({
    executable: process.execPath,
    adapterArgs: [FAKE_ADAPTER],
    env: { ...process.env, FAKE_KOMA_STATE_FILE: stateFile },
    logger: () => {},
    ...extraOptions,
  });

  const cleanup = async () => {
    await handle.close();
    rmSync(tempDir, { recursive: true, force: true });
  };

  return { handle, workspaceDir, stateFile, cleanup };
}

test("ACP initialize, session/new, streaming prompt, skills, usage, and session_info", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];

  const clientApp = acp
    .client({ name: "test-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params);
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      const init = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      });

      assert.equal(init.protocolVersion, acp.PROTOCOL_VERSION);
      assert.equal(init.agentInfo?.name, "koma-acp");
      assert.equal(init.agentCapabilities?.loadSession, true);
      assert.equal(init.agentCapabilities?.promptCapabilities?.image, true);
      assert.ok(init.agentCapabilities?.sessionCapabilities?.list);
      assert.ok(init.agentCapabilities?.sessionCapabilities?.delete);
      assert.ok(init.agentCapabilities?.sessionCapabilities?.resume);
      assert.ok(init.agentCapabilities?.sessionCapabilities?.close);

      const created = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });
      assert.ok(created.sessionId);
      assert.equal(created.modes?.currentModeId, "ask");
      assert.deepEqual(
        created.modes?.availableModes.map((m) => m.id),
        ["ask", "auto", "reject"],
      );

      const optionIds = (created.configOptions ?? []).map((o) => o.id);
      assert.deepEqual(optionIds, [
        "mode",
        "model",
        "thought_level",
        "planner_model",
        "compactor_model",
        "safeguard_model",
        "awareness_model",
      ]);

      const byId = new Map((created.configOptions ?? []).map((o) => [o.id, o]));
      assert.equal(byId.get("model")?.category, "model");
      for (const roleConfigId of [
        "planner_model",
        "compactor_model",
        "safeguard_model",
        "awareness_model",
      ]) {
        assert.equal(byId.get(roleConfigId)?.category, "model_config");
      }
      assert.equal(byId.get("planner_model")?.currentValue, "inherit_main");
      assert.equal(byId.get("compactor_model")?.currentValue, "inherit_main");
      assert.equal(byId.get("safeguard_model")?.currentValue, "unassigned");
      assert.equal(byId.get("awareness_model")?.currentValue, "inherit_main");

      const promptRes = await agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "ping" }],
      });
      assert.equal(promptRes.stopReason, "end_turn");

      const assistantText = updates
        .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.update.content.type === "text" ? u.update.content.text : ""))
        .join("");
      assert.equal(assistantText, "Hello from Koma! (ping)");

      const usageUpdate = updates.find((u) => u.update.sessionUpdate === "usage_update");
      assert.ok(usageUpdate, "expected post-turn usage_update");
      assert.equal(usageUpdate.update.used, 1200);
      assert.equal(usageUpdate.update.size, 128000);
      assert.equal(usageUpdate.update.cost?.amount, 0.0125);

      const infoUpdate = updates.find((u) => u.update.sessionUpdate === "session_info_update");
      assert.equal(infoUpdate?.update.title, "Demo Session Title");

      const commandsUpdate = updates.find(
        (u) => u.update.sessionUpdate === "available_commands_update",
      );
      assert.ok(commandsUpdate, "expected available_commands_update from Koma skills");
      assert.deepEqual(
        commandsUpdate.update.availableCommands.map((c) => c.name),
        ["internet", "review-diff"],
      );
    });
  } finally {
    await cleanup();
  }
});

test("ACP interactive tool approvals (allow_once, allow_always -> auto, reject mode)", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];
  const permissionRequests = [];
  let nextDecision = "allow_once";

  const clientApp = acp
    .client({ name: "approval-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
      permissionRequests.push(params);
      return {
        outcome: {
          outcome: "selected",
          optionId: nextDecision,
        },
      };
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      // Turn 1: allow_once
      nextDecision = "allow_once";
      const res1 = await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "APPROVE_TEST first" }],
      });
      assert.equal(res1.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 1);
      assert.equal(permissionRequests[0].toolCall.kind, "execute");
      assert.ok(
        updates.some(
          (u) =>
            u.sessionUpdate === "tool_call_update" &&
            u.toolCallId === permissionRequests[0].toolCall.toolCallId &&
            u.status === "completed",
        ),
      );

      // Turn 2: allow_always -> switches to auto mode
      nextDecision = "allow_always";
      const res2 = await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "APPROVE_TEST second" }],
      });
      assert.equal(res2.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 2);
      assert.ok(
        updates.some(
          (u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === "auto",
        ),
      );

      // Turn 3: now in auto mode -> should NOT prompt client again
      const res3 = await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "APPROVE_TEST third" }],
      });
      assert.equal(res3.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 2, "auto mode skips interactive permission prompt");

      // Switch to reject mode via session/set_mode -> auto-rejects tool gate
      await agent.request(acp.methods.agent.session.setMode, {
        sessionId,
        modeId: "reject",
      });
      const beforeRejectIdx = updates.length;
      const res4 = await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "APPROVE_TEST fourth" }],
      });
      assert.equal(res4.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 2);
      const turn4Text = updates
        .slice(beforeRejectIdx)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
      assert.match(turn4Text, /rejected/i);
    });
  } finally {
    await cleanup();
  }
});

test("ACP session/cancel interrupts running Koma turn and returns cancelled", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  let resolveFirstChunk;
  const firstChunkSeen = new Promise((resolve) => {
    resolveFirstChunk = resolve;
  });

  const clientApp = acp
    .client({ name: "cancel-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk") {
        resolveFirstChunk();
      }
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      const promptPromise = agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "SLOW_CANCEL" }],
      });

      await firstChunkSeen;
      await agent.notify(acp.methods.agent.session.cancel, { sessionId });

      const result = await promptPromise;
      assert.equal(result.stopReason, "cancelled");
    });
  } finally {
    await cleanup();
  }
});

test("ACP config options switch Koma model and thought_level, and auto tool outputs stream", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];
  const clientApp = acp
    .client({ name: "config-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      // Switch model to model-beta
      const modelRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "model",
        value: "model-beta",
      });
      const modelOpt = modelRes.configOptions.find((o) => o.id === "model");
      assert.equal(modelOpt?.currentValue, "model-beta");

      // Switch thought_level to high
      const effortRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "thought_level",
        value: "high",
      });
      const effortOpt = effortRes.configOptions.find((o) => o.id === "thought_level");
      assert.equal(effortOpt?.currentValue, "high");

      // Switch secondary roles independently without disturbing Main, other roles, or thought_level
      const plannerRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "planner_model",
        value: "model-alpha",
      });
      assert.equal(
        plannerRes.configOptions.find((o) => o.id === "planner_model")?.currentValue,
        "model-alpha",
      );
      assert.equal(
        plannerRes.configOptions.find((o) => o.id === "thought_level")?.currentValue,
        "high",
      );

      const compactorRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "compactor_model",
        value: "model-gamma",
      });
      const safeguardRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "safeguard_model",
        value: "model-gamma",
      });
      const awarenessRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "awareness_model",
        value: "model-alpha",
      });

      const finalSecondary = new Map(awarenessRes.configOptions.map((o) => [o.id, o]));
      assert.equal(finalSecondary.get("model")?.currentValue, "model-beta");
      assert.equal(finalSecondary.get("thought_level")?.currentValue, "high");
      assert.equal(finalSecondary.get("planner_model")?.currentValue, "model-alpha");
      assert.equal(finalSecondary.get("compactor_model")?.currentValue, "model-gamma");
      assert.equal(finalSecondary.get("safeguard_model")?.currentValue, "model-gamma");
      assert.equal(finalSecondary.get("awareness_model")?.currentValue, "model-alpha");
      assert.equal(compactorRes.configOptions.find((o) => o.id === "planner_model")?.currentValue, "model-alpha");
      assert.equal(safeguardRes.configOptions.find((o) => o.id === "compactor_model")?.currentValue, "model-gamma");

      // Invalid sentinel assignments fail with invalidParams (-32602)
      await assert.rejects(
        () =>
          agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: "safeguard_model",
            value: "inherit_main",
          }),
        (err) => err instanceof acp.RequestError && err.code === -32602,
      );
      await assert.rejects(
        () =>
          agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: "planner_model",
            value: "unassigned",
          }),
        (err) => err instanceof acp.RequestError && err.code === -32602,
      );

      // Unassign planner, compactor, awareness back to inherit_main and safeguard back to unassigned
      await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "planner_model",
        value: "inherit_main",
      });
      await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "compactor_model",
        value: "inherit_main",
      });
      await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "safeguard_model",
        value: "unassigned",
      });
      const resetRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "awareness_model",
        value: "inherit_main",
      });
      assert.equal(resetRes.configOptions.find((o) => o.id === "planner_model")?.currentValue, "inherit_main");
      assert.equal(resetRes.configOptions.find((o) => o.id === "compactor_model")?.currentValue, "inherit_main");
      assert.equal(resetRes.configOptions.find((o) => o.id === "safeguard_model")?.currentValue, "unassigned");
      assert.equal(resetRes.configOptions.find((o) => o.id === "awareness_model")?.currentValue, "inherit_main");

      // Re-assign compactor explicitly, then switch Main -> explicit role stays while Inherit Main descriptions update
      await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "compactor_model",
        value: "model-gamma",
      });
      const mainChangedRes = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "model",
        value: "model-alpha",
      });
      assert.equal(mainChangedRes.configOptions.find((o) => o.id === "model")?.currentValue, "model-alpha");
      assert.equal(mainChangedRes.configOptions.find((o) => o.id === "compactor_model")?.currentValue, "model-gamma");
      const plannerAfterMain = mainChangedRes.configOptions.find((o) => o.id === "planner_model");
      assert.equal(plannerAfterMain?.currentValue, "inherit_main");
      assert.match(
        plannerAfterMain?.options.find((o) => o.value === "inherit_main")?.description ?? "",
        /Alpha 1/,
      );

      // Verify automatic tool call output & attachments
      const autoRes = await agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "AUTO_TOOL" }],
      });
      assert.equal(autoRes.stopReason, "end_turn");
      assert.ok(
        updates.some(
          (u) =>
            u.sessionUpdate === "tool_call" &&
            u.status === "completed" &&
            u.name === "read_file",
        ),
      );

      // Verify image + embedded resource prompt reaches Koma as attachments
      const beforeAttIdx = updates.length;
      const attRes = await agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [
          { type: "text", text: "CHECK_ATTACHMENTS" },
          {
            type: "image",
            mimeType: "image/png",
            data: Buffer.from("89504e470d0a1a0a", "hex").toString("base64"),
          },
          {
            type: "resource",
            resource: {
              uri: "file:///workspace/notes.md",
              text: "hello resource",
            },
          },
        ],
      });
      assert.equal(attRes.stopReason, "end_turn");
      const attReply = updates
        .slice(beforeAttIdx)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
      assert.match(attReply, /image_file\(exists=true,size=8\)/);
      assert.match(attReply, /pasted_text\(name=file:\/\/\/workspace\/notes\.md,len=14\)/);
    });
  } finally {
    await cleanup();
  }
});

test("ACP session/list, close, load (replays history), resume (no replay), delete, and turn failure", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];
  const clientApp = acp
    .client({ name: "lifecycle-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "Remember me" }],
      });

      // Turn failure surfaces as JSON-RPC internal error with Koma message
      await assert.rejects(
        () =>
          agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: "FAIL_TURN" }],
          }),
        (err) => err instanceof acp.RequestError && /provider rate limit exceeded/.test(err.message),
      );

      // List excludes room sessions and filters by cwd
      const listed = await agent.request(acp.methods.agent.session.list, {
        cwd: workspaceDir,
      });
      assert.equal(listed.sessions.length, 1);
      assert.equal(listed.sessions[0].sessionId, sessionId);

      // Close session, then load -> replays transcript
      await agent.request(acp.methods.agent.session.close, { sessionId });
      updates.length = 0;
      const loaded = await agent.request(acp.methods.agent.session.load, {
        sessionId,
        cwd: workspaceDir,
        mcpServers: [],
      });
      assert.equal(loaded.modes?.currentModeId, "ask");
      assert.ok(updates.some((u) => u.sessionUpdate === "user_message_chunk"));
      assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk"));

      // Close session, then resume -> does NOT replay transcript
      await agent.request(acp.methods.agent.session.close, { sessionId });
      updates.length = 0;
      const resumed = await agent.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd: workspaceDir,
      });
      assert.equal(resumed.modes?.currentModeId, "ask");
      assert.equal(
        updates.filter(
          (u) =>
            u.sessionUpdate === "user_message_chunk" ||
            u.sessionUpdate === "agent_message_chunk",
        ).length,
        0,
      );

      // Delete active session -> detaches, stops, deletes
      await agent.request(acp.methods.agent.session.delete, { sessionId });
      const listedAfter = await agent.request(acp.methods.agent.session.list, {
        cwd: workspaceDir,
      });
      assert.equal(listedAfter.sessions.length, 0);
    });
  } finally {
    await cleanup();
  }
});

test("ACP startup roleModels applies overrides on session/new and rejects invalid specs cleanly", async () => {
  const validHarness = makeHarness({
    roleModels: {
      planner: "demo-openai:beta-2@fast",
      compactor: "gamma-mini",
      safeguard: "Gamma Mini",
      awareness: "model-alpha",
    },
  });
  const validClient = acp.client({ name: "role-override-client" });

  try {
    await validClient.connectWith(validHarness.handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const created = await agent.request(acp.methods.agent.session.new, {
        cwd: validHarness.workspaceDir,
        mcpServers: [],
      });
      const byId = new Map((created.configOptions ?? []).map((o) => [o.id, o]));
      assert.equal(byId.get("model")?.currentValue, "model-alpha");
      assert.equal(byId.get("planner_model")?.currentValue, "model-beta");
      assert.equal(byId.get("compactor_model")?.currentValue, "model-gamma");
      assert.equal(byId.get("safeguard_model")?.currentValue, "model-gamma");
      assert.equal(byId.get("awareness_model")?.currentValue, "model-alpha");
    });
  } finally {
    await validHarness.cleanup();
  }

  const invalidHarness = makeHarness({
    roleModels: {
      planner: "non-existent-model",
    },
  });
  const invalidClient = acp.client({ name: "invalid-role-client" });

  try {
    await invalidClient.connectWith(invalidHarness.handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await assert.rejects(
        () =>
          agent.request(acp.methods.agent.session.new, {
            cwd: invalidHarness.workspaceDir,
            mcpServers: [],
          }),
        (err) => err instanceof acp.RequestError && err.code === -32602,
      );
    });
  } finally {
    await invalidHarness.cleanup();
  }
});

test("ACP answers /internet locally instead of forwarding it to Koma", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];
  const clientApp = acp
    .client({ name: "slash-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      const res = await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "/internet full" }],
      });
      assert.equal(res.stopReason, "end_turn");

      const text = updates
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
      assert.match(text, /full internet tier/i);
      assert.doesNotMatch(text, /Hello from Koma/);
    });
  } finally {
    await cleanup();
  }
});

test("ACP renders structured tool calls and tells internal minions from external agent spawns", async () => {
  const { handle, workspaceDir, cleanup } = makeHarness();
  const updates = [];
  const clientApp = acp
    .client({ name: "tool-call-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    });

  try {
    await clientApp.connectWith(handle.app, async (agent) => {
      await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { subagents: {} },
      });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd: workspaceDir,
        mcpServers: [],
      });

      // 1. A plain tool call: full call metadata, then its result update.
      await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "TOOL_CALLS" }],
      });

      const readCall = updates.find(
        (u) => u.sessionUpdate === "tool_call" && u.toolCallId === "call-read-1",
      );
      assert.ok(readCall, "expected a tool_call for call-read-1");
      assert.equal(readCall.name, "read");
      assert.equal(readCall.title, "read(/tmp/demo.txt)");
      assert.equal(readCall.kind, "read");
      assert.deepEqual(readCall.rawInput, { path: "/tmp/demo.txt" });
      assert.deepEqual(readCall.locations, [{ path: "/tmp/demo.txt" }]);
      assert.equal(readCall.status, "in_progress");

      const readDone = updates.find(
        (u) =>
          u.sessionUpdate === "tool_call_update" &&
          u.toolCallId === "call-read-1" &&
          u.status === "completed",
      );
      assert.ok(readDone, "expected call-read-1 to complete");
      assert.equal(readDone.content[0].content.text, "demo file contents");

      // 2. Internal minion spawn: `task` is annotated as an internal agent and
      // the child session is announced/referenced.
      await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "MINION_SPAWN" }],
      });

      const taskCall = updates.find(
        (u) => u.sessionUpdate === "tool_call" && u.toolCallId === "call-task-1",
      );
      assert.ok(taskCall, "expected a tool_call for call-task-1");
      assert.equal(taskCall._meta.koma.agentSpawn.origin, "internal");
      assert.equal(taskCall._meta.koma.agentSpawn.kind, "minion");
      assert.equal(taskCall._meta.koma.agentSpawn.agent, "researcher");
      assert.equal(taskCall._meta.koma.agentSpawn.task, "find docs");

      const childSessionId = `koma-subagent:${sessionId}:1`;
      const announced = updates.find(
        (u) => u.sessionUpdate === "subagent_update" && u.sessionId === childSessionId,
      );
      assert.ok(announced, "expected the minion to be announced as a child session");
      assert.equal(announced.title, "researcher");
      assert.equal(announced.description, "find docs");
      assert.equal(announced.state.state, "running");

      const linked = updates.find(
        (u) =>
          u.sessionUpdate === "tool_call_update" &&
          u.toolCallId === "call-task-1" &&
          u.content?.some((entry) => entry.type === "session"),
      );
      assert.equal(
        linked?.content.find((entry) => entry.type === "session")?.sessionId,
        childSessionId,
      );

      const done = updates.find(
        (u) =>
          u.sessionUpdate === "subagent_update" &&
          u.sessionId === childSessionId &&
          u.state.state === "idle",
      );
      assert.ok(done, "expected the minion's terminal state to be announced");

      // 3. External agent spawn (T3 over MCP) is marked as external, with no
      // child-session announcement of its own.
      const beforeExternal = updates.length;
      await agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "EXTERNAL_SPAWN" }],
      });

      const externalCall = updates.find(
        (u) => u.sessionUpdate === "tool_call" && u.toolCallId === "call-external-1",
      );
      assert.ok(externalCall, "expected a tool_call for call-external-1");
      assert.equal(externalCall._meta.koma.agentSpawn.origin, "external");
      assert.equal(externalCall._meta.koma.agentSpawn.kind, "agent");
      assert.equal(externalCall._meta.koma.agentSpawn.server, "t3-code");
      assert.equal(externalCall._meta.koma.agentSpawn.tool, "delegate_task");
      assert.equal(
        updates
          .slice(beforeExternal)
          .filter((u) => u.sessionUpdate === "subagent_update").length,
        0,
        "an external agent must not be announced as an internal child",
      );
    });
  } finally {
    await cleanup();
  }
});

test("serveStdio communicates cleanly over NDJSON byte streams", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "koma-acp-stdio-"));
  const stateFile = join(tempDir, "state.json");
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();

  const server = serveStdio(
    {
      executable: process.execPath,
      adapterArgs: [FAKE_ADAPTER],
      env: { ...process.env, FAKE_KOMA_STATE_FILE: stateFile },
      logger: () => {},
    },
    {
      input: clientToAgent,
      output: agentToClient,
    },
  );

  const clientStream = acp.ndJsonStream(
    Writable.toWeb(clientToAgent),
    Readable.toWeb(agentToClient),
  );
  const clientApp = acp.client({ name: "stdio-client" });

  try {
    await clientApp.connectWith(clientStream, async (agent) => {
      const init = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      assert.equal(init.agentInfo?.name, "koma-acp");
      const active = await agent.buildSession(tempDir).start();
      try {
        const promptPromise = active.prompt("stdio-ok");
        const text = await active.readText();
        const res = await promptPromise;
        assert.equal(res.stopReason, "end_turn");
        assert.equal(text, "Hello from Koma! (stdio-ok)");
      } finally {
        active.dispose();
      }
    });
  } finally {
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
