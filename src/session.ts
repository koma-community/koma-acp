import * as acp from "@agentclientprotocol/sdk";
import { SdkError, type Event as KomaEvent, type HelloLimits, type Session, type State as KomaState } from "@koma-community/sdk";
import {
  applyRoleModelSelection,
  buildAvailableCommandsFromSkills,
  buildModeState,
  buildSessionConfigSnapshot,
  getModelRoleForConfigId,
  isApprovalMode,
  MODE_CONFIG_ID,
  THOUGHT_LEVEL_CONFIG_ID,
} from "./config.js";
import {
  BUILTIN_COMMANDS,
  mergeAvailableCommands,
  parseLocalCommand,
  runLocalCommand,
} from "./commands.js";
import { toAcpError } from "./errors.js";
import { convertPromptToKomaInput } from "./prompt.js";
import {
  describeApprovalGate,
  describeToolCall,
  describeToolMessage,
  toolResultFailed,
  type AgentSpawnInfo,
} from "./tools.js";
import type { ApprovalMode, KomaAcpLogger } from "./types.js";

interface ActiveTurn {
  turnId: string | null;
  previousTurnId: string | null;
  submitted: boolean;
  cancelRequested: boolean;
  abortController: AbortController;
  settled: boolean;
  inProgressToolCalls: string[];
  toolCallIds: string[];
  resolve: (response: acp.PromptResponse) => void;
  reject: (error: unknown) => void;
}

export interface KomaSessionBridgeOptions {
  komaSession: Session;
  initialState: KomaState;
  client: acp.AgentContext;
  clientCapabilities: acp.ClientCapabilities;
  limits?: HelloLimits;
  initialMode: ApprovalMode;
  externalApprovals: boolean;
  logger: KomaAcpLogger;
}

/**
 * Bridges a single live Koma SDK `Session` to ACP notifications, prompts,
 * approvals, cancellation, modes, and configuration options.
 */
export class KomaSessionBridge {
  readonly sessionId: string;
  readonly cwd: string;

  private readonly komaSession: Session;
  private readonly client: acp.AgentContext;
  private readonly clientCapabilities: acp.ClientCapabilities;
  private readonly limits?: HelloLimits;
  private readonly externalApprovals: boolean;
  private readonly logger: KomaAcpLogger;

  private mode: ApprovalMode;
  private lastState: KomaState;
  private committedCount: number;
  private streamedText = "";
  private currentAssistantMessageId: string | null = null;
  private messageCounter = 0;
  private toolCounter = 0;
  private lastAdvertisedTitle: string | null = null;

  private readonly handledApprovals = new Set<string>();
  private readonly reportedUnsupportedGates = new Set<string>();

  /** Tool calls already sent to the client, keyed by Koma's tool call id. */
  private readonly emittedToolCalls = new Map<
    string,
    { name: string; status: "in_progress" | "completed" | "failed"; agentSpawn: AgentSpawnInfo | null }
  >();
  /** Ordered emitted call ids still waiting for a result (FIFO pairing fallback). */
  private readonly pendingToolCallIds: string[] = [];
  /** Sub-agent id -> last announced status, so one ACP update is sent per change. */
  private readonly emittedSubagents = new Map<number, string>();
  /** Sub-agents already referenced by an internal spawn call. */
  private readonly linkedSubagents = new Set<number>();
  /** Internal spawn calls that may still need a session reference. */
  private readonly spawnCalls = new Map<string, AgentSpawnInfo>();
  private readonly linkedSpawnCalls = new Set<string>();

  private activeTurn: ActiveTurn | null = null;
  private notifyChain: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly eventLoopAbort = new AbortController();
  private readonly eventLoopPromise: Promise<void>;

  constructor(options: KomaSessionBridgeOptions) {
    this.komaSession = options.komaSession;
    this.sessionId = options.komaSession.sessionId;
    this.cwd = options.initialState.cwd;
    this.client = options.client;
    this.clientCapabilities = options.clientCapabilities;
    this.limits = options.limits;
    this.externalApprovals = options.externalApprovals;
    this.logger = options.logger;

    this.mode = options.externalApprovals ? options.initialMode : "reject";
    this.lastState = options.initialState;
    this.committedCount = options.initialState.messages.length;
    this.lastAdvertisedTitle = options.komaSession.sessionInfo?.name ?? null;

    this.eventLoopPromise = this.runEventLoop();
  }

  getModeState(): acp.SessionModeState {
    return buildModeState(this.mode, this.externalApprovals);
  }

  async getConfigOptions(): Promise<acp.SessionConfigOption[]> {
    const snapshot = await buildSessionConfigSnapshot(
      this.komaSession,
      this.mode,
      this.externalApprovals,
      this.lastState.model_id,
      this.logger,
    );
    return snapshot.configOptions;
  }

  private async refreshSessionRoutes(): Promise<void> {
    try {
      if (this.komaSession.supports("config.limits.get")) {
        // Calling `config.limits.get` triggers `connection.readback()` in Koma's SDK
        // adapter so `config.get({ view: "session" })` sees updated `routes` without
        // touching `state.revision`.
        await this.komaSession.getLimits();
      } else if (!this.activeTurn) {
        this.lastState = await this.komaSession.getState();
      }
    } catch (err) {
      this.logger("debug", "Best-effort Koma route refresh failed", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Replays persisted conversation history to the ACP client (used by `session/load`).
   */
  async replayHistory(): Promise<void> {
    if (this.komaSession.supports("sessions.transcript")) {
      try {
        let since: number | undefined;
        while (true) {
          const page = await this.komaSession.readTranscript({
            session_id: this.sessionId,
            ...(since !== undefined ? { since } : {}),
            limit: 200,
          });
          for (const msg of page.messages) {
            this.emitHistoricalMessage(msg.role, msg.text);
          }
          if (page.next_since === null) break;
          since = page.next_since;
        }
        await this.flushNotifications();
        return;
      } catch (err) {
        this.logger("warn", "Failed to read Koma transcript; falling back to state.messages", {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.replayStateMessages(this.lastState.messages);
    await this.flushNotifications();
  }

  /**
   * Advertises built-in adapter commands plus effective Koma skills as ACP
   * slash commands after session creation/load/resume.
   */
  scheduleAvailableCommandsUpdate(): void {
    setImmediate(() => {
      if (this.closed) return;
      void this.publishAvailableCommands();
    });
  }

  private async publishAvailableCommands(): Promise<void> {
    let skillCommands: acp.AvailableCommand[] = [];
    if (this.komaSession.supports("skills.list")) {
      try {
        const result = await this.komaSession.listSkills({
          scope: "all",
          workdir: this.cwd,
          limit: 200,
        });
        if (this.closed) return;
        skillCommands = buildAvailableCommandsFromSkills(result.skills);
      } catch (err) {
        this.logger("debug", "Unable to list Koma skills for available_commands_update", {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const commands = mergeAvailableCommands(BUILTIN_COMMANDS, skillCommands);
    if (commands.length === 0) return;
    this.enqueueUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: commands,
    });
  }

  async setMode(modeId: string): Promise<void> {
    if (!isApprovalMode(modeId)) {
      throw acp.RequestError.invalidParams(
        { modeId },
        `Unknown Koma ACP mode "${modeId}". Expected "ask", "auto", or "reject".`,
      );
    }
    if (!this.externalApprovals && modeId !== "reject") {
      throw acp.RequestError.invalidParams(
        { modeId },
        'Only "reject" mode is available when external approvals are disabled.',
      );
    }
    if (this.mode === modeId) return;

    this.mode = modeId;
    this.enqueueUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: this.mode,
    });
    const configOptions = await this.getConfigOptions();
    this.enqueueUpdate({
      sessionUpdate: "config_option_update",
      configOptions,
    });
    await this.flushNotifications();
  }

  async setConfigOption(
    request: acp.SetSessionConfigOptionRequest,
  ): Promise<acp.SessionConfigOption[]> {
    if ("type" in request && request.type === "boolean") {
      throw acp.RequestError.invalidParams(
        { configId: request.configId },
        `Unsupported boolean config option "${request.configId}".`,
      );
    }

    const value = String(request.value);

    if (request.configId === MODE_CONFIG_ID) {
      await this.setMode(value);
      return this.getConfigOptions();
    }

    const role = getModelRoleForConfigId(request.configId);
    if (role) {
      const snapshot = await buildSessionConfigSnapshot(
        this.komaSession,
        this.mode,
        this.externalApprovals,
        this.lastState.model_id,
        this.logger,
      );
      let changed = false;
      try {
        changed = await applyRoleModelSelection(this.komaSession, snapshot, role, value);
      } catch (err) {
        throw toAcpError(err, { sessionId: this.sessionId });
      }
      if (changed) {
        await this.refreshSessionRoutes();
      }
      const updated = await this.getConfigOptions();
      this.enqueueUpdate({
        sessionUpdate: "config_option_update",
        configOptions: updated,
      });
      await this.flushNotifications();
      return updated;
    }

    if (request.configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (!this.komaSession.supports("config.effort.set")) {
        throw acp.RequestError.methodNotFound("config.effort.set");
      }
      const snapshot = await buildSessionConfigSnapshot(
        this.komaSession,
        this.mode,
        this.externalApprovals,
        this.lastState.model_id,
        this.logger,
      );
      try {
        await this.komaSession.setEffort({
          effort: value,
          ...(snapshot.mainModelUuid ? { if_main_model: snapshot.mainModelUuid } : {}),
        });
      } catch (err) {
        throw toAcpError(err, { sessionId: this.sessionId });
      }
      const updated = await this.getConfigOptions();
      this.enqueueUpdate({
        sessionUpdate: "config_option_update",
        configOptions: updated,
      });
      await this.flushNotifications();
      return updated;
    }

    throw acp.RequestError.invalidParams(
      { configId: request.configId },
      `Unknown config option "${request.configId}".`,
    );
  }

  /**
   * Executes one ACP `session/prompt` turn against Koma and streams updates until
   * Koma reaches a terminal turn state.
   */
  async prompt(
    blocks: readonly acp.ContentBlock[],
    requestSignal?: AbortSignal,
  ): Promise<acp.PromptResponse> {
    if (this.closed) {
      throw acp.RequestError.sessionNotFound(this.sessionId);
    }
    if (this.activeTurn) {
      throw acp.RequestError.invalidRequest(
        { sessionId: this.sessionId },
        "Another prompt turn is already running on this session.",
      );
    }

    const { input, cleanup } = await convertPromptToKomaInput(blocks, this.limits);

    // Adapter-local slash commands never reach the model. An ACP session runs
    // the full internet tier, so `/internet` is a report, not a Koma turn.
    const local = parseLocalCommand(input.text);
    const localReply = local ? runLocalCommand(local) : null;
    if (localReply !== null) {
      await cleanup();
      this.emitAssistantChunk(localReply);
      await this.flushNotifications();
      return { stopReason: "end_turn" };
    }

    let turnResolve!: (response: acp.PromptResponse) => void;
    let turnReject!: (error: unknown) => void;
    const turnPromise = new Promise<acp.PromptResponse>((resolve, reject) => {
      turnResolve = resolve;
      turnReject = reject;
    });

    const abortController = new AbortController();
    const turn: ActiveTurn = {
      turnId: null,
      previousTurnId: this.lastState.turn?.id ?? null,
      submitted: false,
      cancelRequested: false,
      abortController,
      settled: false,
      inProgressToolCalls: [],
      toolCallIds: [],
      resolve: turnResolve,
      reject: turnReject,
    };

    const onRequestAbort = () => {
      void this.cancel();
    };
    if (requestSignal) {
      if (requestSignal.aborted) {
        turn.cancelRequested = true;
        abortController.abort(requestSignal.reason);
      } else {
        requestSignal.addEventListener("abort", onRequestAbort, { once: true });
      }
    }

    // Install activeTurn BEFORE submitting because Koma SDK events can precede method responses.
    this.activeTurn = turn;
    this.streamedText = "";
    this.currentAssistantMessageId = null;
    this.reportedUnsupportedGates.clear();

    try {
      const submitResult = await this.komaSession.submit(input);

      if (submitResult.disposition !== "started") {
        const reason = submitResult.reason;
        throw acp.RequestError.invalidRequest(
          { disposition: submitResult.disposition, reason },
          reason ? `Koma rejected prompt (${reason.code}): ${reason.message}` : "Koma rejected prompt",
        );
      }

      turn.turnId = submitResult.turn_id;
      turn.submitted = true;
      this.logger("debug", "Koma turn started", {
        sessionId: this.sessionId,
        turnId: turn.turnId,
      });

      if (turn.cancelRequested) {
        void this.interruptKomaTurn(turn);
      }

      // Check if a terminal state event already arrived before `submit()` resolved.
      this.checkTurnCompletion(this.lastState);

      return await turnPromise;
    } catch (err) {
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      if (!turn.settled) {
        turn.settled = true;
      }
      throw toAcpError(err, { sessionId: this.sessionId });
    } finally {
      if (requestSignal) {
        requestSignal.removeEventListener("abort", onRequestAbort);
      }
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      await cleanup();
    }
  }

  /**
   * Cancels the currently active prompt turn (handling ACP `session/cancel`).
   */
  async cancel(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    turn.cancelRequested = true;
    if (!turn.abortController.signal.aborted) {
      turn.abortController.abort(acp.RequestError.requestCancelled());
    }

    if (turn.turnId) {
      await this.interruptKomaTurn(turn);
    }
  }

  /**
   * Detaches from Koma cleanly after cancelling any in-flight prompt turn.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      turn.cancelRequested = true;
      if (!turn.abortController.signal.aborted) {
        turn.abortController.abort(acp.RequestError.requestCancelled());
      }
      if (turn.turnId) {
        await this.komaSession.interrupt(turn.turnId).catch(() => undefined);
      }
      this.settleActiveTurn({ stopReason: "cancelled" });
    }

    this.eventLoopAbort.abort();
    await this.komaSession.detach().catch(async () => {
      await this.komaSession.close().catch(() => undefined);
    });
    await this.eventLoopPromise.catch(() => undefined);
  }

  private async interruptKomaTurn(turn: ActiveTurn): Promise<void> {
    const turnId = turn.turnId;
    if (!turnId || turn.settled || this.closed) return;

    try {
      // If parked at a tool approval gate, reject it so the daemon unblocks promptly.
      const pending = this.lastState.pending_approval;
      if (
        this.lastState.awaiting_approval &&
        pending &&
        this.lastState.gate?.supported
      ) {
        await this.komaSession.approve(pending.call_id, false).catch(() => undefined);
      }

      const res = await this.komaSession.interrupt(turnId);
      if (res.disposition === "rejected") {
        // The turn may have already reached a terminal state; pull authoritative state.
        const fresh = await this.komaSession.getState().catch(() => null);
        if (fresh) {
          this.handleStateUpdate(fresh);
        }
      }
    } catch (err) {
      this.logger("warn", "Failed to interrupt Koma turn", {
        sessionId: this.sessionId,
        turnId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runEventLoop(): Promise<void> {
    while (!this.closed) {
      try {
        for await (const event of this.komaSession.events({
          signal: this.eventLoopAbort.signal,
        })) {
          if (this.closed) return;
          this.handleKomaEvent(event);
        }
        // Stream ended cleanly (adapter detached/exited).
        if (!this.closed && this.activeTurn && !this.activeTurn.settled) {
          this.failActiveTurn(
            acp.RequestError.internalError(
              { sessionId: this.sessionId },
              "Koma SDK event stream ended unexpectedly while a turn was running.",
            ),
          );
        }
        return;
      } catch (err) {
        if (this.closed || this.eventLoopAbort.signal.aborted) {
          return;
        }
        if (err instanceof SdkError && err.code === "event_overflow") {
          this.logger("warn", "Koma event buffer overflowed; resyncing authoritative state", {
            sessionId: this.sessionId,
          });
          // Restarting `session.events()` automatically triggers state readback + resynced event.
          continue;
        }
        this.logger("error", "Koma event loop terminated with error", {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (this.activeTurn && !this.activeTurn.settled) {
          this.failActiveTurn(toAcpError(err, { sessionId: this.sessionId }));
        }
        return;
      }
    }
  }

  private handleKomaEvent(event: KomaEvent): void {
    if (event.event === "output_append") {
      this.lastState = {
        ...this.lastState,
        revision: event.revision,
        streaming: (this.lastState.streaming ?? "") + event.text,
      };
      if (this.activeTurn && event.text.length > 0) {
        this.streamedText += event.text;
        this.emitAssistantChunk(event.text);
      }
      return;
    }

    if (event.event === "state") {
      this.handleStateUpdate(event.state);
      return;
    }

    if (event.event === "turn") {
      if (event.turn !== this.lastState.turn) {
        this.lastState = { ...this.lastState, turn: event.turn };
      }
      this.checkTurnCompletion(this.lastState);
    }
  }

  private handleStateUpdate(state: KomaState): void {
    this.lastState = state;

    if (state.messages.length < this.committedCount) {
      // Compaction or reset reduced transcript length; realign cursor.
      this.committedCount = state.messages.length;
    }

    // Announce child sessions before any tool call can reference them (ACP
    // requires a known child before its `session` content reference).
    this.announceSubagents(state);

    if (!this.activeTurn) {
      this.committedCount = state.messages.length;
      this.streamedText = state.streaming ?? "";
      return;
    }

    // 1. Reconcile newly committed messages.
    for (let i = this.committedCount; i < state.messages.length; i += 1) {
      const msg = state.messages[i];
      if (!msg) continue;

      if (msg.role === "assistant") {
        this.reconcileCommittedAssistantMessage(msg.content);
        this.emitCommittedToolCalls(msg, state);
      } else if (msg.role === "tool") {
        this.emitObservedToolMessage(msg.content, msg.tool_call_id ?? null);
      }
    }
    this.committedCount = state.messages.length;
    this.linkWaitingSpawnCalls(state.subagents ?? []);

    // 2. Reconcile in-progress streaming assistant text.
    const streaming = state.streaming ?? "";
    if (streaming.length > 0) {
      if (streaming.startsWith(this.streamedText)) {
        const delta = streaming.slice(this.streamedText.length);
        if (delta.length > 0) {
          this.streamedText = streaming;
          this.emitAssistantChunk(delta);
        }
      } else if (this.streamedText.length === 0) {
        this.streamedText = streaming;
        this.emitAssistantChunk(streaming);
      } else {
        // Streaming text was replaced with a new message body.
        this.currentAssistantMessageId = null;
        this.streamedText = streaming;
        this.emitAssistantChunk(streaming);
      }
    } else if (this.streamedText.length > 0) {
      this.streamedText = "";
      this.currentAssistantMessageId = null;
    }

    // 3. Handle approval gates.
    this.handleApprovalState(state);

    // 4. Check for turn completion.
    this.checkTurnCompletion(state);
  }

  private reconcileCommittedAssistantMessage(content: string): void {
    if (content.length > 0) {
      if (this.streamedText.length === 0) {
        this.emitAssistantChunk(content);
      } else if (content.startsWith(this.streamedText)) {
        const remainder = content.slice(this.streamedText.length);
        if (remainder.length > 0) {
          this.emitAssistantChunk(remainder);
        }
      } else if (content !== this.streamedText) {
        // Committed text diverged from streamed prefix; emit remaining novel text only if not already contained.
        if (!this.streamedText.includes(content)) {
          this.currentAssistantMessageId = null;
          this.emitAssistantChunk(content);
        }
      }
    }
    this.streamedText = "";
    this.currentAssistantMessageId = null;
  }

  /**
   * Emits the ACP `tool_call` for every call an assistant message requested.
   * Koma's SDK state carries the structured call, so the client sees the real
   * tool name, `name(args)` signature, parsed raw input, and follow-along paths
   * instead of only the tool result text.
   */
  private emitCommittedToolCalls(
    message: KomaState["messages"][number],
    state: KomaState,
  ): void {
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) return;

    const turn = this.activeTurn;
    const subagents = state.subagents ?? [];

    for (const call of calls) {
      if (this.emittedToolCalls.has(call.id)) continue;

      this.toolCounter += 1;
      const descriptor = describeToolCall(call.name, call.arguments, this.toolCounter);
      const spawn = descriptor.agentSpawn;
      const sessionRef = spawn?.origin === "internal"
        ? this.linkSpawnToSubagent(call.id, spawn, subagents)
        : null;

      if (spawn?.origin === "internal") {
        this.spawnCalls.set(call.id, spawn);
      }
      this.emittedToolCalls.set(call.id, {
        name: call.name,
        status: "in_progress",
        agentSpawn: spawn,
      });
      this.pendingToolCallIds.push(call.id);
      if (turn) turn.toolCallIds.push(call.id);

      this.enqueueUpdate({
        sessionUpdate: "tool_call",
        toolCallId: call.id,
        title: descriptor.title,
        name: descriptor.name,
        kind: descriptor.kind,
        status: "in_progress",
        rawInput: descriptor.rawInput,
        ...(descriptor.locations.length > 0 ? { locations: descriptor.locations } : {}),
        ...(sessionRef ? { content: [{ type: "session", sessionId: sessionRef }] } : {}),
        _meta: this.toolCallMeta(call.id, spawn),
      });
    }
  }

  private emitObservedToolMessage(content: string, toolCallId: string | null): void {
    const pairedCallId = this.pairToolResult(toolCallId);

    if (pairedCallId) {
      this.completeToolCall(pairedCallId, content);
      return;
    }

    // No matching call (an older adapter that exposes no tool call ids): show
    // the result as a standalone completed call, as before.
    this.toolCounter += 1;
    const toolCallIdFallback = `koma-tool-${this.toolCounter}`;
    const descriptor = describeToolMessage(content, this.toolCounter);
    this.enqueueUpdate({
      sessionUpdate: "tool_call",
      toolCallId: toolCallIdFallback,
      title: descriptor.title,
      ...(descriptor.name ? { name: descriptor.name } : {}),
      kind: descriptor.kind,
      status: toolResultFailed(content) ? "failed" : "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: content,
          },
        },
      ],
      rawOutput: { output: content },
    });
  }

  /** Finds the emitted call a tool result answers: by id, then FIFO. */
  private pairToolResult(preferred: string | null): string | null {
    if (preferred) {
      const tracked = this.emittedToolCalls.get(preferred);
      if (tracked?.status === "in_progress") return preferred;
    }

    const turn = this.activeTurn;
    if (turn) {
      while (turn.inProgressToolCalls.length > 0) {
        const id = turn.inProgressToolCalls.shift()!;
        if (this.emittedToolCalls.get(id)?.status === "in_progress") return id;
      }
    }

    for (const id of this.pendingToolCallIds) {
      if (this.emittedToolCalls.get(id)?.status === "in_progress") return id;
    }
    return null;
  }

  private completeToolCall(id: string, content: string): void {
    const tracked = this.emittedToolCalls.get(id);
    if (!tracked || tracked.status !== "in_progress") return;

    const failed = toolResultFailed(content);
    tracked.status = failed ? "failed" : "completed";
    const index = this.pendingToolCallIds.indexOf(id);
    if (index >= 0) this.pendingToolCallIds.splice(index, 1);

    this.enqueueUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: tracked.status,
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: content,
          },
        },
      ],
      rawOutput: { output: content },
    });
  }

  private toolCallMeta(
    callId: string,
    spawn: AgentSpawnInfo | null,
  ): Record<string, unknown> {
    return {
      koma: {
        toolCallId: callId,
        ...(spawn ? { agentSpawn: spawn } : {}),
      },
    };
  }

  /**
   * Announces every Koma sub-agent as an ACP child session so the client can
   * tell an internal minion apart from an external agent spawn. The synthetic
   * id is stable for the life of the parent session.
   */
  private announceSubagents(state: KomaState): void {
    const subagents = state.subagents ?? [];
    for (const subagent of subagents) {
      const previous = this.emittedSubagents.get(subagent.id);
      if (previous === subagent.status) continue;

      // A resumed session can restore already-finished minions. Do not
      // announce those as fresh children; only live (or parked) ones matter.
      if (previous === undefined && subagent.status !== "running" && !subagent.blocking) {
        this.emittedSubagents.set(subagent.id, subagent.status);
        continue;
      }
      this.emittedSubagents.set(subagent.id, subagent.status);

      if (this.clientCapabilities.subagents) {
        this.enqueueUpdate({
          sessionUpdate: "subagent_update",
          sessionId: this.subagentSessionId(subagent.id),
          title: subagent.name,
          description: subagent.label,
          cwd: this.cwd,
          state: { state: subagent.status === "running" ? "running" : "idle" },
          _meta: {
            koma: {
              subagentId: subagent.id,
              status: subagent.status,
              detached: subagent.detached,
              blocking: subagent.blocking,
              steps: subagent.steps,
            },
          },
        });
      }
    }

    this.linkWaitingSpawnCalls(subagents);
  }

  private linkWaitingSpawnCalls(
    subagents: NonNullable<KomaState["subagents"]>,
  ): void {
    for (const [callId, spawn] of this.spawnCalls) {
      if (this.linkedSpawnCalls.has(callId)) continue;
      const sessionId = this.linkSpawnToSubagent(callId, spawn, subagents);
      if (!sessionId) continue;
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        content: [{ type: "session", sessionId }],
        _meta: this.toolCallMeta(callId, spawn),
      });
    }
  }

  private linkSpawnToSubagent(
    callId: string,
    spawn: AgentSpawnInfo,
    subagents: NonNullable<KomaState["subagents"]>,
  ): string | null {
    if (spawn.origin !== "internal") return null;
    const running = subagents.filter(
      (subagent) => subagent.status === "running" && !this.linkedSubagents.has(subagent.id),
    );
    const match =
      (spawn.agent ? running.find((subagent) => subagent.name === spawn.agent) : undefined) ??
      running[0];
    if (!match) return null;

    this.linkedSubagents.add(match.id);
    this.linkedSpawnCalls.add(callId);
    return this.subagentSessionId(match.id);
  }

  private subagentSessionId(id: number): string {
    return `koma-subagent:${this.sessionId}:${id}`;
  }

  private handleApprovalState(state: KomaState): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled || !state.awaiting_approval) return;

    const pending = state.pending_approval;
    const gate = state.gate;

    if (pending && gate?.kind === "tool" && gate.supported) {
      if (this.handledApprovals.has(pending.call_id)) return;
      this.handledApprovals.add(pending.call_id);

      const descriptor = describeApprovalGate(
        pending.call_id,
        pending.reason ?? state.approval_reason,
      );
      if (!turn.toolCallIds.includes(pending.call_id)) {
        turn.toolCallIds.push(pending.call_id);
      }

      const existing = this.emittedToolCalls.get(pending.call_id);
      if (existing) {
        this.enqueueUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: pending.call_id,
          title: descriptor.title,
          ...(descriptor.name ? { name: descriptor.name } : {}),
          kind: descriptor.kind,
          status: "pending",
        });
      } else {
        this.emittedToolCalls.set(pending.call_id, {
          name: descriptor.name ?? "tool",
          status: "in_progress",
          agentSpawn: null,
        });
        this.enqueueUpdate({
          sessionUpdate: "tool_call",
          toolCallId: pending.call_id,
          title: descriptor.title,
          ...(descriptor.name ? { name: descriptor.name } : {}),
          kind: descriptor.kind,
          status: "pending",
          _meta: this.toolCallMeta(pending.call_id, null),
        });
      }

      void this.resolveToolApproval(turn, pending.call_id, descriptor);
      return;
    }

    if (gate && !gate.supported) {
      const signature = `${gate.kind}:${gate.reason ?? ""}`;
      if (this.reportedUnsupportedGates.has(signature)) return;
      this.reportedUnsupportedGates.add(signature);

      const title = `Koma is waiting on an unsupported "${gate.kind}" approval gate`;
      const description =
        gate.reason ??
        "This gate cannot be approved externally via Koma SDK v1. Resolve it in Koma or cancel this turn.";

      if (this.clientCapabilities.session?.notices) {
        this.enqueueUpdate({
          sessionUpdate: "notice",
          severity: "warning",
          title,
          description,
        });
      } else {
        this.emitAssistantChunk(`\n\n> **Note:** ${title}. ${description}\n`);
      }
    }
  }

  private async resolveToolApproval(
    turn: ActiveTurn,
    callId: string,
    descriptor: { title: string; name: string | null; kind: acp.ToolKind },
  ): Promise<void> {
    let approved = false;

    try {
      if (turn.cancelRequested || turn.settled || this.closed) {
        approved = false;
      } else if (this.mode === "auto") {
        approved = true;
      } else if (this.mode === "reject") {
        approved = false;
      } else {
        // Interactive "ask" mode: request permission from the ACP client.
        const permissionResponse = await this.client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: this.sessionId,
            toolCall: {
              toolCallId: callId,
              title: descriptor.title,
              ...(descriptor.name ? { name: descriptor.name } : {}),
              kind: descriptor.kind,
              status: "pending",
            },
            options: [
              {
                optionId: "allow_once",
                kind: "allow_once",
                name: "Allow once",
              },
              {
                optionId: "allow_always",
                kind: "allow_always",
                name: "Allow all in session",
              },
              {
                optionId: "reject_once",
                kind: "reject_once",
                name: "Reject",
              },
              {
                optionId: "reject_always",
                kind: "reject_always",
                name: "Reject all in session",
              },
            ],
          },
          {
            cancellationSignal: turn.abortController.signal,
            stopWaitingOnCancel: true,
          },
        );

        if (permissionResponse.outcome.outcome === "selected") {
          switch (permissionResponse.outcome.optionId) {
            case "allow_once":
              approved = true;
              break;
            case "allow_always":
              approved = true;
              await this.setMode("auto").catch(() => undefined);
              break;
            case "reject_always":
              approved = false;
              await this.setMode("reject").catch(() => undefined);
              break;
            case "reject_once":
            default:
              approved = false;
              break;
          }
        } else {
          approved = false;
        }
      }
    } catch (err) {
      // Aborted by session/cancel or client rejected permission request.
      approved = false;
      this.logger("debug", "Permission request did not grant approval", {
        sessionId: this.sessionId,
        callId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (this.closed) return;

    if (approved) {
      // Register in-progress BEFORE awaiting `approve` because Koma events
      // (including the resulting tool message) can precede the method response.
      turn.inProgressToolCalls.push(callId);
      const tracked = this.emittedToolCalls.get(callId);
      if (tracked) tracked.status = "in_progress";
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "in_progress",
      });
    } else {
      const tracked = this.emittedToolCalls.get(callId);
      if (tracked) tracked.status = "failed";
      const pendingIdx = this.pendingToolCallIds.indexOf(callId);
      if (pendingIdx >= 0) this.pendingToolCallIds.splice(pendingIdx, 1);
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "failed",
      });
    }

    try {
      await this.komaSession.approve(callId, approved);
    } catch (err) {
      // Stale/superseded approval call after interrupt or timeout is safe to ignore.
      this.logger("debug", "Koma approve call returned error (may be superseded)", {
        sessionId: this.sessionId,
        callId,
        approved,
        error: err instanceof Error ? err.message : String(err),
      });
      if (approved) {
        const idx = turn.inProgressToolCalls.indexOf(callId);
        if (idx >= 0) {
          turn.inProgressToolCalls.splice(idx, 1);
          const tracked = this.emittedToolCalls.get(callId);
          if (tracked) tracked.status = "failed";
          this.enqueueUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            status: "failed",
          });
        }
      }
    }
  }

  private checkTurnCompletion(state: KomaState): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled || !turn.submitted || !turn.turnId) return;

    const observed = state.turn;
    if (!observed) return;

    // Matching tracked turn reached terminal state.
    if (observed.id === turn.turnId && observed.state !== "running") {
      void this.finalizeActiveTurn(turn, observed);
      return;
    }

    // Tracked turn was replaced by a newer turn (e.g. from another controller).
    if (observed.id !== turn.turnId && observed.id !== turn.previousTurnId) {
      void this.finalizeActiveTurn(turn, {
        id: turn.turnId,
        state: turn.cancelRequested ? "interrupted" : "finished",
        error: null,
      });
    }
  }

  private async finalizeActiveTurn(
    turn: ActiveTurn,
    observed: { id: string; state: "finished" | "interrupted" | "failed"; error: string | null },
  ): Promise<void> {
    if (turn.settled) return;
    turn.settled = true;

    // Finalize any tool calls this turn started without a paired tool message.
    const terminalStatus = observed.state === "finished" ? "completed" : "failed";
    const seen = new Set<string>();
    for (const id of turn.toolCallIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const tracked = this.emittedToolCalls.get(id);
      if (!tracked || tracked.status !== "in_progress") continue;
      tracked.status = terminalStatus;
      const index = this.pendingToolCallIds.indexOf(id);
      if (index >= 0) this.pendingToolCallIds.splice(index, 1);
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: terminalStatus,
      });
    }
    turn.inProgressToolCalls.length = 0;

    // Emit fresh usage and title updates from `sessions.info` if supported.
    await this.emitPostTurnMetadata();
    await this.flushNotifications();

    if (observed.state === "interrupted" || turn.cancelRequested) {
      turn.resolve({ stopReason: "cancelled" });
      return;
    }

    if (observed.state === "failed") {
      turn.reject(
        acp.RequestError.internalError(
          { sessionId: this.sessionId, turnId: observed.id, turnError: observed.error },
          observed.error ?? "Koma turn failed",
        ),
      );
      return;
    }

    turn.resolve({ stopReason: "end_turn" });
  }

  private settleActiveTurn(response: acp.PromptResponse): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.resolve(response);
  }

  private failActiveTurn(error: unknown): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.reject(error);
  }

  private async emitPostTurnMetadata(): Promise<void> {
    if (!this.komaSession.supports("sessions.info")) return;
    try {
      const info = await this.komaSession.info();

      if (info.usage?.context && info.usage.context.effective_window > 0) {
        this.enqueueUpdate({
          sessionUpdate: "usage_update",
          used: info.usage.context.prompt_tokens,
          size: info.usage.context.effective_window,
          ...(info.usage.cost_total > 0
            ? { cost: { amount: info.usage.cost_total, currency: "USD" } }
            : {}),
        });
      }

      if (
        info.name &&
        info.name !== this.sessionId &&
        info.name !== this.lastAdvertisedTitle
      ) {
        this.lastAdvertisedTitle = info.name;
        this.enqueueUpdate({
          sessionUpdate: "session_info_update",
          title: info.name,
          updatedAt: new Date(info.observed_at_ms || Date.now()).toISOString(),
        });
      }
    } catch (err) {
      this.logger("debug", "Skipping post-turn sessions.info refresh", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Replays authoritative state messages (the transcript archive predates tool
   * metadata). Assistant tool calls are paired with their `tool` result by id so
   * a resumed session still shows the real calls, not only their text.
   */
  private replayStateMessages(messages: KomaState["messages"]): void {
    const results = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === "tool" && msg.tool_call_id) {
        results.set(msg.tool_call_id, msg.content);
      }
    }

    for (const msg of messages) {
      if (msg.role === "assistant") {
        for (const call of msg.tool_calls ?? []) {
          this.toolCounter += 1;
          const descriptor = describeToolCall(call.name, call.arguments, this.toolCounter);
          const result = results.get(call.id);
          this.enqueueUpdate({
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: descriptor.title,
            name: descriptor.name,
            kind: descriptor.kind,
            status: result !== undefined && toolResultFailed(result) ? "failed" : "completed",
            rawInput: descriptor.rawInput,
            ...(descriptor.locations.length > 0 ? { locations: descriptor.locations } : {}),
            ...(result !== undefined
              ? {
                  content: [
                    {
                      type: "content",
                      content: { type: "text", text: result },
                    },
                  ],
                  rawOutput: { output: result },
                }
              : {}),
            _meta: this.toolCallMeta(call.id, descriptor.agentSpawn),
          });
        }
        this.emitHistoricalMessage("assistant", msg.content);
      } else if (msg.role === "tool" && msg.tool_call_id && results.has(msg.tool_call_id)) {
        // Already attached to its assistant call.
        continue;
      } else {
        this.emitHistoricalMessage(msg.role, msg.content);
      }
    }
  }

  private emitHistoricalMessage(
    role: "system" | "user" | "assistant" | "tool",
    text: string,
  ): void {
    if (!text) return;
    if (role === "user") {
      this.enqueueUpdate({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
      });
    } else if (role === "assistant") {
      this.enqueueUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    } else if (role === "tool") {
      this.toolCounter += 1;
      const toolCallId = `koma-history-tool-${this.toolCounter}`;
      const descriptor = describeToolMessage(text, this.toolCounter);
      this.enqueueUpdate({
        sessionUpdate: "tool_call",
        toolCallId,
        title: descriptor.title,
        ...(descriptor.name ? { name: descriptor.name } : {}),
        kind: descriptor.kind,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
      });
    }
  }

  private emitAssistantChunk(text: string): void {
    if (!text) return;
    if (!this.currentAssistantMessageId) {
      this.messageCounter += 1;
      this.currentAssistantMessageId = `koma-msg-${this.messageCounter}`;
    }
    this.enqueueUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: this.currentAssistantMessageId,
      content: { type: "text", text },
    });
  }

  private enqueueUpdate(update: acp.SessionUpdate): void {
    if (this.closed) return;
    this.notifyChain = this.notifyChain
      .then(() =>
        this.client.notify(acp.methods.client.session.update, {
          sessionId: this.sessionId,
          update,
        }),
      )
      .catch((err) => {
        this.logger("debug", "Failed to send session/update notification", {
          sessionId: this.sessionId,
          updateType: update.sessionUpdate,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async flushNotifications(): Promise<void> {
    await this.notifyChain;
  }
}
