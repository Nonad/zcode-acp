import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
  RequestError,
  type ContentBlock,
  type PromptRequest,
  type ToolCallContent,
} from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";
import { record, type JsonObject } from "./wire.js";

export function decodeBase64(data: string): Buffer {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      data,
    )
  )
    throw new Error("Invalid attachment base64");
  return Buffer.from(data, "base64");
}
export const toolResult = z.object({
  success: z.boolean().nullish(),
  content: z.string().nullish(),
  display: record.nullish(),
  artifactPath: z.string().nullish(),
});
export function promptAttachment(block: ContentBlock): JsonObject {
  let data: string, mime: string, name: string;
  if (block.type === "resource") {
    const resource = block.resource;
    name = posix.basename(new URL(resource.uri).pathname) || "attachment";
    if ("text" in resource)
      return {
        kind: "file",
        filename: name,
        textContent: resource.text,
        mimeType: resource.mimeType || "text/plain",
      };
    data = resource.blob;
    mime = resource.mimeType || "application/octet-stream";
  } else if (block.type === "image") {
    data = block.data;
    mime = block.mimeType;
    name = "image";
  } else
    throw RequestError.invalidParams({
      reason: `Unsupported ZCode prompt content: ${block.type}`,
    });
  let decoded: Buffer;
  try {
    decoded = decodeBase64(data);
  } catch {
    throw RequestError.invalidParams({ reason: "Invalid attachment base64" });
  }
  const kind = mime.startsWith("image/")
    ? "image"
    : mime === "application/pdf"
      ? "pdf"
      : mime.startsWith("video/")
        ? "video"
        : "file";
  if (kind !== "file")
    return {
      kind,
      filename: name,
      mimeType: mime,
      dataBase64: data,
      sizeBytes: decoded.length,
    };
  if (
    !mime.startsWith("text/") &&
    !["application/json", "application/xml"].includes(mime)
  )
    throw RequestError.invalidParams({
      reason: `Unsupported ZCode attachment MIME type: ${mime}`,
    });
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    throw RequestError.invalidParams({
      reason: "Text attachments must be UTF-8",
    });
  }
  return { kind: "file", filename: name, mimeType: mime, textContent: content };
}
export function promptContent(request: PromptRequest): JsonObject {
  const text: string[] = [],
    attachments: JsonObject[] = [];
  for (const block of request.prompt) {
    if (block.type === "text") text.push(block.text);
    else attachments.push(promptAttachment(block));
  }
  if (!text.some((item) => item.trim()) && !attachments.length)
    throw RequestError.invalidParams({ reason: "Prompt carried no content" });
  return {
    sessionId: request.sessionId,
    content: text.join("\n"),
    attachments,
  };
}
const imageDisplay = z.object({
  images: z
    .array(
      z.object({
        base64: z
          .string()
          .min(1)
          .max(200 * 1024),
        mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
      }),
    )
    .min(1)
    .max(2),
});
export function toolContent(
  result: z.infer<typeof toolResult>,
): Extract<ToolCallContent, { type: "content" }>[] {
  const blocks: ContentBlock[] = [];
  if (result.content) blocks.push({ type: "text", text: result.content });
  if (result.display?.kind === "node_repl_images")
    for (const image of imageDisplay.parse(result.display).images) {
      decodeBase64(image.base64);
      blocks.push({
        type: "image",
        data: image.base64,
        mimeType: image.mimeType,
      });
    }
  if (result.artifactPath) {
    if (!posix.isAbsolute(result.artifactPath))
      throw new Error(
        "ZCode artifact references must be absolute workspace paths",
      );
    blocks.push({
      type: "resource_link",
      uri: pathToFileURL(result.artifactPath).href,
      name: posix.basename(result.artifactPath),
    });
  }
  return blocks.map((content) => ({ type: "content", content }));
}
