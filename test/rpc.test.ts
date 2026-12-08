import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { ZcodeConnection } from "../src/rpc.js";

test(
  "backend EOF does not wait for an unanswered client permission request",
  { timeout: 1000 },
  async () => {
    const input = new PassThrough(),
      output = new PassThrough();
    let called = false;
    const peer = new ZcodeConnection(input, output, async () => {
      called = true;
      return new Promise(() => {});
    });
    const run = peer.run();
    input.end(
      JSON.stringify({
        id: "permission",
        method: "interaction/requestPermission",
        params: {},
      }) + "\n",
    );
    await run;
    assert.equal(called, true);
    assert.equal(peer.stopped, true);
  },
);
test("backend framing accepts split UTF-8 and drains notifications before EOF", async () => {
  const input = new PassThrough(),
    output = new PassThrough(),
    messages: unknown[] = [];
  const peer = new ZcodeConnection(input, output, async (_method, params) => {
    await new Promise((resolve) => setImmediate(resolve));
    messages.push(params);
  });
  const run = peer.run(),
    raw = Buffer.from(
      JSON.stringify({ method: "event", params: { text: "多字节" } }) + "\n",
    ),
    split = raw.indexOf(Buffer.from("字")) + 1;
  input.write(raw.subarray(0, split));
  input.end(raw.subarray(split));
  await run;
  assert.deepEqual(messages, [{ text: "多字节" }]);
});
