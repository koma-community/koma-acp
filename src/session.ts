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
import { toAcpError } from "./errors.js";
import { convertPromptToKomaInput } from "./prompt.js";
import { describeApprovalGate, describeToolMessage } from "./tools.js";
import type { ApprovalMode, KomaAcpLogger } from "./types.js";

interface ActiveTurn {
  turnId: string | null;
  previousTurnId: string | null;
  submitted: boolean;
  cancelRequested: boolean;
  abortController: AbortController;
  settled: boolean;
  inProgressToolCalls: string[];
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

    for (const msg of this.lastState.messages) {
      this.emitHistoricalMessage(msg.role, msg.content);
    }
    await this.flushNotifications();
  }

  /**
   * Advertises effective Koma skills as ACP slash commands after session creation/load/resume.
   */
  scheduleAvailableCommandsUpdate(): void {
    if (!this.komaSession.supports("skills.list")) return;
    setImmediate(() => {
      if (this.closed) return;
      void this.publishAvailableCommands();
    });
  }

  private async publishAvailableCommands(): Promise<void> {
    try {
      const result = await this.komaSession.listSkills({
        scope: "all",
        workdir: this.cwd,
        limit: 200,
      });
      if (this.closed) return;
      const commands = buildAvailableCommandsFromSkills(result.skills);
      if (commands.length > 0) {
        this.enqueueUpdate({
          sessionUpdate: "available_commands_update",
          availableCommands: commands,
        });
      }
    } catch (err) {
      this.logger("debug", "Unable to list Koma skills for available_commands_update", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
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
      } else if (msg.role === "tool") {
        this.emitObservedToolMessage(msg.content);
      }
    }
    this.committedCount = state.messages.length;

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

  private emitObservedToolMessage(content: string): void {
    const turn = this.activeTurn;
    const pairedCallId = turn?.inProgressToolCalls.shift();

    if (pairedCallId) {
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: pairedCallId,
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: content,
            },
          },
        ],
      });
      return;
    }

    this.toolCounter += 1;
    const toolCallId = `koma-tool-${this.toolCounter}`;
    const descriptor = describeToolMessage(content, this.toolCounter);
    this.enqueueUpdate({
      sessionUpdate: "tool_call",
      toolCallId,
      title: descriptor.title,
      ...(descriptor.name ? { name: descriptor.name } : {}),
      kind: descriptor.kind,
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: content,
          },
        },
      ],
    });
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
      this.enqueueUpdate({
        sessionUpdate: "tool_call",
        toolCallId: pending.call_id,
        title: descriptor.title,
        ...(descriptor.name ? { name: descriptor.name } : {}),
        kind: descriptor.kind,
        status: "pending",
      });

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
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "in_progress",
      });
    } else {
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

    // Finalize any approved tool calls that never had a paired tool message.
    while (turn.inProgressToolCalls.length > 0) {
      const id = turn.inProgressToolCalls.shift()!;
      this.enqueueUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: observed.state === "finished" ? "completed" : "failed",
      });
    }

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
