import { isAbsolute } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { v7 as uuid7 } from "uuid";
import { z } from "zod";
import {
  agent,
  RequestError,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type ResumeSessionRequest,
  type NewSessionResponse,
  type ResumeSessionResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SessionConfigOption,
  type PromptRequest,
  type PromptResponse,
  type SessionUpdate,
  type ToolCallContent,
  type ToolCallStatus,
} from "@agentclientprotocol/sdk/unstable";
import * as wire from "./wire.js";
import { type Json, type JsonObject } from "./wire.js";
import { CodingPlan } from "./auth.js";
import { promptContent, toolContent, toolResult } from "./content.js";
import { FrameAssembly, fragment } from "./frames.js";
import { HistoryStore, forkRequest, type ForkRequest } from "./history.js";
import { Pending } from "./rpc.js";

const exec = promisify(execFile);
interface Client {
  request(method: string, params: JsonObject): Promise<unknown>;
  notify(method: string, params: JsonObject): Promise<void>;
}
export class Session {
  snapshot?: wire.Snapshot;
  completion?: Pending<PromptResponse>;
  configuration?: Pending<z.infer<typeof wire.executionState>>;
  lastSequence = -1;
  productTurnId?: string | null;
  textEmitted = false;
  readonly toolInputs = new Map<string, Json>();
  readonly tools = new Set<string>();
  readonly toolUpdates = new Map<string, z.infer<typeof wire.tool>>();
  constructor(readonly cwd: string) {}
}
export class ZcodeAdapter {
  client?: Client;
  account?: CodingPlan;
  initialized = false;
  elicitation = false;
  readonly sessions = new Map<string, Session>();
  readonly forkSnapshots = new Map<
    string,
    Pending<z.infer<typeof wire.forkSnapshot>>
  >();
  readonly frames = new Map<string, FrameAssembly>();
  constructor(
    readonly backend: (method: string, params: JsonObject) => Promise<Json>,
    readonly store: HistoryStore = new HistoryStore(),
  ) {}
  async rpc(method: string, params: JsonObject): Promise<Json> {
    try {
      return await this.backend(method, params);
    } catch (error) {
      if (error instanceof RequestError)
        throw RequestError.internalError({
          reason: `ZCode request ${method} failed`,
          code: error.code,
        });
      throw error;
    }
  }
  session(id: string): Session {
    const session = this.sessions.get(id);
    if (!session)
      throw RequestError.invalidParams({
        reason: "Session is not open on this connection",
      });
    return session;
  }
  requireInitialized(): void {
    if (!this.initialized)
      throw RequestError.invalidRequest({ reason: "Initialize first" });
  }
  app(): ReturnType<typeof agent> {
    const app = agent().onConnect(({ client }) => {
      this.client = client;
    });
    app.onRequest("initialize", ({ params }) => this.initialize(params));
    app.onRequest("session/new", ({ params }) => {
      this.requireInitialized();
      return this.openSession(params);
    });
    app.onRequest("session/resume", ({ params }) => {
      this.requireInitialized();
      return this.openSession(params);
    });
    app.onRequest("session/prompt", ({ params }) => {
      this.requireInitialized();
      return this.prompt(params);
    });
    app.onRequest("session/set_config_option", ({ params }) => {
      this.requireInitialized();
      return this.configure(params);
    });
    app.onRequest("session/close", async ({ params }) => {
      this.requireInitialized();
      const session = this.session(params.sessionId);
      if (session.completion)
        throw RequestError.invalidRequest({
          reason: "Cancel the active turn before closing",
        });
      await this.rpc("session/close", { sessionId: params.sessionId });
      this.sessions.delete(params.sessionId);
      return {};
    });
    app.onNotification("session/cancel", async ({ params }) => {
      this.requireInitialized();
      this.session(params.sessionId);
      await this.rpc("session/stop", { sessionId: params.sessionId });
    });
    app.onRequest("_zcode/commands", wire.commandProbe, ({ params }) => {
      this.requireInitialized();
      return this.commands(params);
    });
    app.onRequest(
      "_zcode/compactions",
      z.object({ session_id: z.string() }),
      ({ params }) => {
        this.requireInitialized();
        return this.store.compactions(params.session_id);
      },
    );
    app.onRequest("_zcode/fork", forkRequest, ({ params }) => {
      this.requireInitialized();
      return this.fork(params);
    });
    return app;
  }
  async initialize(request: InitializeRequest): Promise<InitializeResponse> {
    if (request.protocolVersion !== 1)
      throw RequestError.invalidParams({ reason: "ACP v1 is required" });
    const capabilities = wire.record.parse(
      await this.rpc("runtime/capabilities", {}),
    );
    if (capabilities.sessionLifecycleWorkspace !== true)
      throw RequestError.invalidParams({
        reason: "ZCode requires app-server sessionLifecycleWorkspace support",
      });
    if (this.account) {
      try {
        await this.rpc(
          "provider/updateAccountConfig",
          await this.account.initialize(),
        );
      } catch (error) {
        if (error instanceof z.ZodError)
          throw RequestError.invalidParams({
            reason:
              "ZCode login or provider configuration has an unsupported format",
          });
        throw error;
      }
    }
    this.elicitation = request.clientCapabilities?.elicitation?.form != null;
    this.initialized = true;
    return {
      protocolVersion: 1,
      agentInfo: { name: "zcode-acp", version: "0.1.0" },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {} },
      },
    };
  }
  options(snapshot: wire.Snapshot): SessionConfigOption[] {
    const settings = snapshot.settings,
      available = settings.model.available.filter(
        (model) => model.disabledReason == null,
      ),
      current = settings.model.current;
    if (!available.length || !current)
      throw RequestError.invalidParams({
        reason:
          "ZCode advertised no available default model; configure a provider or sign in",
      });
    if (
      !available.some(
        (model) => wire.modelId(model.ref) === wire.modelId(current),
      )
    )
      throw RequestError.invalidParams({
        reason:
          "ZCode's default model is unavailable; select an available model in ZCode",
      });
    const result: SessionConfigOption[] = [
      {
        id: "mode",
        name: "Permissions",
        category: "mode",
        type: "select",
        currentValue: settings.mode.current,
        options: ["build", "edit", "guarded", "yolo"].map((value) => ({
          value,
          name: value,
        })),
      },
    ];
    if (settings.planEnabled != null)
      result.push({
        id: "plan",
        name: "Plan",
        description:
          "Plan work before executing it. This does not grant tool permissions.",
        type: "select",
        currentValue: settings.planEnabled ? "on" : "off",
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      });
    result.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: wire.modelId(current),
      options: available.map((model) => ({
        value: wire.modelId(model.ref),
        name: model.label,
        description: model.description,
      })),
    });
    const thoughts = settings.thoughtLevel;
    if (thoughts.enabled && thoughts.current != null)
      result.push({
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: thoughts.current,
        options: thoughts.available.map((level) => ({
          value: level.value,
          name: level.label,
        })),
      });
    return result;
  }
  async readExecutionState(id: string): Promise<void> {
    const session = this.session(id);
    if (!session.snapshot) throw new Error("ZCode session has no settings");
    if (session.configuration)
      throw RequestError.invalidRequest({
        reason: "Configuration read in progress",
      });
    const pending = new Pending<z.infer<typeof wire.executionState>>();
    session.configuration = pending;
    const connectionId = uuid7(),
      topic = `conversation/${id}`;
    let subscription: z.infer<typeof wire.subscription> | undefined;
    try {
      subscription = wire.subscription.parse(
        await this.rpc("v4/conversation/subscribe", {
          topic,
          connectionId,
          clientMode: "desktop-continuous",
        }),
      );
      const state = await pending.wait(30_000);
      session.snapshot.settings.mode.current = state.mode;
      session.snapshot.settings.planEnabled = state.planEnabled;
    } finally {
      this.frames.delete(topic);
      session.configuration = undefined;
      if (subscription)
        await this.rpc("v4/conversation/unsubscribe", {
          topic,
          connectionId,
          subscriptionId: subscription.ack.subscriptionId,
        });
    }
  }
  async openSession(request: NewSessionRequest): Promise<NewSessionResponse>;
  async openSession(
    request: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse>;
  async openSession(
    request: NewSessionRequest | ResumeSessionRequest,
  ): Promise<NewSessionResponse | ResumeSessionResponse> {
    if (!isAbsolute(request.cwd))
      throw RequestError.invalidParams({
        reason: "Workspace must be absolute",
      });
    if (request.additionalDirectories?.length)
      throw RequestError.invalidParams({
        reason: "Additional workspace directories are not supported",
      });
    if (
      request.mcpServers?.some(
        (server) => !("type" in server) || server.type !== "http",
      )
    )
      throw RequestError.invalidParams({
        reason: "Only HTTP MCP is supported",
      });
    const id = "sessionId" in request ? request.sessionId : uuid7();
    if (this.sessions.has(id))
      throw RequestError.invalidParams({ reason: "Session is already open" });
    const cwd = await realpath(request.cwd),
      session = new Session(cwd);
    this.sessions.set(id, session);
    const payload: JsonObject = {
      sessionId: id,
      workspace: { workspacePath: cwd, workspaceKey: cwd },
      mcpServers: wire.json.parse(request.mcpServers ?? []),
    };
    if (!("sessionId" in request))
      Object.assign(payload, { mode: "build", titleGenerationEnabled: false });
    try {
      session.snapshot = wire.snapshot.parse(
        await this.rpc(
          "sessionId" in request ? "session/resume" : "session/create",
          payload,
        ),
      );
      if (
        session.snapshot.session.sessionId !== id ||
        (await realpath(session.snapshot.session.workspace.workspacePath)) !==
          cwd
      )
        throw new Error("ZCode returned a session for another workspace");
      await this.readExecutionState(id);
      await this.rpc("session/subscribe", {
        sessionId: id,
        deliveryKind: "desktop-continuous",
        includeSnapshot: false,
      });
      const configOptions = this.options(session.snapshot);
      return "sessionId" in request
        ? { configOptions }
        : { sessionId: id, configOptions };
    } catch (error) {
      this.sessions.delete(id);
      throw error;
    }
  }
  async configure(
    request: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.session(request.sessionId);
    if (session.completion)
      throw RequestError.invalidRequest({
        reason: "Configuration cannot change during a turn",
      });
    if (!session.snapshot) throw new Error("ZCode session has no settings");
    const option = this.options(session.snapshot).find(
      (option) => option.id === request.configId,
    );
    if (
      !option ||
      option.type !== "select" ||
      !option.options.some(
        (item) => "value" in item && item.value === request.value,
      )
    )
      throw RequestError.invalidParams({
        reason: "Unknown configuration value",
      });
    const payload: JsonObject = { sessionId: request.sessionId };
    let method: string;
    if (request.configId === "model") {
      const selected = session.snapshot.settings.model.available.find(
        (model) => wire.modelId(model.ref) === request.value,
      );
      if (!selected)
        throw RequestError.invalidParams({ reason: "Unknown model" });
      const model: JsonObject = wire.record.parse(selected.ref);
      if (!selected.ref.options && selected.reasoning?.defaultLevel)
        model.options = { reasoningLevel: selected.reasoning.defaultLevel };
      payload.model = model;
      method = "session/setModel";
    } else if (request.configId === "mode" || request.configId === "plan") {
      payload.mode =
        request.configId === "mode"
          ? request.value
          : request.value === "on"
            ? "plan"
            : session.snapshot.settings.mode.current;
      method = "session/setMode";
    } else {
      payload.thoughtLevel = request.value;
      method = "session/setThoughtLevel";
    }
    await this.rpc(method, payload);
    const fresh = wire.snapshot.parse(
      await this.rpc("session/read", { sessionId: request.sessionId }),
    );
    const models = new Map(
      session.snapshot.settings.model.available.map((model) => [
        wire.modelId(model.ref),
        model,
      ]),
    );
    for (const model of fresh.settings.model.available)
      models.set(wire.modelId(model.ref), model);
    fresh.settings.model.available = [...models.values()];
    session.snapshot = fresh;
    await this.readExecutionState(request.sessionId);
    return { configOptions: this.options(fresh) };
  }
  async commands(
    request: z.infer<typeof wire.commandProbe>,
  ): Promise<z.infer<typeof wire.commands>> {
    if (!isAbsolute(request.cwd))
      throw RequestError.invalidParams({
        reason: "Workspace must be absolute",
      });
    const cwd = await realpath(request.cwd),
      payload: JsonObject = {
        workspace: { workspacePath: cwd, workspaceKey: cwd },
      };
    if (
      request.sessionId != null &&
      this.session(request.sessionId).cwd !== cwd
    )
      throw RequestError.invalidParams({
        reason: "Command workspace does not match session",
      });
    const presentation = await this.rpc("workspace/readPresentation", payload);
    if (request.sessionId != null) payload.sessionId = request.sessionId;
    return wire.commands.parse({
      presentation,
      skills: await this.rpc("skills/referenceCatalog", payload),
    });
  }
  async commandPayload(
    request: PromptRequest,
    payload: JsonObject,
    intent: z.infer<typeof wire.commandIntent>,
  ): Promise<[string, JsonObject]> {
    const catalog = await this.commands({
      cwd: this.session(request.sessionId).cwd,
      sessionId: request.sessionId,
    });
    const skill = catalog.skills.skills.find(
      (skill) => `skill:${skill.id}` === intent.command_id,
    );
    if (skill) {
      const label = skill.name
          .replace(/\\/g, "\\\\")
          .replace(/\[/g, "\\[")
          .replace(/\]/g, "\\]"),
        path = skill.path.replace(/\\/g, "\\\\").replace(/>/g, "\\>");
      payload.content =
        `[$${label}](<${path}>)` +
        (intent.arguments ? ` ${intent.arguments}` : "");
      return ["session/send", payload];
    }
    const command = catalog.presentation.slashCommands.find(
      (command) =>
        `slash:${command.source ?? "None"}:${command.name}` ===
        intent.command_id,
    );
    if (!command)
      throw RequestError.invalidParams({
        reason: "Command is no longer available in this session",
      });
    if (["goal", "workflow"].includes(command.name))
      throw RequestError.invalidParams({
        reason: "Command requires an unsupported continuation lifecycle",
      });
    if (
      command.source !== "custom" &&
      !(
        command.source === "builtin" &&
        ["init", "compact"].includes(command.name)
      )
    )
      throw RequestError.invalidParams({
        reason: "Unsupported native command",
      });
    if (command.name === "compact" && command.source === "builtin") {
      if (z.array(wire.json).parse(payload.attachments).length)
        throw RequestError.invalidParams({
          reason: "Compact does not accept attachments",
        });
      return [
        "session/compact",
        {
          sessionId: request.sessionId,
          instructions: intent.arguments,
          inputId: uuid7(),
        },
      ];
    }
    payload.content =
      `/${command.name}` + (intent.arguments ? ` ${intent.arguments}` : "");
    return ["session/send", payload];
  }
  async prompt(request: PromptRequest): Promise<PromptResponse> {
    const session = this.session(request.sessionId);
    if (session.completion)
      throw RequestError.invalidRequest({
        reason: "The session already has an active turn",
      });
    let payload = promptContent(request),
      method = "session/send";
    const intents = request.prompt
      .filter(
        (block) => block._meta && wire.COMMAND_METADATA_KEY in block._meta,
      )
      .map((block) =>
        wire.commandIntent.parse(block._meta?.[wire.COMMAND_METADATA_KEY]),
      );
    if (intents.length > 1)
      throw RequestError.invalidParams({
        reason: "Only one command can run at a time",
      });
    if (intents[0])
      [method, payload] = await this.commandPayload(
        request,
        payload,
        intents[0],
      );
    const pending = new Pending<PromptResponse>();
    session.completion = pending;
    session.textEmitted = false;
    session.productTurnId = undefined;
    session.tools.clear();
    session.toolInputs.clear();
    session.toolUpdates.clear();
    try {
      await this.rpc(method, payload);
      return await pending.promise;
    } finally {
      session.completion = undefined;
    }
  }
  configurationFrame(params: Json): void {
    const envelope = wire.record.parse(params);
    let frame: JsonObject;
    if (envelope.kind === "fragment") {
      const piece = fragment.parse(envelope),
        id = piece.topic.replace(/^conversation\//, "");
      if (!this.forkSnapshots.has(id) && !this.sessions.get(id)?.configuration)
        return;
      let assembly = this.frames.get(piece.topic);
      if (!assembly) {
        assembly = new FrameAssembly(piece);
        this.frames.set(piece.topic, assembly);
      }
      const received = assembly.receive(piece);
      if (!received) return;
      frame = received;
      this.frames.delete(piece.topic);
    } else frame = wire.record.parse(envelope.frame);
    const id = String(frame.topic).replace(/^conversation\//, ""),
      payload = wire.record.parse(frame.payload);
    if (payload.kind !== "snapshot") return;
    const fork = this.forkSnapshots.get(id);
    if (fork && !fork.done) {
      try {
        fork.resolve(wire.forkSnapshot.parse(payload.snapshot));
      } catch {
        fork.reject(new Error("Invalid fork snapshot"));
      }
    }
    const config = this.sessions.get(id)?.configuration;
    if (config && !config.done) {
      try {
        config.resolve(
          wire.executionState.parse(wire.record.parse(payload.snapshot).config),
        );
      } catch {
        config.reject(new Error("Invalid configuration snapshot"));
      }
    }
  }
  async backendMessage(
    method: string,
    params: Json,
    notification: boolean,
  ): Promise<Json | void> {
    if (notification) {
      try {
        if (method === "v4/conversation/frame") this.configurationFrame(params);
        if (method === "session/event") await this.event(params);
      } catch {
        this.disconnected(
          "ZCode emitted an invalid session event or conversation frame",
        );
      }
      return;
    }
    if (method === "session/readReplyLanguage") return { language: null };
    if (method === "session/requestRuntimePreferences")
      return {
        nativeSearchEnhancementsEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
        memoryEnabled: false,
        agentAlwaysBackgroundEnabled: false,
      };
    if (method === "interaction/requestOfficialMcpAuthHeaders")
      return { ok: false, reason: "official_auth_unavailable" };
    if (method === "interaction/requestProviderRuntimeHeaders") {
      const request = wire.authRequest.parse(params),
        session = this.session(request.sessionId);
      if (
        !this.account ||
        request.accountAccess.accountType !== this.account.family ||
        (await realpath(request.workspace.workspacePath)) !== session.cwd
      )
        throw RequestError.invalidRequest({
          reason: "ZCode requested an unconfigured account or workspace",
        });
      try {
        return await this.account.headers(
          request.providerId,
          request.expectedAccountScope,
          request.rejectedProjectTokenFingerprint,
        );
      } catch (error) {
        if (error instanceof z.ZodError)
          throw RequestError.invalidParams({
            reason: "ZCode account returned an invalid credential response",
          });
        throw error;
      }
    }
    if (method === "interaction/requestPermission")
      return this.permission(wire.permissionRequest.parse(params));
    if (method === "interaction/requestUserInput")
      return this.question(wire.userInputRequest.parse(params));
    throw RequestError.methodNotFound(method);
  }
  async update(id: string, update: SessionUpdate): Promise<void> {
    if (!this.client) throw new Error("ACP client is not connected");
    await this.client.notify(
      "session/update",
      wire.record.parse(JSON.parse(JSON.stringify({ sessionId: id, update }))),
    );
  }
  async event(params: Json): Promise<void> {
    const payload = wire.record.parse(params);
    if (
      ![
        "turn.started",
        "model.streaming",
        "tool.updated",
        "turn.completed",
        "turn.failed",
      ].includes(String(payload.type))
    )
      return;
    const event = wire.runEvent.parse(payload),
      session = this.sessions.get(event.sessionId);
    if (
      !session?.completion ||
      session.completion.done ||
      event.seq <= session.lastSequence
    )
      return;
    session.lastSequence = event.seq;
    switch (event.type) {
      case "turn.started":
        session.productTurnId = event.payload.messageId ?? event.turnId;
        await this.runInfo(event, session, "started");
        return;
      case "model.streaming": {
        const p = event.payload;
        if (p.kind === "tool_call" && p.toolCallId) {
          session.toolInputs.set(p.toolCallId, p.input);
          return;
        }
        if (!["text_delta", "reasoning_delta"].includes(p.kind) || !p.delta)
          return;
        session.textEmitted ||= p.kind === "text_delta";
        await this.update(event.sessionId, {
          sessionUpdate:
            p.kind === "reasoning_delta"
              ? "agent_thought_chunk"
              : "agent_message_chunk",
          content: { type: "text", text: p.delta },
          messageId: p.assistantMessageId,
        });
        return;
      }
      case "tool.updated": {
        const key = event.payload.toolCallId;
        if (
          !key ||
          isDeepStrictEqual(session.toolUpdates.get(key), event.payload)
        )
          return;
        session.toolUpdates.set(key, event.payload);
        if (["scheduled", "result", "error"].includes(event.payload.kind))
          session.textEmitted = false;
        await this.tool(event, session);
        return;
      }
      case "turn.failed":
        await this.runInfo(event, session, "failed");
        session.completion.reject(
          RequestError.internalError({
            reason: "ZCode turn failed",
            traceId: event.traceId,
          }),
        );
        return;
      case "turn.completed": {
        const success = ["success", "cancelled"].includes(
            event.payload.resultType,
          ),
          info = await this.runInfo(
            event,
            session,
            success ? "completed" : "failed",
          );
        if (!session.textEmitted && event.payload.response)
          await this.update(event.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: event.payload.response },
          });
        if (!success) {
          session.completion.reject(
            RequestError.internalError({ reason: event.payload.resultType }),
          );
          return;
        }
        const result: PromptResponse = {
          stopReason:
            event.payload.resultType === "cancelled" ? "cancelled" : "end_turn",
        };
        if (info.usage) result.usage = info.usage;
        session.completion.resolve(result);
        return;
      }
    }
  }
  async runInfo(
    event: wire.RunEvent,
    session: Session,
    phase: "started" | "completed" | "failed",
  ): Promise<{ usage?: NonNullable<PromptResponse["usage"]> }> {
    const settings = session.snapshot?.settings;
    const info: JsonObject = { phase };
    if (event.timestamp != null)
      info.timestamp = new Date(event.timestamp).toISOString();
    if (session.productTurnId ?? event.turnId)
      info.turn_id = session.productTurnId ?? event.turnId ?? null;
    if (event.traceId != null) info.trace_id = event.traceId;
    if (settings?.model.current)
      info.model = wire.modelId(settings.model.current);
    if (settings?.thoughtLevel.current != null)
      info.effort = settings.thoughtLevel.current;
    if (settings) info.permission_mode = settings.mode.current;
    let usage: NonNullable<PromptResponse["usage"]> | undefined;
    if (event.type === "turn.completed") {
      info.result_type = event.payload.resultType;
      const u = event.payload.usage;
      if (u) {
        usage = {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          totalTokens: u.totalTokens,
          ...(u.cacheReadTokens == null
            ? {}
            : { cachedReadTokens: u.cacheReadTokens }),
          ...(u.cacheWriteTokens == null
            ? {}
            : { cachedWriteTokens: u.cacheWriteTokens }),
          ...(u.reasoningTokens == null
            ? {}
            : { thoughtTokens: u.reasoningTokens }),
        };
        info.usage = wire.json.parse(usage);
        if (u.modelRequestCount != null) info.requests = u.modelRequestCount;
      }
    }
    await this.update(event.sessionId, {
      sessionUpdate: "session_info_update",
      ...(typeof info.timestamp === "string"
        ? { updatedAt: info.timestamp }
        : {}),
      _meta: { [wire.RUN_METADATA_KEY]: info },
    });
    return { usage };
  }
  async tool(
    event: Extract<wire.RunEvent, { type: "tool.updated" }>,
    session: Session,
  ): Promise<void> {
    const tool = event.payload,
      id = tool.toolCallId;
    if (!id) return;
    let status: ToolCallStatus =
      tool.kind === "result"
        ? "completed"
        : tool.kind === "error"
          ? "failed"
          : "in_progress";
    const result =
      tool.result &&
      typeof tool.result === "object" &&
      !Array.isArray(tool.result)
        ? toolResult.parse(tool.result)
        : null;
    if (result?.success === false) status = "failed";
    const content: ToolCallContent[] = result ? toolContent(result) : [];
    if (tool.result !== null && !content.length)
      content.push({
        type: "content",
        content: { type: "text", text: JSON.stringify(tool.result) },
      });
    for (const tail of [tool.stdoutTail, tool.stderrTail])
      if (tail)
        content.push({
          type: "content",
          content: { type: "text", text: tail },
        });
    if (tool.error)
      content.push({
        type: "content",
        content: { type: "text", text: "ZCode tool failed" },
      });
    const fields = {
      toolCallId: id,
      status,
      rawInput: tool.input ?? session.toolInputs.get(id),
      rawOutput: tool.result,
      content,
    };
    if (!session.tools.has(id)) {
      session.tools.add(id);
      await this.update(event.sessionId, {
        sessionUpdate: "tool_call",
        title: tool.toolName || "ZCode tool",
        ...fields,
      });
    } else
      await this.update(event.sessionId, {
        sessionUpdate: "tool_call_update",
        ...fields,
        content: content.length ? content : undefined,
      });
  }
  async permission(
    request: z.infer<typeof wire.permissionRequest>,
  ): Promise<Json> {
    this.session(request.sessionId);
    if (!this.client) throw new Error("ACP client is not connected");
    const kinds: Record<string, string> = {
      allow_once: "allow_once",
      allow_always: "allow_always",
      deny: "reject_once",
    };
    const response = wire.record.parse(
      await this.client.request("session/request_permission", {
        sessionId: request.sessionId,
        toolCall: {
          toolCallId: request.toolCallId,
          title: request.toolName,
          rawInput: request.input,
          content: [
            {
              type: "content",
              content: { type: "text", text: request.reason },
            },
          ],
        },
        options: request.options
          .filter((option) => kinds[option.kind])
          .map((option) => ({
            optionId: option.optionId,
            name: option.name,
            kind: kinds[option.kind]!,
          })),
      }),
    );
    const outcome = wire.record.parse(response.outcome);
    if (outcome.outcome === "selected") {
      const selected = request.options.find(
        (option) => option.optionId === outcome.optionId,
      );
      if (!selected)
        throw RequestError.invalidParams({
          reason: "Unknown permission option",
        });
      return selected.response;
    }
    return { decision: "deny", reason: "Permission request cancelled" };
  }
  async question(
    request: z.infer<typeof wire.userInputRequest>,
  ): Promise<Json> {
    this.session(request.sessionId);
    if (!this.elicitation || !this.client)
      return {
        action: "cancel",
        reason: "ACP client does not support form elicitation",
      };
    let form = request.schema;
    if (!form || form.toolName === "AskUserQuestion") {
      const properties: JsonObject = {};
      request.questions.forEach((question, index) => {
        const item = {
          type: "string",
          title: question.question,
          enum: question.options.map((option) => option.value),
        };
        properties[`answer_${index}`] = question.multiSelect
          ? { type: "array", title: question.question, items: item }
          : item;
      });
      form = { type: "object", properties, required: Object.keys(properties) };
    }
    const response = await this.client.request("elicitation/create", {
      sessionId: request.sessionId,
      mode: "form",
      message: request.prompt || "ZCode needs your input",
      requestedSchema: form,
    });
    const result = z
      .object({
        action: z.enum(["accept", "decline", "cancel"]),
        content: wire.record.nullish(),
      })
      .parse(response);
    return wire.record.parse(
      JSON.parse(
        JSON.stringify({ action: result.action, content: result.content }),
      ),
    );
  }
  async fork(request: ForkRequest): Promise<{ session_id: string }> {
    if (
      wire.record.parse(await this.rpc("runtime/capabilities", {}))
        .worktreeCwd !== true
    )
      throw new Error(
        "ZCode runtime does not support forks into a destination cwd",
      );
    if (!isAbsolute(request.cwd) || !(await stat(request.cwd)).isDirectory())
      throw new Error(
        "ZCode fork requires an existing absolute destination cwd",
      );
    const { stdout } = await exec("git", [
      "-C",
      request.cwd,
      "rev-parse",
      "HEAD",
    ]);
    const child = request.target_session_id;
    if (request.history && request.history.session_id !== request.session_id)
      throw new Error("Import source does not match the requested session");
    if (this.store.completedFork(request)) {
      if (request.history) this.store.removeStaged(request.session_id, child);
      return { session_id: child };
    }
    if (request.history) this.store.stage(request.history, child);
    const topic = `conversation/${request.session_id}`,
      connectionId = uuid7(),
      pending = new Pending<z.infer<typeof wire.forkSnapshot>>();
    this.forkSnapshots.set(request.session_id, pending);
    let subscription: z.infer<typeof wire.subscription> | undefined;
    try {
      const history = this.store.export(request.session_id),
        workspace = { workspacePath: history.cwd, workspaceKey: history.cwd };
      subscription = wire.subscription.parse(
        await this.rpc("v4/conversation/subscribe", {
          topic,
          connectionId,
          clientMode: "desktop-continuous",
          workspace,
        }),
      );
      const snapshot = await pending.wait(30_000),
        rows = new Map(snapshot.rows.window.map((row) => [row.rowId, row]));
      const params: JsonObject = {
        sessionId: request.session_id,
        workspace,
        limit: 200,
        clientMode: "desktop-continuous",
      };
      while (true) {
        const page = wire.forkPage.parse(
          await this.rpc("v4/conversation/rowsRange", params),
        );
        if (
          page.atLogEpoch !== snapshot.logEpoch ||
          page.atRevision !== snapshot.revision
        )
          throw new Error(
            "ZCode history changed while locating the fork boundary",
          );
        for (const row of page.rows) rows.set(row.rowId, row);
        if (!page.hasMore) break;
        const oldest = Math.min(...page.rows.map((row) => row.rowId));
        if (
          !Number.isFinite(oldest) ||
          oldest < 0 ||
          (typeof params.beforeRowId === "number" &&
            oldest >= params.beforeRowId)
        )
          throw new Error("ZCode fork pagination did not advance");
        params.beforeRowId = oldest;
      }
      const row = [...rows.values()]
        .sort((a, b) => a.rowId - b.rowId)
        .filter(
          (row) =>
            row.kind === "assistantText" &&
            row.entityId &&
            row.actions?.canFork &&
            (request.entity_id == null || row.entityId === request.entity_id),
        )
        .at(-1);
      if (!row)
        throw new Error(
          "ZCode history has no requested stable forkable assistant boundary",
        );
      const result = wire.acceptedFork.parse(
        await this.rpc("v4/command", {
          commandId: child,
          clientId: "zcode-acp",
          sessionId: request.session_id,
          baseRevision: snapshot.revision,
          baseLogEpoch: snapshot.logEpoch,
          type: "forkAssistant",
          issuedAt: Date.now(),
          payload: {
            target: { rowId: row.rowId, entityId: row.entityId! },
            targetCwd: {
              cwd: request.cwd,
              childSessionId: child,
              worktreeCreation: {
                path: request.cwd,
                sha: stdout.trim(),
                ref: null,
                output: "",
              },
            },
          },
        }),
      );
      if (result.result.sessionId !== child)
        throw new Error(
          "ZCode did not return the requested independent session",
        );
      return { session_id: child };
    } finally {
      this.frames.delete(topic);
      this.forkSnapshots.delete(request.session_id);
      try {
        if (subscription)
          await this.rpc("v4/conversation/unsubscribe", {
            topic,
            connectionId,
            subscriptionId: subscription.ack.subscriptionId,
          });
      } catch {
        process.stderr.write("ZCode fork unsubscribe failed\n");
      } finally {
        if (request.history) this.store.removeStaged(request.session_id, child);
      }
    }
  }
  disconnected(reason = "ZCode app-server disconnected during the turn"): void {
    this.frames.clear();
    const error = new Error(reason);
    for (const pending of this.forkSnapshots.values()) pending.reject(error);
    for (const session of this.sessions.values()) {
      session.configuration?.reject(error);
      session.completion?.reject(error);
    }
  }
}
