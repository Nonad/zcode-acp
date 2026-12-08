import { crc32 } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { decodeBase64 } from "./content.js";
import { record, type JsonObject } from "./wire.js";

export const fragment = z.object({
  wireVersion: z.literal(3),
  kind: z.literal("fragment"),
  deliveryKind: z.enum(["initial", "online", "recovery"]),
  logicalFrameId: z.string(),
  logicalFrameOrdinal: z.int().positive(),
  topic: z.string(),
  subscriptionId: z.string(),
  fragmentIndex: z.int().nonnegative(),
  fragmentCount: z.int().min(1).max(1024),
  logicalBytes: z
    .int()
    .min(1)
    .max(16 * 1024 * 1024),
  checksum: z.object({
    algorithm: z.literal("crc32"),
    value: z.string().regex(/^[0-9a-f]{8}$/),
  }),
  dataBase64: z.string(),
});
export class FrameAssembly {
  readonly parts = new Map<number, Buffer>();
  receivedBytes = 0;
  constructor(readonly first: z.infer<typeof fragment>) {}
  receive(input: z.infer<typeof fragment>): JsonObject | null {
    const { fragmentIndex, dataBase64, ...metadata } = input;
    const { fragmentIndex: _index, dataBase64: _data, ...first } = this.first;
    if (
      !isDeepStrictEqual(metadata, first) ||
      fragmentIndex >= input.fragmentCount ||
      input.fragmentCount > input.logicalBytes
    )
      throw new Error("ZCode frame fragment metadata does not match");
    const data = decodeBase64(dataBase64),
      previous = this.parts.get(fragmentIndex);
    if (previous) {
      if (!previous.equals(data))
        throw new Error("ZCode frame repeated a fragment with different bytes");
      return null;
    }
    if (!data.length || this.receivedBytes + data.length > input.logicalBytes)
      throw new Error("ZCode frame exceeds its declared length");
    this.parts.set(fragmentIndex, data);
    this.receivedBytes += data.length;
    if (this.parts.size !== input.fragmentCount) return null;
    const raw = Buffer.concat(
      Array.from({ length: input.fragmentCount }, (_, index) =>
        this.parts.get(index)!,
      ),
    );
    if (
      raw.length !== input.logicalBytes ||
      crc32(raw).toString(16).padStart(8, "0") !== input.checksum.value
    )
      throw new Error("ZCode frame length or checksum does not match");
    const frame = record.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    if (
      frame.topic !== input.topic ||
      frame.subscriptionId !== input.subscriptionId
    )
      throw new Error("ZCode frame belongs to a different subscription");
    return frame;
  }
}
