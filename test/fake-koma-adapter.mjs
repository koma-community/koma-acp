#!/usr/bin/env node
/**
 * Deterministic fake `koma sdk serve` adapter for testing `koma-acp` end-to-end
 * without invoking an LLM provider or modifying real ~/.koma state.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE_FILE = process.env.FAKE_KOMA_STATE_FILE;
const METHODS = [
  "create",
  "resume",
  "state",
  "submit",
  "enqueue",
  "interrupt",
  "interrupt_and_submit",
  "approve",
  "configure",
  "detach",
  "config.get",
  "config.roles.unassign",
  "config.effort.get",
  "config.effort.set",
  "config.limits.get",
  "config.limits.set",
  "config.internet.set",
  "sessions.info",
  "sessions.list",
  "sessions.rename",
  "sessions.delete",
  "sessions.stop",
  "sessions.transcript",
  "skills.list",
];

function defaultStore() {
  return {
    sessions: {
      "room-ignored-1": {
        session_id: "room-ignored-1",
        name: "Team Room",
        workdir: "/tmp",
        kind: "room",
        created_at: 1700000000,
        updated_at: 1700000005,
        live: false,
        working: null,
        locked: false,
        policy: { plan: "forbid", approval: "reject" },
        model_uuid: "model-alpha",
        local_main_uuid: null,
        main_pinned: false,
        model_id: "alpha-1",
        effort: "default",
        messages: [],
      },
    },
    providers: [
      {
        provider_uuid: "prov-openai",
        name: "demo-openai",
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
    models: [
      {
        model_uuid: "model-alpha",
        name: "Alpha 1",
        model_id: "alpha-1",
        provider_uuid: "prov-openai",
        provider_kind: "provider",
        provider_name: "demo-openai",
        route: null,
        roles: ["main"],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "model-beta",
        name: "Beta 2",
        model_id: "beta-2",
        provider_uuid: "prov-openai",
        provider_kind: "provider",
        provider_name: "demo-openai",
        route: "fast",
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "model-gamma",
        name: "Gamma Mini",
        model_id: "gamma-mini",
        provider_uuid: "prov-openai",
        provider_kind: "provider",
        provider_name: "demo-openai",
        route: null,
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
      {
        model_uuid: "model-managed",
        name: "Managed Model",
        model_id: "managed-1",
        provider_uuid: "prov-managed",
        provider_kind: "oauth",
        provider_name: "managed-ext",
        route: null,
        roles: [],
        other_roles: false,
        source_uuid: null,
      },
    ],
    skills: [
      {
        name: "review-diff",
        scope: "project",
        tier: "project-agent",
        description: "Review staged git changes",
        triggers: [],
        triggers_truncated: false,
        tags: ["git"],
        tags_truncated: false,
        pinned: false,
        editable: true,
        generation: "gen-1",
        path: "/tmp/skills/review-diff/SKILL.md",
        effective: true,
        shadowed_by: null,
      },
      {
        name: "shadowed-skill",
        scope: "computer",
        tier: "global",
        description: "Shadowed skill",
        triggers: [],
        triggers_truncated: false,
        tags: [],
        tags_truncated: false,
        pinned: false,
        editable: true,
        generation: "gen-2",
        path: "/tmp/skills/shadowed/SKILL.md",
        effective: false,
        shadowed_by: "project-agent",
      },
    ],
  };
}

function loadStore() {
  if (!STATE_FILE || !existsSync(STATE_FILE)) {
    const store = defaultStore();
    if (STATE_FILE) saveStore(store);
    return store;
  }
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}

function saveStore(store) {
  if (!STATE_FILE) return;
  writeFileSync(STATE_FILE, JSON.stringify(store, null, 2), "utf8");
}

function writeFrame(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let seq = 0;
let boundSessionId = null;
let revision = 0;
let externalApprovals = false;
let currentState = null;
let currentUsage = null;
let pendingApprovalResolver = null;
let activeCancelResolver = null;
let activeRunningTurnId = null;
let interruptRequestedForTurnId = null;
let turnCounter = 0;

const PUBLIC_ROLES = ["main", "awareness", "safeguard", "compactor", "planner"];

function buildRoleRoutes(session, store = loadStore(), view = "session") {
  const globalMain = store.models.find((m) => m.roles.includes("main")) ?? null;
  const sessionMain =
    view === "session" && session?.main_pinned
      ? store.models.find((m) => m.model_uuid === session.model_uuid) ?? null
      : null;

  let mainRoute;
  if (sessionMain) {
    mainRoute = {
      role: "main",
      origin: "session",
      model_uuid: session.local_main_uuid ?? sessionMain.model_uuid,
      source_uuid: sessionMain.model_uuid,
      configured_model: sessionMain.model_id,
      provider_uuid: sessionMain.provider_uuid,
      provider_name: sessionMain.provider_name,
      effective_model: sessionMain.model_id,
      reason: null,
    };
  } else if (globalMain) {
    mainRoute = {
      role: "main",
      origin: "global",
      model_uuid: globalMain.model_uuid,
      source_uuid: null,
      configured_model: globalMain.model_id,
      provider_uuid: globalMain.provider_uuid,
      provider_name: globalMain.provider_name,
      effective_model: globalMain.model_id,
      reason: null,
    };
  } else {
    mainRoute = {
      role: "main",
      origin: "default",
      model_uuid: null,
      source_uuid: null,
      configured_model: session?.model_id ?? null,
      provider_uuid: null,
      provider_name: null,
      effective_model: session?.model_id ?? null,
      reason: "unassigned",
    };
  }

  return [
    mainRoute,
    ...["awareness", "safeguard", "compactor", "planner"].map((role) => {
      const assigned = store.models.find((m) => m.roles.includes(role)) ?? null;
      if (assigned) {
        return {
          role,
          origin: "global",
          model_uuid: assigned.model_uuid,
          source_uuid: null,
          configured_model: assigned.model_id,
          provider_uuid: assigned.provider_uuid,
          provider_name: assigned.provider_name,
          effective_model: assigned.model_id,
          reason: null,
        };
      }
      if (role === "safeguard") {
        return {
          role: "safeguard",
          origin: "default",
          model_uuid: null,
          source_uuid: null,
          configured_model: null,
          provider_uuid: null,
          provider_name: null,
          effective_model: null,
          reason: "unassigned",
        };
      }
      return {
        role,
        origin: "inherit_main",
        model_uuid: null,
        source_uuid: null,
        configured_model: mainRoute.configured_model,
        provider_uuid: mainRoute.provider_uuid,
        provider_name: mainRoute.provider_name,
        effective_model: mainRoute.effective_model,
        reason: mainRoute.reason,
      };
    }),
  ];
}

function buildConfigView(store, view, session) {
  return {
    revision: "0123456789abcdef",
    file: "ok",
    view,
    providers: store.providers,
    providers_truncated: false,
    oauth: [],
    oauth_truncated: false,
    models: store.models,
    models_truncated: false,
    roles: buildRoleRoutes(session, store, view),
    main_fallback: null,
  };
}

function buildSessionInfo(session, store = loadStore()) {
  return {
    name: session.name ?? session.session_id,
    effort: session.effort ?? "default",
    routes: buildRoleRoutes(session, store, "session"),
    limits: {
      max_output_tokens: 0,
      context_window_limit: 0,
      context_model_alias: "",
      effective_window: 128000,
    },
    usage: currentUsage,
    daemon: {
      version: "0.4.20-fake",
      ipc_protocol: 1,
      capabilities: [],
    },
    observed_at_ms: Date.now(),
  };
}

function emitState(resynced = false) {
  revision += 1;
  currentState = { ...currentState, revision };
  seq += 1;
  writeFrame({
    type: "event",
    event: "state",
    seq,
    state: currentState,
    resynced,
  });
}

function emitOutputAppend(text) {
  const prev = currentState.streaming ?? "";
  const offset = Buffer.byteLength(prev, "utf8");
  revision += 1;
  currentState = {
    ...currentState,
    revision,
    streaming: prev + text,
  };
  seq += 1;
  writeFrame({
    type: "event",
    event: "output_append",
    seq,
    revision,
    offset,
    text,
  });
}

function emitTurn() {
  seq += 1;
  writeFrame({
    type: "event",
    event: "turn",
    seq,
    revision: currentState.revision,
    turn: currentState.turn,
  });
}

function persistBoundMessages() {
  if (!boundSessionId || !currentState) return;
  const store = loadStore();
  const s = store.sessions[boundSessionId];
  if (s) {
    s.messages = currentState.messages;
    s.updated_at = Math.floor(Date.now() / 1000);
    saveStore(store);
  }
}

function replyResult(id, result) {
  writeFrame({ type: "response", id, result });
}

function replyError(id, code, message, extra = {}) {
  writeFrame({
    type: "response",
    id,
    error: { code, message, delivery: "not_sent", ...extra },
  });
}

async function runPromptScenario(turnId, text, attachments = []) {
  const finishTurn = (assistantText, opts = {}) => {
    if (activeRunningTurnId === turnId) {
      activeRunningTurnId = null;
      interruptRequestedForTurnId = null;
    }
    currentState = {
      ...currentState,
      working: false,
      awaiting_approval: false,
      approval_reason: null,
      pending_approval: null,
      gate: null,
      streaming: null,
      messages: assistantText !== null
        ? [...currentState.messages, { role: "assistant", content: assistantText }]
        : currentState.messages,
      turn: {
        id: turnId,
        state: opts.state ?? "finished",
        error: opts.error ?? null,
      },
    };
    currentUsage = {
      last_prompt_tokens: 1200,
      last_cached_tokens: 200,
      output_tokens_total: 350,
      cost_total: 0.0125,
      context: {
        prompt_tokens: 1200,
        effective_window: 128000,
        estimated: false,
        cached_tokens: 200,
        drss_active: false,
      },
    };
    const store = loadStore();
    const s = store.sessions[boundSessionId];
    if (s && !s.name) {
      s.name = "Demo Session Title";
      saveStore(store);
    }
    persistBoundMessages();
    emitState();
    emitTurn();
  };

  // Start running turn with user message appended
  currentState = {
    ...currentState,
    working: true,
    streaming: null,
    messages: [...currentState.messages, { role: "user", content: text }],
    turn: { id: turnId, state: "running", error: null },
  };
  persistBoundMessages();
  emitState();
  emitTurn();

  if (text.includes("FAIL_TURN")) {
    await sleep(10);
    finishTurn(null, { state: "failed", error: "provider rate limit exceeded" });
    return;
  }

  if (text.includes("SLOW_CANCEL")) {
    await sleep(10);
    if (interruptRequestedForTurnId === turnId) {
      finishTurn(null, { state: "interrupted" });
      return;
    }
    emitOutputAppend("Working on long task...");
    if (interruptRequestedForTurnId !== turnId) {
      await new Promise((resolve) => {
        activeCancelResolver = resolve;
      });
    }
    activeCancelResolver = null;
    finishTurn(null, { state: "interrupted" });
    return;
  }

  if (text.includes("APPROVE_TEST")) {
    await sleep(10);
    emitOutputAppend("Preparing command...");
    await sleep(10);
    const callId = `call-${turnCounter}`;
    const reason = "bash: echo hello-from-koma";
    currentState = {
      ...currentState,
      awaiting_approval: true,
      approval_reason: reason,
      pending_approval: { call_id: callId, reason },
      gate: { kind: "tool", reason, supported: externalApprovals },
    };
    emitState();

    const decision = await new Promise((resolve) => {
      pendingApprovalResolver = resolve;
    });
    pendingApprovalResolver = null;

    currentState = {
      ...currentState,
      awaiting_approval: false,
      approval_reason: null,
      pending_approval: null,
      gate: null,
      streaming: null,
      messages: [
        ...currentState.messages,
        { role: "assistant", content: "Preparing command..." },
        {
          role: "tool",
          content: decision
            ? "hello-from-koma\n(exit 0)"
            : '{"error":"approval_rejected","executed":false}',
        },
      ],
    };
    emitState();
    await sleep(10);
    const finalReply = decision ? "Command approved and executed." : "Command was rejected.";
    emitOutputAppend(finalReply);
    await sleep(10);
    finishTurn(finalReply);
    return;
  }

  if (text.includes("AUTO_TOOL")) {
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        { role: "tool", content: '{"tool":"read_file","lines":42}' },
      ],
    };
    emitState();
    await sleep(10);
    emitOutputAppend("Read ");
    emitOutputAppend("42 lines.");
    await sleep(10);
    finishTurn("Read 42 lines.");
    return;
  }

  if (text.includes("TOOL_CALLS")) {
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-read-1",
              name: "read",
              arguments: JSON.stringify({ path: "/tmp/demo.txt" }),
            },
          ],
        },
      ],
    };
    emitState();
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        { role: "tool", tool_call_id: "call-read-1", content: "demo file contents" },
      ],
    };
    emitState();
    await sleep(5);
    finishTurn("Read the file.");
    return;
  }

  if (text.includes("MINION_SPAWN")) {
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-task-1",
              name: "task",
              arguments: JSON.stringify({ agent: "researcher", prompt: "find docs" }),
            },
          ],
        },
      ],
    };
    emitState();
    await sleep(10);
    currentState = {
      ...currentState,
      subagents: [
        {
          id: 1,
          name: "researcher",
          label: "find docs",
          status: "running",
          detached: false,
          blocking: true,
          steps: 0,
        },
      ],
    };
    emitState();
    await sleep(10);
    currentState = {
      ...currentState,
      subagents: currentState.subagents.map((sa) => ({ ...sa, status: "done", blocking: false })),
      messages: [
        ...currentState.messages,
        { role: "tool", tool_call_id: "call-task-1", content: "sub-agent #1 finished" },
      ],
    };
    emitState();
    await sleep(5);
    finishTurn("Delegate finished.");
    return;
  }

  if (text.includes("EXTERNAL_SPAWN")) {
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-external-1",
              name: "mcp__t3-code__delegate_task",
              arguments: JSON.stringify({ task: "build the app" }),
            },
          ],
        },
      ],
    };
    emitState();
    await sleep(10);
    currentState = {
      ...currentState,
      messages: [
        ...currentState.messages,
        { role: "tool", tool_call_id: "call-external-1", content: "delegated to t3 child thread" },
      ],
    };
    emitState();
    await sleep(5);
    finishTurn("Delegated externally.");
    return;
  }

  if (text.includes("CHECK_ATTACHMENTS")) {
    const summary = attachments.map((att) => {
      if (att.kind === "image_file") {
        return `image_file(exists=${att.exists},size=${att.size})`;
      }
      return `pasted_text(name=${att.name},len=${att.len})`;
    });
    const reply = `Attachments: ${summary.join(", ")}`;
    await sleep(10);
    emitOutputAppend(reply);
    await sleep(10);
    finishTurn(reply);
    return;
  }

  // Default streaming echo
  const chunks = ["Hello ", "from ", `Koma! (${text})`];
  for (const chunk of chunks) {
    await sleep(5);
    emitOutputAppend(chunk);
  }
  await sleep(5);
  finishTurn(chunks.join(""));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 1. Emit initial hello frame
writeFrame({
  type: "hello",
  protocol: 1,
  binary: { path: "/fake/bin/koma", version: "0.4.20-fake" },
  diagnostics: [],
  capabilities: METHODS.slice(0, 10),
  methods: METHODS,
  features: ["errors.reason", "state.session_info", "create.name"],
  events: ["state", "output_append", "turn"],
  limits: {
    frame_bytes: 41943040,
    request_ids: 65536,
    text_bytes: 2097152,
    attachments: { count: 16, pasted_bytes: 2097152, total_bytes: 33554432 },
  },
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    process.stderr.write("invalid json\n");
    process.exit(1);
  }
  handleRequest(req);
});

function handleRequest(req) {
  const { id, method, params = {} } = req;

  if (method === "create") {
    const store = loadStore();
    const sessionId = randomUUID();
    externalApprovals = Boolean(params.external_approvals);
    const policy = params.policy ?? { plan: "forbid", approval: "reject" };
    const now = Math.floor(Date.now() / 1000);
    const globalMain = store.models.find((m) => m.roles.includes("main")) ?? store.models[0];
    let matchedModel = globalMain;
    let mainPinned = false;
    let localMainUuid = null;
    if (params.model_id) {
      matchedModel = store.models.find((m) => m.model_id === params.model_id);
      if (!matchedModel) {
        replyError(id, "not_found", "unknown model");
        return;
      }
      mainPinned = true;
      localMainUuid = `local-${randomUUID()}`;
    }
    const row = {
      session_id: sessionId,
      name: params.name ?? null,
      workdir: params.cwd,
      kind: "coding",
      created_at: now,
      updated_at: now,
      live: true,
      working: false,
      locked: false,
      policy,
      model_uuid: matchedModel.model_uuid,
      local_main_uuid: localMainUuid,
      main_pinned: mainPinned,
      model_id: matchedModel.model_id,
      effort: "default",
      messages: [],
    };
    store.sessions[sessionId] = row;
    saveStore(store);

    boundSessionId = sessionId;
    revision = 1;
    currentState = {
      revision,
      external_approvals: externalApprovals,
      pending_approval: null,
      gate: null,
      session_id: sessionId,
      cwd: params.cwd,
      model_id: row.model_id,
      policy,
      turn: null,
      working: false,
      awaiting_approval: false,
      approval_reason: null,
      pending_count: 0,
      messages: [],
      subagents: [],
      streaming: null,
    };

    replyResult(id, { state: currentState, session_info: buildSessionInfo(row) });
    return;
  }

  if (method === "resume") {
    const store = loadStore();
    const row = store.sessions[params.session_id];
    if (!row || row.kind !== "coding") {
      replyError(id, "not_found", "unknown session");
      return;
    }
    externalApprovals = Boolean(params.external_approvals);
    const policy = params.policy ?? row.policy ?? { plan: "forbid", approval: "reject" };
    row.policy = policy;
    row.live = true;
    saveStore(store);

    boundSessionId = row.session_id;
    revision = 1;
    currentState = {
      revision,
      external_approvals: externalApprovals,
      pending_approval: null,
      gate: null,
      session_id: row.session_id,
      cwd: row.workdir,
      model_id: row.model_id,
      policy,
      turn: null,
      working: false,
      awaiting_approval: false,
      approval_reason: null,
      pending_count: 0,
      messages: row.messages ?? [],
      subagents: [],
      streaming: null,
    };

    replyResult(id, { state: currentState, session_info: buildSessionInfo(row) });
    return;
  }

  if (method === "state") {
    const store = loadStore();
    const row = store.sessions[boundSessionId];
    replyResult(id, { state: currentState, session_info: buildSessionInfo(row) });
    return;
  }

  if (method === "sessions.info") {
    const store = loadStore();
    const row = store.sessions[boundSessionId];
    replyResult(id, { session_info: buildSessionInfo(row) });
    return;
  }

  if (method === "sessions.list") {
    const store = loadStore();
    const kind = params.kind ?? "all";
    const rows = Object.values(store.sessions)
      .filter((s) => kind === "all" || s.kind === kind)
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
      .map((s) => ({
        session_id: s.session_id,
        name: s.name,
        workdir: s.workdir,
        kind: s.kind,
        created_at: s.created_at,
        updated_at: s.updated_at,
        live: s.live,
        working: s.working,
        locked: s.locked,
        bound: s.session_id === boundSessionId,
        parent_session_id: null,
        room_session_id: null,
        room_live: false,
      }));
    replyResult(id, { sessions: rows, next_cursor: null });
    return;
  }

  if (method === "sessions.stop") {
    const store = loadStore();
    const row = store.sessions[params.session_id];
    if (!row) {
      replyResult(id, { stopped: true, was_live: false });
      return;
    }
    const wasLive = Boolean(row.live);
    row.live = false;
    saveStore(store);
    replyResult(id, { stopped: true, was_live: wasLive });
    return;
  }

  if (method === "sessions.delete") {
    const store = loadStore();
    const row = store.sessions[params.session_id];
    if (!row) {
      replyError(id, "not_found", "unknown session");
      return;
    }
    if (params.session_id === boundSessionId) {
      replyError(id, "invalid_state", "cannot delete bound session", { reason: "bound_self" });
      return;
    }
    if (row.live) {
      replyError(id, "invalid_state", "session is live", { reason: "live" });
      return;
    }
    delete store.sessions[params.session_id];
    saveStore(store);
    replyResult(id, {
      deleted: true,
      kind: row.kind,
      orphaned_room_session_id: null,
    });
    return;
  }

  if (method === "sessions.transcript") {
    const store = loadStore();
    const row = store.sessions[params.session_id];
    if (!row) {
      replyError(id, "not_found", "unknown session");
      return;
    }
    const since = params.since ?? 0;
    const messages = (row.messages ?? [])
      .map((m, idx) => ({
        id: idx + 1,
        role: m.role,
        text: m.content,
        created_at: row.created_at ?? 1700000000,
      }))
      .filter((m) => m.id > since);
    replyResult(id, {
      session_id: row.session_id,
      live: Boolean(row.live),
      messages,
      next_since: null,
    });
    return;
  }

  if (method === "skills.list") {
    const store = loadStore();
    replyResult(id, {
      project_workdir: params.workdir ?? null,
      skills: store.skills,
      diagnostics: [],
      diagnostics_truncated: false,
      next_cursor: null,
    });
    return;
  }

  if (method === "config.get") {
    const store = loadStore();
    const view = params.view ?? (boundSessionId ? "session" : "global");
    const row = boundSessionId ? store.sessions[boundSessionId] : null;
    replyResult(id, buildConfigView(store, view, row));
    return;
  }

  if (method === "configure") {
    const store = loadStore();
    const requestedModels = params.models ?? {};
    const resolved = [];
    for (const [role, spec] of Object.entries(requestedModels)) {
      if (!PUBLIC_ROLES.includes(role)) {
        replyError(id, "invalid_request", `unknown model role '${role}'`);
        return;
      }
      const provider = store.providers.find((p) => !p.managed && p.name === spec.provider);
      if (!provider) {
        replyError(id, "invalid_request", `unknown or managed provider '${spec.provider}'`);
        return;
      }
      const matched = store.models.find(
        (m) =>
          m.provider_uuid === provider.provider_uuid &&
          m.model_id === spec.model_id &&
          (m.route ?? null) === (spec.route ?? null),
      );
      if (!matched) {
        replyError(id, "invalid_request", `unknown model/provider for role '${role}'`);
        return;
      }
      resolved.push([role, spec, matched]);
    }

    const claimedRoles = new Set(resolved.map(([role]) => role));
    for (const model of store.models) {
      model.roles = model.roles.filter((r) => !claimedRoles.has(r));
    }

    const modelsOut = {};
    for (const [role, spec, matched] of resolved) {
      if (!matched.roles.includes(role)) {
        matched.roles.push(role);
      }
      modelsOut[role] = {
        uuid: matched.model_uuid,
        model_id: matched.model_id,
        provider: spec.provider,
      };
      if (role === "main" && boundSessionId && store.sessions[boundSessionId]) {
        const sess = store.sessions[boundSessionId];
        sess.model_uuid = matched.model_uuid;
        sess.model_id = matched.model_id;
        sess.main_pinned = true;
        sess.local_main_uuid = `local-${randomUUID()}`;
        sess.effort = "default";
        currentState = { ...currentState, model_id: matched.model_id };
      }
    }

    saveStore(store);
    replyResult(id, { providers: [], models: modelsOut });
    return;
  }

  if (method === "config.roles.unassign") {
    const role = params.role;
    if (!PUBLIC_ROLES.includes(role)) {
      replyError(id, "invalid_request", `unknown role '${role}'`, { reason: "out_of_range" });
      return;
    }
    const scope = params.scope ?? "global";
    if (scope !== "global" && scope !== "session") {
      replyError(id, "invalid_request", 'scope must be "global" or "session"', {
        reason: "out_of_range",
      });
      return;
    }
    if (scope === "session") {
      if (role !== "main") {
        replyError(id, "invalid_request", "scope session accepts only role main", {
          reason: "out_of_range",
        });
        return;
      }
      if (!boundSessionId) {
        replyError(id, "invalid_state", "no session bound", { reason: "wrong_binding" });
        return;
      }
      const store = loadStore();
      const sess = store.sessions[boundSessionId];
      const wasPinned = Boolean(sess.main_pinned);
      const previous = wasPinned ? (sess.local_main_uuid ?? sess.model_uuid) : null;
      if (wasPinned) {
        const globalMain = store.models.find((m) => m.roles.includes("main")) ?? null;
        sess.main_pinned = false;
        sess.local_main_uuid = null;
        sess.effort = "default";
        if (globalMain) {
          sess.model_uuid = globalMain.model_uuid;
          sess.model_id = globalMain.model_id;
          currentState = { ...currentState, model_id: globalMain.model_id };
        }
        saveStore(store);
      }
      replyResult(id, {
        changed: wasPinned,
        previous_model_uuid: previous,
        config: buildConfigView(store, "session", sess),
        propagation: wasPinned ? { bound: "applied_by_daemon" } : {},
        session_info: buildSessionInfo(sess, store),
      });
      return;
    }

    const store = loadStore();
    const holder = store.models.find((m) => m.roles.includes(role)) ?? null;
    if (holder) {
      holder.roles = holder.roles.filter((r) => r !== role);
      saveStore(store);
    }
    const boundRow = boundSessionId ? store.sessions[boundSessionId] : null;
    replyResult(id, {
      changed: Boolean(holder),
      previous_model_uuid: holder?.model_uuid ?? null,
      config: buildConfigView(store, "global", null),
      propagation: holder
        ? {
            bound: boundRow ? "reloaded" : "not_bound",
            broadcast: "sent",
            rebind: "not_needed",
            rooms: "next_start",
          }
        : {},
      ...(boundRow ? { session_info: buildSessionInfo(boundRow, store) } : {}),
    });
    return;
  }

  if (method === "config.internet.set") {
    if (!boundSessionId) {
      replyError(id, "invalid_state", "no session bound", { reason: "wrong_binding" });
      return;
    }
    if (params.mode !== "simple" && params.mode !== "full") {
      replyError(id, "invalid_request", 'mode must be "simple" or "full"');
      return;
    }
    const store = loadStore();
    const row = store.sessions[boundSessionId];
    if (row) {
      row.internet_mode = params.mode;
      saveStore(store);
    }
    replyResult(id, { internet_mode: params.mode });
    return;
  }

  if (method === "config.limits.get") {
    if (!boundSessionId) {
      replyError(id, "invalid_state", "no session bound", { reason: "wrong_binding" });
      return;
    }
    replyResult(id, {
      max_output_tokens: 0,
      context_window_limit: 0,
      context_model_alias: "",
      effective_window: 128000,
    });
    return;
  }

  if (method === "config.effort.get") {
    const store = loadStore();
    const row = store.sessions[boundSessionId];
    const mainModelUuid = row ? (row.local_main_uuid ?? row.model_uuid) : null;
    replyResult(id, {
      state: "ready",
      options: ["default", "low", "medium", "high"],
      selected: row?.effort ?? "default",
      note: null,
      main_model_uuid: mainModelUuid,
    });
    return;
  }

  if (method === "config.effort.set") {
    const store = loadStore();
    const row = store.sessions[boundSessionId];
    const mainModelUuid = row ? (row.local_main_uuid ?? row.model_uuid) : null;
    if (params.if_main_model !== undefined && params.if_main_model !== mainModelUuid) {
      replyError(id, "invalid_state", "the session's Main model changed", {
        reason: "main_changed",
      });
      return;
    }
    if (!["default", "low", "medium", "high"].includes(params.effort)) {
      replyError(id, "invalid_request", "effort not offered", { reason: "not_offered" });
      return;
    }
    row.effort = params.effort;
    saveStore(store);
    replyResult(id, {
      effort: params.effort,
      main_model_uuid: mainModelUuid,
      superseded: false,
      session_info: buildSessionInfo(row, store),
    });
    return;
  }

  if (method === "submit") {
    turnCounter += 1;
    const turnId = `turn-${turnCounter}`;
    activeRunningTurnId = turnId;
    interruptRequestedForTurnId = null;
    // Ingest attachment metadata synchronously during submit, mirroring real Koma.
    const ingested = (params.attachments ?? []).map((att) => {
      if (att.kind === "image_file") {
        const exists = existsSync(att.path);
        const size = exists ? statSync(att.path).size : 0;
        return { kind: "image_file", exists, size };
      }
      return { kind: "pasted_text", name: att.name ?? "", len: att.text.length };
    });
    replyResult(id, { disposition: "started", turn_id: turnId, reason: null });
    void runPromptScenario(turnId, params.text, ingested);
    return;
  }

  if (method === "approve") {
    if (!pendingApprovalResolver) {
      replyError(id, "invalid_state", "no pending approval");
      return;
    }
    const resolve = pendingApprovalResolver;
    replyResult(id, { approved: Boolean(params.approve) });
    resolve(Boolean(params.approve));
    return;
  }

  if (method === "interrupt") {
    if (activeRunningTurnId === params.turn_id) {
      interruptRequestedForTurnId = params.turn_id;
      const resolve = activeCancelResolver;
      replyResult(id, {
        disposition: "interrupted",
        turn_id: params.turn_id,
        reason: null,
      });
      resolve?.();
      return;
    }
    replyResult(id, {
      disposition: "rejected",
      turn_id: params.turn_id,
      reason: { code: "stale_turn", message: "turn already finished" },
    });
    return;
  }

  if (method === "detach") {
    replyResult(id, { detached: true });
    process.exit(0);
  }

  replyError(id, "unsupported_method", `Unsupported fake method: ${method}`);
}
