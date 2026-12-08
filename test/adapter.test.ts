import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  client,
  ndJsonStream,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { Session, ZcodeAdapter } from "../src/adapter.js";
import { Pending } from "../src/rpc.js";
import { COMMAND_METADATA_KEY, RUN_METADATA_KEY, record } from "../src/wire.js";

async function connection(
  t: TestContext,
  root?: string,
  env: NodeJS.ProcessEnv = {},
) {
  const cwd = root ?? mkdtempSync(join(tmpdir(), "zcode-acp-"));
  if (!root) t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--command",
      process.execPath,
      "--arg=--import",
      "--arg=tsx",
      "--arg=" + resolve("test/fixtures/server.ts"),
    ],
    {
      env: { ...process.env, ZCODE_TEST_ROOT: cwd, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data.toString()));
  const updates: SessionNotification[] = [],
    permissions: unknown[] = [],
    questions: unknown[] = [];
  const app = client()
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    })
    .onRequest("session/request_permission", ({ params }) => {
      permissions.push(params);
      return { outcome: { outcome: "selected", optionId: "once" } };
    })
    .onRequest("elicitation/create", ({ params }) => {
      questions.push(params);
      return { action: "accept", content: { answer_0: "one" } };
    });
  const connected = app.connect(
    ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
  );
  t.after(async () => {
    connected.close();
    child.stdin.end();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      timer.unref();
    });
    assert.equal(stderr.includes("private-fixture-secret"), false);
  });
  await connected.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: {} } },
  });
  return {
    cwd,
    connected,
    agent: connected.agent,
    updates,
    permissions,
    questions,
  };
}
test(
  "stdio streaming, callbacks, configuration and cold resume",
  { timeout: 15000 },
  async (t) => {
    const first = await connection(t),
      session = await first.agent.request("session/new", {
        cwd: first.cwd,
        mcpServers: [],
      });
    assert.equal(
      session.configOptions?.find((o) => o.id === "model")?.currentValue,
      "personal/model",
    );
    for (const [configId, value] of [
      ["mode", "yolo"],
      ["plan", "on"],
      ["model", "personal/other"],
    ])
      await first.agent.request("session/set_config_option", {
        sessionId: session.sessionId,
        configId: configId!,
        value: value!,
      });
    const result = await first.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "hello" }],
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.usage?.cachedReadTokens, 40);
    assert.equal(first.permissions.length, 1);
    assert.equal(first.questions.length, 1);
    assert.equal(
      first.updates.filter(
        (n) => n.update.sessionUpdate === "agent_message_chunk",
      ).length,
      1,
    );
    assert.equal(
      first.updates.filter((n) => n.update.sessionUpdate === "tool_call_update")
        .length,
      1,
    );
    const infos = first.updates
      .filter((n) => n.update.sessionUpdate === "session_info_update")
      .map((n) => record.parse(n.update._meta?.[RUN_METADATA_KEY]));
    assert.ok(infos.every((info) => info.turn_id === "persistent-trigger"));
    assert.equal(infos.at(-1)?.requests, 2);
    await first.agent.request("session/close", {
      sessionId: session.sessionId,
    });
    first.connected.close();
    const next = await connection(t, first.cwd);
    const resumed = await next.agent.request("session/resume", {
      sessionId: session.sessionId,
      cwd: next.cwd,
      mcpServers: [],
    });
    assert.equal(
      resumed.configOptions?.find((o) => o.id === "mode")?.currentValue,
      "yolo",
    );
    assert.equal(
      resumed.configOptions?.find((o) => o.id === "plan")?.currentValue,
      "on",
    );
  },
);
for (const text of ["failed", "malformed", "disconnect"])
  test(`prompt finishes on ${text}`, { timeout: 10000 }, async (t) => {
    const c = await connection(t),
      session = await c.agent.request("session/new", {
        cwd: c.cwd,
        mcpServers: [],
      });
    await assert.rejects(
      c.agent.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text }],
      }),
      (error) =>
        error instanceof Error &&
        !error.message.includes("private-fixture-secret"),
    );
  });
test("cancel completes the active turn", { timeout: 10000 }, async (t) => {
  const c = await connection(t),
    session = await c.agent.request("session/new", {
      cwd: c.cwd,
      mcpServers: [],
    });
  const result = c.agent.request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "wait" }],
  });
  while (!c.updates.length)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await c.agent.notify("session/cancel", { sessionId: session.sessionId });
  assert.equal((await result).stopReason, "cancelled");
});
for (const [id, expected] of [
  ["slash:custom:hello", '/hello   raw "args"\n next  '],
  [
    "skill:plugin-skill",
    '[$review](</config/plugins/review/SKILL.md>)   raw "args"\n next  ',
  ],
  ["slash:builtin:compact", "compact"],
])
  test(`command identity ${id}`, { timeout: 10000 }, async (t) => {
    const c = await connection(t);
    await c.agent.request("_zcode/commands", { cwd: c.cwd });
    const before = readFileSync(join(c.cwd, "requests.jsonl"), "utf8");
    assert.equal(before.includes("session/create"), false);
    const session = await c.agent.request("session/new", {
      cwd: c.cwd,
      mcpServers: [],
    });
    await c.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [
        {
          type: "text",
          text: "display only",
          _meta: {
            [COMMAND_METADATA_KEY]: {
              command_id: id,
              arguments: '  raw "args"\n next  ',
            },
          },
        },
      ],
    });
    const rows = readFileSync(join(c.cwd, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => record.parse(JSON.parse(line)));
    const row = rows.find(
      (row) =>
        row.method ===
        (expected === "compact" ? "session/compact" : "session/send"),
    );
    assert.ok(row);
    assert.equal(
      record.parse(row.params)[
        expected === "compact" ? "instructions" : "content"
      ],
      expected === "compact" ? '  raw "args"\n next  ' : expected,
    );
  });
for (const id of [
  "slash:custom:deleted",
  "slash:builtin:goal",
  "slash:builtin:workflow",
  "slash:builtin:unknown",
  "skill:unknown",
])
  test(`reject command ${id}`, { timeout: 10000 }, async (t) => {
    const c = await connection(t),
      session = await c.agent.request("session/new", {
        cwd: c.cwd,
        mcpServers: [],
      });
    await assert.rejects(
      c.agent.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          {
            type: "text",
            text: "do not send",
            _meta: { [COMMAND_METADATA_KEY]: { command_id: id } },
          },
        ],
      }),
    );
    assert.equal(
      readFileSync(join(c.cwd, "requests.jsonl"), "utf8").includes(
        "session/send",
      ),
      false,
    );
  });
test("resume rejects another workspace before retaining the session", async () => {
  const adapter = new ZcodeAdapter(async () => ({
    session: {
      sessionId: "s",
      workspace: { workspacePath: "/other", workspaceKey: "/other" },
    },
    settings: {
      mode: { current: "build" },
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
    },
  }));
  await assert.rejects(
    adapter.openSession({ sessionId: "s", cwd: process.cwd(), mcpServers: [] }),
  );
  assert.equal(adapter.sessions.size, 0);
});
test("product turn identity is retained for subsequent metadata", async () => {
  const adapter = new ZcodeAdapter(async () => ({})),
    session = new Session("/client"),
    notifications: unknown[] = [];
  session.completion = new Pending();
  adapter.sessions.set("s", session);
  adapter.client = {
    request: async () => ({}),
    notify: async (_method, params) => {
      notifications.push(params);
    },
  };
  await adapter.event({
    type: "turn.started",
    sessionId: "s",
    seq: 1,
    turnId: "runtime-turn",
    payload: { messageId: "persistent-trigger" },
  });
  assert.equal(session.productTurnId, "persistent-trigger");
  await adapter.runInfo(
    {
      type: "turn.started",
      sessionId: "s",
      seq: 2,
      turnId: "runtime-turn",
      payload: {},
    },
    session,
    "completed",
  );
  assert.ok(JSON.stringify(notifications).includes("persistent-trigger"));
  assert.equal(JSON.stringify(notifications).includes("runtime-turn"), false);
});
