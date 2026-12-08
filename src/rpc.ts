import type { Readable, Writable } from "node:stream";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";
import { json, record, type Json, type JsonObject } from "./wire.js";

export class Pending<T> {
  readonly promise: Promise<T>;
  done = false;
  private resolvePromise!: (value: T) => void;
  private rejectPromise!: (error: Error) => void;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = reject;
    });
    // Events can fail the pending operation before its caller has finished sending.
    void this.promise.catch(() => {});
  }
  resolve(value: T): void {
    if (!this.done) {
      this.done = true;
      this.resolvePromise(value);
    }
  }
  reject(error: Error): void {
    if (!this.done) {
      this.done = true;
      this.rejectPromise(error);
    }
  }
  async wait(milliseconds: number): Promise<T> {
    const timer = setTimeout(
      () => this.reject(new Error("ZCode request timed out")),
      milliseconds,
    );
    try {
      return await this.promise;
    } finally {
      clearTimeout(timer);
    }
  }
}
const responseError = z.object({ code: z.int(), message: z.string() });
export class ZcodeConnection {
  readonly pending = new Map<number, Pending<Json>>();
  readonly handlers = new Set<Promise<void>>();
  nextId = 0;
  stopped = false;
  constructor(
    readonly input: Readable,
    readonly output: Writable,
    readonly handle: (
      method: string,
      params: Json,
      notification: boolean,
    ) => Promise<Json | void>,
  ) {}
  async send(message: JsonObject): Promise<void> {
    if (this.stopped) throw new Error("ZCode app-server disconnected");
    await new Promise<void>((resolve, reject) =>
      this.output.write(JSON.stringify(message) + "\n", (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  async request(method: string, params: JsonObject): Promise<Json> {
    const id = ++this.nextId,
      pending = new Pending<Json>();
    this.pending.set(id, pending);
    try {
      await this.send({ id, method, params });
      return await pending.wait(60_000);
    } finally {
      this.pending.delete(id);
    }
  }
  async dispatch(message: JsonObject): Promise<void> {
    if (typeof message.method !== "string") {
      const pending =
        typeof message.id === "number"
          ? this.pending.get(message.id)
          : undefined;
      if (!pending) return;
      if (message.error) {
        const error = responseError.parse(message.error);
        pending.reject(new RequestError(error.code, "ZCode request failed"));
      } else pending.resolve(message.result ?? null);
      return;
    }
    const id = message.id,
      notification = id === undefined;
    try {
      const result = await this.handle(
        message.method,
        message.params ?? null,
        notification,
      );
      if (!notification) await this.send({ id, result: result ?? null });
    } catch (error) {
      if (notification) throw error;
      const safe =
        error instanceof RequestError
          ? error
          : RequestError.internalError({ reason: "ZCode callback failed" });
      await this.send({
        id: id ?? null,
        error: {
          code: safe.code,
          message: safe.message,
          ...(safe.data === undefined ? {} : { data: json.parse(safe.data) }),
        },
      });
    }
  }
  async run(): Promise<void> {
    let buffer = Buffer.alloc(0);
    try {
      for await (const chunk of this.input) {
        const bytes = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(z.string().parse(chunk));
        buffer = Buffer.concat([buffer, bytes]);
        let boundary: number;
        while ((boundary = buffer.indexOf(10)) !== -1) {
          if (boundary > 20 * 1024 * 1024)
            throw new Error("ZCode frame exceeds transport limit");
          const line = buffer.subarray(0, boundary);
          buffer = buffer.subarray(boundary + 1);
          const message = record.parse(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)),
          );
          const job = this.dispatch(message);
          if (typeof message.method === "string" && message.id === undefined)
            this.handlers.add(job);
          void job
            .catch(() => this.stop(new Error("Invalid ZCode callback")))
            .finally(() => this.handlers.delete(job));
        }
        if (buffer.length > 20 * 1024 * 1024)
          throw new Error("ZCode frame exceeds transport limit");
      }
      if (buffer.length) throw new Error("Truncated ZCode frame");
    } finally {
      this.stop(new Error("ZCode app-server disconnected"));
      await Promise.allSettled([...this.handlers]);
    }
  }
  stop(error: Error): void {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.reject(error);
  }
}
