import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { promptContent, toolContent } from "../src/content.js";
import { fragment, FrameAssembly } from "../src/frames.js";
import { ZcodeAdapter, Session } from "../src/adapter.js";
import { Pending } from "../src/rpc.js";
import { type JsonObject, executionState, forkSnapshot } from "../src/wire.js";
import { z } from "zod";

for (const [mime, kind] of [
  ["image/png", "image"],
  ["application/pdf", "pdf"],
  ["video/mp4", "video"],
  ["text/plain", "file"],
  ["application/json", "file"],
  ["application/xml", "file"],
])
  test(`inline attachment ${mime}`, () => {
    const result = promptContent({
      sessionId: "s",
      prompt: [
        {
          type: "resource",
          resource: {
            uri: "file:///work/report.txt",
            mimeType: mime!,
            blob: Buffer.from("hello").toString("base64"),
          },
        },
      ],
    });
    assert.deepEqual(result.attachments, [
      kind === "file"
        ? { kind, filename: "report.txt", mimeType: mime, textContent: "hello" }
        : {
            kind,
            filename: "report.txt",
            mimeType: mime,
            dataBase64: "aGVsbG8=",
            sizeBytes: 5,
          },
    ]);
  });
for (const block of [
  { type: "audio", data: "eA==", mimeType: "audio/wav" },
  { type: "resource_link", uri: "file:///private", name: "private" },
  { type: "image", data: "!", mimeType: "image/png" },
  {
    type: "resource",
    resource: {
      uri: "file:///binary",
      mimeType: "application/octet-stream",
      blob: "eA==",
    },
  },
  {
    type: "resource",
    resource: { uri: "file:///text", mimeType: "text/plain", blob: "/w==" },
  },
] satisfies ContentBlock[])
  test(`reject unsupported ${JSON.stringify(block)}`, () =>
    assert.throws(() => promptContent({ sessionId: "s", prompt: [block] })));
test("text resources preserve whitespace and never open paths", () => {
  assert.deepEqual(
    promptContent({
      sessionId: "s",
      prompt: [
        { type: "text", text: "a\n" },
        {
          type: "resource",
          resource: { uri: "file:///missing/f.txt", text: "  text\n" },
        },
      ],
    }),
    {
      sessionId: "s",
      content: "a\n",
      attachments: [
        {
          kind: "file",
          filename: "f.txt",
          textContent: "  text\n",
          mimeType: "text/plain",
        },
      ],
    },
  );
  assert.throws(() =>
    promptContent({ sessionId: "s", prompt: [{ type: "text", text: " \n" }] }),
  );
});
test("tool images and inert artifacts remain typed", () => {
  const content = toolContent({
    content: "report",
    display: {
      kind: "node_repl_images",
      images: [{ base64: "eA==", mimeType: "image/png" }],
    },
    artifactPath: "/missing/report.txt",
  });
  assert.deepEqual(
    content.map((item) => item.content.type),
    ["text", "image", "resource_link"],
  );
  assert.throws(
    () => toolContent({ artifactPath: "relative.txt" }),
    /absolute/,
  );
  assert.throws(() =>
    toolContent({
      display: {
        kind: "node_repl_images",
        images: [{ base64: "!", mimeType: "image/png" }],
      },
    }),
  );
});
for (const fault of [null, "checksum", "identity", "duplicate", "limit"])
  test(`fragment assembly ${fault}`, async () => {
    const adapter = new ZcodeAdapter(async () => ({})),
      session = new Session("/workspace");
    session.configuration = new Pending<z.infer<typeof executionState>>();
    adapter.sessions.set("session", session);
    const pending = new Pending<z.infer<typeof forkSnapshot>>();
    adapter.forkSnapshots.set("session", pending);
    const raw = Buffer.from(
      JSON.stringify({
        topic: "conversation/session",
        subscriptionId: "subscription",
        payload: {
          kind: "snapshot",
          snapshot: {
            revision: 7,
            logEpoch: "epoch",
            config: { mode: "build", planEnabled: true },
            rows: { window: [] },
            title: "多字节内容",
          },
        },
      }),
    );
    const split = raw.indexOf(Buffer.from("字")) + 1;
    const parts: JsonObject[] = [
      raw.subarray(0, split),
      raw.subarray(split),
    ].map((data, index) => ({
      wireVersion: 3,
      kind: "fragment",
      deliveryKind: "initial",
      logicalFrameId: "frame",
      logicalFrameOrdinal: 1,
      topic: "conversation/session",
      subscriptionId: "subscription",
      fragmentIndex: index,
      fragmentCount: 2,
      logicalBytes: raw.length,
      checksum: {
        algorithm: "crc32",
        value:
          fault === "checksum"
            ? "00000000"
            : crc32(raw).toString(16).padStart(8, "0"),
      },
      dataBase64: data.toString("base64"),
    }));
    if (fault === "identity") parts[0]!.subscriptionId = "another";
    if (fault === "duplicate") parts[0]!.fragmentIndex = 1;
    if (fault === "limit") parts[0]!.logicalBytes = 16 * 1024 * 1024 + 1;
    await adapter.backendMessage("v4/conversation/frame", parts[1]!, true);
    await adapter.backendMessage("v4/conversation/frame", parts[1]!, true);
    assert.equal(pending.done, false);
    assert.equal(session.configuration.done, false);
    await adapter.backendMessage("v4/conversation/frame", parts[0]!, true);
    if (fault) {
      await assert.rejects(pending.promise, /invalid/);
      await assert.rejects(session.configuration.promise, /invalid/);
    } else {
      assert.equal((await pending.promise).revision, 7);
      assert.equal((await session.configuration.promise).planEnabled, true);
    }
    assert.equal(adapter.frames.size, 0);
  });
for (const changes of [
  { fragmentCount: 1025 },
  { fragmentIndex: 2 },
  { logicalBytes: 1 },
  { dataBase64: "!" },
  { dataBase64: "YWJjZA==" },
])
  test(`fragment bounds ${JSON.stringify(changes)}`, () => {
    assert.throws(() => {
      const piece = fragment.parse({
        wireVersion: 3,
        kind: "fragment",
        deliveryKind: "initial",
        logicalFrameId: "frame",
        logicalFrameOrdinal: 1,
        topic: "conversation/session",
        subscriptionId: "subscription",
        fragmentIndex: 0,
        fragmentCount: 2,
        logicalBytes: 3,
        checksum: { algorithm: "crc32", value: "00000000" },
        dataBase64: "YQ==",
        ...changes,
      });
      new FrameAssembly(piece).receive(piece);
    });
  });
