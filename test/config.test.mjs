import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk";
import {
  applyInitialRoleModels,
  applyRoleModelSelection,
  AWARENESS_MODEL_CONFIG_ID,
  buildSessionConfigSnapshot,
  COMPACTOR_MODEL_CONFIG_ID,
  INHERIT_MAIN_VALUE,
  MODE_CONFIG_ID,
  MODEL_CONFIG_ID,
  PLANNER_MODEL_CONFIG_ID,
  SAFEGUARD_MODEL_CONFIG_ID,
  THOUGHT_LEVEL_CONFIG_ID,
  UNASSIGNED_MODEL_VALUE,
} from "../dist/config.js";

const noopLogger = () => {};

function makeConfigView(overrides = {}) {
  return {
    revision: "rev-1",
    file: "ok",
    view: "session",
    providers: [
      {
        provider_uuid: "prov-user",
        name: "openai",
        api_type: "openai",
        endpoint: "https://api.example.test/v1",
        endpoint_redacted: false,
        managed: false,
        has_key: true,
        key_state: "set",
        model_count: 3,
      },
      {
        provider_uuid: "prov-managed",
        name: "managed-ext",
        api_type: "anthropic",
        endpoint: "https://managed.example.test",
        endpoint_redacted: false,
        managed: true,
        has_key: true,
        key_state: "set",
        model_count: 1,
      },
    ],
    oauth: [
      {
        oauth_uuid: "oauth-1",
        name: "Claude OAuth",
        provider: "anthropic",
        has_token: true,
        expires_at: 0,
      },
    ],
    models: [
      {
        model_uuid: "m-alpha",
        name: "Alpha 1",
        model_id: "alpha-1",
        provider_uuid: "prov-user",
        provider_kind: "provider",
        provider_name: "openai",
        route: null,
        roles: ["main"],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "m-beta",
        name: "Beta 2",
        model_id: "beta-2",
        provider_uuid: "prov-user",
        provider_kind: "provider",
        provider_name: "openai",
        route: "fast",
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "m-gamma",
        name: "Gamma Mini",
        model_id: "gamma-mini",
        provider_uuid: "prov-user",
        provider_kind: "provider",
        provider_name: "openai",
        route: null,
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "m-oauth",
        name: "Claude OAuth Sonnet",
        model_id: "claude-sonnet",
        provider_uuid: "oauth-1",
        provider_kind: "oauth",
        provider_name: "Claude OAuth",
        route: null,
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
    ],
    providers_truncated: false,
    oauth_truncated: false,
    models_truncated: false,
    roles: [
      {
        role: "main",
        origin: "global",
        model_uuid: "m-alpha",
        source_uuid: null,
        configured_model: "alpha-1",
        provider_uuid: "prov-user",
        provider_name: "openai",
        effective_model: "alpha-1",
        reason: null,
      },
      {
        role: "awareness",
        origin: "inherit_main",
        model_uuid: null,
        source_uuid: null,
        configured_model: "alpha-1",
        provider_uuid: "prov-user",
        provider_name: "openai",
        effective_model: "alpha-1",
        reason: null,
      },
      {
        role: "safeguard",
        origin: "default",
        model_uuid: null,
        source_uuid: null,
        configured_model: null,
        provider_uuid: null,
        provider_name: null,
        effective_model: null,
        reason: "unassigned",
      },
      {
        role: "compactor",
        origin: "inherit_main",
        model_uuid: null,
        source_uuid: null,
        configured_model: "alpha-1",
        provider_uuid: "prov-user",
        provider_name: "openai",
        effective_model: "alpha-1",
        reason: null,
      },
      {
        role: "planner",
        origin: "inherit_main",
        model_uuid: null,
        source_uuid: null,
        configured_model: "alpha-1",
        provider_uuid: "prov-user",
        provider_name: "openai",
        effective_model: "alpha-1",
        reason: null,
      },
    ],
    main_fallback: null,
    ...overrides,
  };
}

function makeMockSession({ view, effort, supportedMethods } = {}) {
  const calls = {
    configure: [],
    unassignRole: [],
  };
  const supported = new Set(
    supportedMethods ?? [
      "config.get",
      "config.roles.unassign",
      "config.effort.get",
      "config.effort.set",
    ],
  );
  const currentView = view ?? makeConfigView();
  const currentEffort = effort ?? {
    state: "ready",
    options: ["default", "low", "high"],
    selected: "default",
    note: null,
    main_model_uuid: "m-alpha",
  };

  const session = {
    sessionId: "sess-mock-1",
    supports(method) {
      return supported.has(method);
    },
    async getConfig() {
      return currentView;
    },
    async getEffort() {
      return currentEffort;
    },
    async configure(options) {
      calls.configure.push(options);
      return { providers: [], models: {} };
    },
    async unassignRole(params) {
      calls.unassignRole.push(params);
      return { changed: true, previous_model_uuid: null, config: currentView, propagation: {} };
    },
  };

  return { session, calls };
}

test("buildSessionConfigSnapshot exposes all five model roles with expected ACP categories", async () => {
  const { session } = makeMockSession();
  const snapshot = await buildSessionConfigSnapshot(session, "ask", true, "alpha-1", noopLogger);

  assert.deepEqual(
    snapshot.configOptions.map((o) => o.id),
    [
      MODE_CONFIG_ID,
      MODEL_CONFIG_ID,
      THOUGHT_LEVEL_CONFIG_ID,
      PLANNER_MODEL_CONFIG_ID,
      COMPACTOR_MODEL_CONFIG_ID,
      SAFEGUARD_MODEL_CONFIG_ID,
      AWARENESS_MODEL_CONFIG_ID,
    ],
  );

  const byId = new Map(snapshot.configOptions.map((o) => [o.id, o]));
  assert.equal(byId.get(MODE_CONFIG_ID)?.category, "mode");
  assert.equal(byId.get(MODEL_CONFIG_ID)?.category, "model");
  assert.equal(byId.get(THOUGHT_LEVEL_CONFIG_ID)?.category, "thought_level");

  for (const secondaryId of [
    PLANNER_MODEL_CONFIG_ID,
    COMPACTOR_MODEL_CONFIG_ID,
    SAFEGUARD_MODEL_CONFIG_ID,
    AWARENESS_MODEL_CONFIG_ID,
  ]) {
    assert.equal(byId.get(secondaryId)?.category, "model_config");
  }

  assert.equal(byId.get(MODEL_CONFIG_ID)?.currentValue, "m-alpha");
  assert.equal(byId.get(PLANNER_MODEL_CONFIG_ID)?.currentValue, INHERIT_MAIN_VALUE);
  assert.equal(byId.get(COMPACTOR_MODEL_CONFIG_ID)?.currentValue, INHERIT_MAIN_VALUE);
  assert.equal(byId.get(SAFEGUARD_MODEL_CONFIG_ID)?.currentValue, UNASSIGNED_MODEL_VALUE);
  assert.equal(byId.get(AWARENESS_MODEL_CONFIG_ID)?.currentValue, INHERIT_MAIN_VALUE);
});

test("session-pinned Main matches source_uuid while preserving local assignment mainModelUuid", async () => {
  const view = makeConfigView();
  view.roles[0] = {
    role: "main",
    origin: "session",
    model_uuid: "local-pin-uuid",
    source_uuid: "m-beta",
    configured_model: "beta-2",
    provider_uuid: "prov-user",
    provider_name: "openai",
    effective_model: "beta-2",
    reason: null,
  };

  const { session } = makeMockSession({
    view,
    effort: {
      state: "ready",
      options: ["default", "high"],
      selected: "high",
      note: null,
      main_model_uuid: "local-pin-uuid",
    },
  });

  const snapshot = await buildSessionConfigSnapshot(session, "ask", true, "beta-2", noopLogger);
  const mainOpt = snapshot.configOptions.find((o) => o.id === MODEL_CONFIG_ID);
  assert.equal(mainOpt?.currentValue, "m-beta");
  assert.equal(snapshot.currentModelValue, "m-beta");
  assert.equal(snapshot.mainModelUuid, "local-pin-uuid");
  const plannerOpt = snapshot.configOptions.find((o) => o.id === PLANNER_MODEL_CONFIG_ID);
  const inheritChoice = plannerOpt?.options.find((o) => o.value === INHERIT_MAIN_VALUE);
  assert.match(inheritChoice?.description ?? "", /Beta 2/);
});

test("session-pinned OAuth Main model is included with its proper name and no duplicate synthetic entry", async () => {
  const view = makeConfigView();
  view.roles[0] = {
    role: "main",
    origin: "session",
    model_uuid: "local-oauth-pin",
    source_uuid: "m-oauth",
    configured_model: "claude-sonnet",
    provider_uuid: "oauth-1",
    provider_name: "Claude OAuth",
    effective_model: "claude-sonnet",
    reason: null,
  };

  const { session } = makeMockSession({
    view,
    effort: {
      state: "unsupported",
      options: [],
      selected: "default",
      note: null,
      main_model_uuid: "local-oauth-pin",
    },
  });

  const snapshot = await buildSessionConfigSnapshot(
    session,
    "ask",
    true,
    "claude-sonnet",
    noopLogger,
  );
  const mainOpt = snapshot.configOptions.find((o) => o.id === MODEL_CONFIG_ID);
  assert.equal(mainOpt?.currentValue, "m-oauth");
  const oauthEntries = mainOpt?.options.filter((o) => o.value === "m-oauth") ?? [];
  assert.equal(oauthEntries.length, 1);
  assert.equal(oauthEntries[0]?.name, "Claude OAuth Sonnet");
  assert.equal(
    mainOpt?.options.some((o) => o.value === "claude-sonnet"),
    false,
    "should not emit duplicate synthetic entry when catalogue OAuth model matched",
  );
});

test("managed provider name collision excludes colliding user provider models from switchableModels", async () => {
  const view = makeConfigView({
    providers: [
      {
        provider_uuid: "prov-user-collision",
        name: "shared-name",
        api_type: "openai",
        endpoint: "https://user.example.test/v1",
        endpoint_redacted: false,
        managed: false,
        has_key: true,
        key_state: "set",
        model_count: 1,
      },
      {
        provider_uuid: "prov-managed-collision",
        name: "shared-name",
        api_type: "anthropic",
        endpoint: "https://managed.example.test",
        endpoint_redacted: false,
        managed: true,
        has_key: true,
        key_state: "set",
        model_count: 1,
      },
      {
        provider_uuid: "prov-safe",
        name: "safe-openai",
        api_type: "openai",
        endpoint: "https://safe.example.test/v1",
        endpoint_redacted: false,
        managed: false,
        has_key: true,
        key_state: "set",
        model_count: 1,
      },
    ],
    models: [
      {
        model_uuid: "m-colliding",
        name: "Colliding",
        model_id: "collide-1",
        provider_uuid: "prov-user-collision",
        provider_kind: "provider",
        provider_name: "shared-name",
        route: null,
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "m-safe",
        name: "Safe Main",
        model_id: "safe-1",
        provider_uuid: "prov-safe",
        provider_kind: "provider",
        provider_name: "safe-openai",
        route: null,
        roles: ["main"],
        other_roles: false,
        source_uuid: null,
      },
    ],
    roles: [
      {
        role: "main",
        origin: "global",
        model_uuid: "m-safe",
        source_uuid: null,
        configured_model: "safe-1",
        provider_uuid: "prov-safe",
        provider_name: "safe-openai",
        effective_model: "safe-1",
        reason: null,
      },
    ],
  });

  const { session } = makeMockSession({ view });
  const snapshot = await buildSessionConfigSnapshot(session, "ask", true, "safe-1", noopLogger);
  assert.equal(snapshot.switchableModels.has("m-colliding"), false);
  assert.equal(snapshot.switchableModels.has("m-safe"), true);
});

test("safeguard unassigned/legacy and awareness legacy routes render accurately", async () => {
  const viewFailClosed = makeConfigView();
  const { session: sess1 } = makeMockSession({ view: viewFailClosed });
  const snap1 = await buildSessionConfigSnapshot(sess1, "ask", true, "alpha-1", noopLogger);
  const sg1 = snap1.configOptions.find((o) => o.id === SAFEGUARD_MODEL_CONFIG_ID);
  assert.equal(sg1?.currentValue, UNASSIGNED_MODEL_VALUE);
  assert.equal(
    sg1?.options.find((o) => o.value === UNASSIGNED_MODEL_VALUE)?.name,
    "Unassigned (Fail-closed)",
  );
  assert.equal(
    sg1?.options.some((o) => o.value === INHERIT_MAIN_VALUE),
    false,
  );

  const viewLegacy = makeConfigView();
  viewLegacy.roles = viewLegacy.roles.map((r) => {
    if (r.role === "safeguard") {
      return {
        ...r,
        origin: "legacy",
        effective_model: "legacy-clf",
        configured_model: "legacy-clf",
        reason: null,
      };
    }
    if (r.role === "awareness") {
      return {
        ...r,
        origin: "legacy",
        effective_model: "legacy-aware",
        configured_model: "legacy-aware",
        reason: null,
      };
    }
    return r;
  });

  const { session: sess2 } = makeMockSession({ view: viewLegacy });
  const snap2 = await buildSessionConfigSnapshot(sess2, "ask", true, "alpha-1", noopLogger);

  const sg2 = snap2.configOptions.find((o) => o.id === SAFEGUARD_MODEL_CONFIG_ID);
  assert.equal(sg2?.currentValue, UNASSIGNED_MODEL_VALUE);
  assert.equal(
    sg2?.options.find((o) => o.value === UNASSIGNED_MODEL_VALUE)?.name,
    "Unassigned (Legacy)",
  );

  const aw2 = snap2.configOptions.find((o) => o.id === AWARENESS_MODEL_CONFIG_ID);
  assert.notEqual(aw2?.currentValue, INHERIT_MAIN_VALUE);
  assert.equal(aw2?.currentValue, "legacy:legacy-aware");
  assert.equal(
    aw2?.options.find((o) => o.value === "legacy:legacy-aware")?.name,
    "legacy-aware (Legacy)",
  );
});

test("applyRoleModelSelection handles configure, unassign, no-ops, and rejects invalid selections", async () => {
  const view = makeConfigView();
  view.roles = view.roles.map((r) =>
    r.role === "planner"
      ? {
          ...r,
          origin: "global",
          model_uuid: "m-beta",
          configured_model: "beta-2",
          provider_uuid: "prov-user",
          provider_name: "openai",
          effective_model: "beta-2",
        }
      : r,
  );

  const { session, calls } = makeMockSession({ view });
  const snapshot = await buildSessionConfigSnapshot(session, "ask", true, "alpha-1", noopLogger);

  // No-op returns false without mutating
  assert.equal(await applyRoleModelSelection(session, snapshot, "planner", "m-beta"), false);
  assert.equal(calls.configure.length, 0);
  assert.equal(calls.unassignRole.length, 0);

  // Reject inherit_main on safeguard
  await assert.rejects(
    () => applyRoleModelSelection(session, snapshot, "safeguard", INHERIT_MAIN_VALUE),
    (err) => err instanceof RequestError && err.code === -32602,
  );

  // Reject unassigned on planner / compactor / awareness
  for (const role of ["planner", "compactor", "awareness"]) {
    await assert.rejects(
      () => applyRoleModelSelection(session, snapshot, role, UNASSIGNED_MODEL_VALUE),
      (err) => err instanceof RequestError && err.code === -32602,
    );
  }

  // Reject unknown or non-switchable OAuth model
  await assert.rejects(
    () => applyRoleModelSelection(session, snapshot, "compactor", "m-oauth"),
    (err) => err instanceof RequestError && err.code === -32602,
  );
  await assert.rejects(
    () => applyRoleModelSelection(session, snapshot, "compactor", "does-not-exist"),
    (err) => err instanceof RequestError && err.code === -32602,
  );

  // Valid configure preserves route when set
  assert.equal(await applyRoleModelSelection(session, snapshot, "compactor", "m-beta"), true);
  assert.deepEqual(calls.configure.at(-1), {
    models: {
      compactor: { provider: "openai", model_id: "beta-2", route: "fast" },
    },
  });

  // Unassign planner -> inherit_main
  assert.equal(
    await applyRoleModelSelection(session, snapshot, "planner", INHERIT_MAIN_VALUE),
    true,
  );
  assert.deepEqual(calls.unassignRole.at(-1), { role: "planner", scope: "global" });

  // Configure safeguard then unassign
  assert.equal(await applyRoleModelSelection(session, snapshot, "safeguard", "m-gamma"), true);
  assert.deepEqual(calls.configure.at(-1), {
    models: {
      safeguard: { provider: "openai", model_id: "gamma-mini" },
    },
  });
});

test("applyInitialRoleModels resolves UUID, provider:model@route, model_id, display name, and sentinels", async () => {
  const { session, calls } = makeMockSession();

  const mutated = await applyInitialRoleModels(
    session,
    {
      planner: "openai:beta-2@fast",
      compactor: "gamma-mini",
      safeguard: "m-alpha",
      awareness: "inherit_main",
    },
    noopLogger,
  );
  assert.equal(mutated, true);
  assert.deepEqual(calls.configure, [
    {
      models: {
        planner: { provider: "openai", model_id: "beta-2", route: "fast" },
        compactor: { provider: "openai", model_id: "gamma-mini" },
        safeguard: { provider: "openai", model_id: "alpha-1" },
      },
    },
  ]);
  assert.deepEqual(calls.unassignRole, [{ role: "awareness", scope: "global" }]);

  // Display name + provider:model_id + safeguard unassigned
  const { session: sess2, calls: calls2 } = makeMockSession();
  const mutated2 = await applyInitialRoleModels(
    sess2,
    {
      planner: "Gamma Mini",
      compactor: "openai:alpha-1",
      safeguard: "unassigned",
    },
    noopLogger,
  );
  assert.equal(mutated2, true);
  assert.deepEqual(calls2.configure, [
    {
      models: {
        planner: { provider: "openai", model_id: "gamma-mini" },
        compactor: { provider: "openai", model_id: "alpha-1" },
      },
    },
  ]);
  assert.deepEqual(calls2.unassignRole, [{ role: "safeguard", scope: "global" }]);

  // Invalid spec rejects without mutating
  const { session: sess3, calls: calls3 } = makeMockSession();
  await assert.rejects(
    () =>
      applyInitialRoleModels(
        sess3,
        {
          planner: "m-beta",
          safeguard: "unknown-model-xyz",
        },
        noopLogger,
      ),
    (err) => err instanceof RequestError && err.code === -32602,
  );
  assert.equal(calls3.configure.length, 0);
  assert.equal(calls3.unassignRole.length, 0);
});
