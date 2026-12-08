import { createInterface } from "node:readline";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  snapshot,
  record,
  type JsonObject,
  type Json,
} from "../../src/wire.js";
import { v7 as uuid7 } from "uuid";

const root = process.env.ZCODE_TEST_ROOT!;
mkdirSync(root, { recursive: true });
const send = (message: JsonObject) =>
  process.stdout.write(JSON.stringify(message) + "\n");
let sid = "",
  seq = 0;
function event(type: string, payload: JsonObject) {
  send({
    method: "session/event",
    params: {
      sessionId: sid,
      seq: ++seq,
      type,
      payload,
      turnId: "runtime-turn",
      traceId: "trace",
      timestamp: 1796169600000 + seq,
    },
  });
}
function finish(resultType = "success") {
  event("model.streaming", { kind: "reasoning_delta", delta: "thinking" });
  event("tool.updated", {
    kind: "scheduled",
    toolCallId: "tool",
    toolName: "Read",
    input: { path: "note" },
  });
  const result = {
    success: true,
    content: "report",
    display: {
      kind: "node_repl_images",
      images: [{ base64: "eA==", mimeType: "image/png" }],
    },
    artifactPath: "/missing/report.txt",
  };
  event("tool.updated", { kind: "result", toolCallId: "tool", result });
  event("tool.updated", { kind: "result", toolCallId: "tool", result });
  event("model.streaming", {
    kind: "text_delta",
    delta: "answer",
    assistantMessageId: "answer",
  });
  seq--;
  event("model.streaming", {
    kind: "text_delta",
    delta: "answer",
    assistantMessageId: "answer",
  });
  event("turn.completed", {
    response: "answer",
    resultType,
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      modelRequestCount: 2,
    },
  });
}
if (process.argv.includes("doctor")) {
  send({
    cli: { name: "zcode", version: process.env.ZCODE_TEST_VERSION ?? "0.18.0" },
  });
} else
  for await (const line of createInterface({ input: process.stdin })) {
    const message = record.parse(JSON.parse(line));
    if ("jsonrpc" in message) throw new Error("ZCode rejects jsonrpc");
    appendFileSync(
      join(root, "requests.jsonl"),
      JSON.stringify(message) + "\n",
    );
    const method = message.method,
      id = message.id ?? null,
      params = record.parse(message.params ?? {});
    let result: Json = {};
    if (!method) {
      if (id === "permission")
        send({
          id: "question",
          method: "interaction/requestUserInput",
          params: {
            sessionId: sid,
            schema: { toolName: "AskUserQuestion" },
            questions: [
              {
                question: "Choose",
                header: "Choice",
                options: [{ value: "one", label: "One" }],
              },
            ],
          },
        });
      if (id === "question") finish();
      continue;
    }
    if (method === "runtime/capabilities")
      result = {
        sessionLifecycleWorkspace: process.env.ZCODE_TEST_INCOMPATIBLE !== "1",
      };
    if (method === "workspace/readPresentation")
      result = {
        slashCommands: [
          { name: "hello", description: "Greet", source: "custom" },
          ...["init", "compact", "goal", "workflow"].map((name) => ({
            name,
            description: name,
            source: "builtin",
          })),
        ],
      };
    if (method === "skills/referenceCatalog")
      result = {
        authority: params.sessionId ? "session" : "workspace",
        skills: [
          {
            id: "plugin-skill",
            name: "review",
            description: "Review",
            path: "/config/plugins/review/SKILL.md",
            scope: "plugin",
            enabled: true,
          },
        ],
      };
    if (method === "session/create") {
      sid = String(params.sessionId);
      seq = 0;
      result = {
        session: { sessionId: sid, workspace: params.workspace! },
        settings: {
          mode: { current: "build" },
          planEnabled: false,
          model: {
            current: { providerId: "personal", modelId: "model" },
            available: [
              {
                ref: { providerId: "personal", modelId: "model" },
                label: "Model",
              },
              {
                ref: { providerId: "personal", modelId: "other" },
                label: "Other",
                reasoning: {
                  levels: [{ value: "high", label: "High" }],
                  defaultLevel: "high",
                },
              },
            ],
          },
          thoughtLevel: {
            enabled: true,
            current: "high",
            available: [{ value: "high", label: "High" }],
          },
        },
      };
      writeFileSync(join(root, sid), JSON.stringify(result));
    }
    if (method === "session/resume") {
      sid = String(params.sessionId);
      seq = 0;
      result = record.parse(JSON.parse(readFileSync(join(root, sid), "utf8")));
    }
    if (method === "session/read") {
      const value = snapshot.parse(
        JSON.parse(readFileSync(join(root, sid), "utf8")),
      );
      value.settings.model.available = value.settings.model.available.filter(
        (m) => m.ref.modelId === value.settings.model.current?.modelId,
      );
      result = record.parse(value);
    }
    if (method === "session/setMode" || method === "session/setModel") {
      const value = record.parse(
          JSON.parse(readFileSync(join(root, sid), "utf8")),
        ),
        settings = record.parse(value.settings);
      if (method === "session/setModel") {
        const model = record.parse(settings.model);
        model.current = params.model!;
        settings.model = model;
      } else {
        settings.planEnabled = params.mode === "plan";
        if (params.mode !== "plan") settings.mode = { current: params.mode! };
      }
      value.settings = settings;
      writeFileSync(join(root, sid), JSON.stringify(value));
    }
    if (method === "v4/conversation/subscribe") {
      const value = snapshot.parse(
          JSON.parse(readFileSync(join(root, sid), "utf8")),
        ),
        subscriptionId = uuid7();
      send({ id, result: { ack: { subscriptionId } } });
      send({
        method: "v4/conversation/frame",
        params: {
          frame: {
            topic: params.topic!,
            subscriptionId,
            payload: {
              kind: "snapshot",
              snapshot: {
                config: {
                  mode: value.settings.mode.current,
                  planEnabled: value.settings.planEnabled!,
                },
              },
            },
          },
        },
      });
      continue;
    }
    if (method === "session/send" || method === "session/compact") {
      if (params.content === "disconnect") process.exit(0);
      send({ id, result: {} });
      event("turn.started", { messageId: "persistent-trigger" });
      if (params.content === "wait") {
        event("model.streaming", { kind: "reasoning_delta", delta: "waiting" });
        continue;
      }
      if (params.content === "failed") {
        event("turn.failed", {
          error: { message: "Authorization: private-fixture-secret" },
        });
        continue;
      }
      if (params.content === "malformed") {
        event("model.streaming", { delta: 123 });
        continue;
      }
      if (method === "session/compact") {
        finish();
        continue;
      }
      send({
        id: "permission",
        method: "interaction/requestPermission",
        params: {
          sessionId: sid,
          toolCallId: "tool",
          toolName: "Read",
          reason: "Read note",
          input: {},
          options: [
            {
              optionId: "once",
              name: "Allow once",
              kind: "allow_once",
              response: { decision: "allow" },
            },
            {
              optionId: "deny",
              name: "Deny",
              kind: "deny",
              response: { decision: "deny" },
            },
          ],
        },
      });
      continue;
    }
    if (method === "session/stop") finish("cancelled");
    send({ id, result });
  }
