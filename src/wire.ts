import { z } from "zod";

export const json = z.json();
export type Json = z.infer<typeof json>;
export const record = z.record(z.string(), json);
export type JsonObject = z.infer<typeof record>;
const nullableString = z.string().nullish();
export const mode = z.enum(["build", "edit", "yolo", "guarded", "auto"]);
export const doctor = z.object({
  cli: z.object({
    name: z.literal("zcode"),
    version: z.enum(["0.18.0", "0.18.3"]),
  }),
});
export const workspace = z.object({
  workspacePath: z.string(),
  workspaceKey: z.string(),
});
const level = z.object({ value: z.string(), label: z.string() });
const selection = z.object({
  providerId: z.string(),
  modelId: z.string(),
  options: z.object({ reasoningLevel: nullableString }).nullish(),
});
export type ModelSelection = z.infer<typeof selection>;
export function modelId(model: ModelSelection): string {
  return `${model.providerId}/${model.modelId}`;
}
export const executionState = z.object({ mode, planEnabled: z.boolean() });
export const snapshot = z.object({
  session: z.object({ sessionId: z.string(), workspace }),
  settings: z.object({
    model: z.object({
      current: selection.nullish(),
      available: z.array(
        z.object({
          ref: selection,
          label: z.string(),
          description: nullableString,
          disabledReason: nullableString,
          reasoning: z
            .object({ levels: z.array(level), defaultLevel: nullableString })
            .nullish(),
        }),
      ),
    }),
    mode: z.object({ current: mode }),
    planEnabled: z.boolean().nullish(),
    thoughtLevel: z.object({
      enabled: z.boolean(),
      current: nullableString,
      defaultLevel: nullableString,
      available: z.array(level),
    }),
  }),
});
export type Snapshot = z.infer<typeof snapshot>;
export const subscription = z.object({
  ack: z.object({ subscriptionId: z.string() }),
});
export const permissionRequest = z.object({
  sessionId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  reason: z.string(),
  input: json,
  options: z.array(
    z.object({
      optionId: z.string(),
      kind: z.string(),
      name: z.string(),
      response: record,
    }),
  ),
});
export const userInputRequest = z.object({
  sessionId: z.string(),
  prompt: nullableString,
  schema: record.nullish(),
  questions: z
    .array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(z.object({ value: z.string(), label: z.string() })),
        multiSelect: z.boolean().default(false),
      }),
    )
    .default([]),
});
export const authRequest = z.object({
  sessionId: z.string(),
  workspace,
  providerId: z.string(),
  accountAccess: z.object({
    type: z.literal("zhipu-account"),
    accountType: z.enum(["bigmodel", "zai"]),
    mode: z.literal("individual-coding-plan"),
    entitled: z.literal(true),
  }),
  expectedAccountScope: nullableString,
  rejectedProjectTokenFingerprint: nullableString,
});
const errorDetail = z.object({ message: z.string() });
export const tool = z
  .object({
    kind: z.enum([
      "scheduled",
      "started",
      "progress",
      "result",
      "error",
      "batch",
      "raw",
    ]),
    toolCallId: nullableString,
    toolName: nullableString,
    input: json.default(null),
    result: json.default(null),
    error: errorDetail.nullish(),
    stdoutTail: nullableString,
    stderrTail: nullableString,
  })
  .superRefine((value, ctx) => {
    if (value.kind !== "batch" && !value.toolCallId)
      ctx.addIssue({
        code: "custom",
        message: "Tool events require a tool call ID",
      });
    if (value.kind === "result" && value.result === null)
      ctx.addIssue({
        code: "custom",
        message: "Tool results require a result payload",
      });
    if (value.kind === "error" && !value.error)
      ctx.addIssue({
        code: "custom",
        message: "Tool errors require an error payload",
      });
  });
const eventBase = {
  sessionId: z.string(),
  seq: z.int().nonnegative(),
  timestamp: z.int().min(0).max(253402300799999).nullish(),
  turnId: nullableString,
  traceId: nullableString,
};
const count = z.int().nonnegative();
export const runEvent = z.discriminatedUnion("type", [
  z.object({
    ...eventBase,
    type: z.literal("turn.started"),
    payload: z.object({ messageId: nullableString }).default({}),
  }),
  z.object({
    ...eventBase,
    type: z.literal("model.streaming"),
    payload: z.object({
      kind: z.enum([
        "start",
        "finish",
        "error",
        "text_start",
        "text_delta",
        "text_end",
        "reasoning_start",
        "reasoning_delta",
        "reasoning_end",
        "tool_input_start",
        "tool_input_delta",
        "tool_input_end",
        "tool_call",
      ]),
      delta: nullableString,
      assistantMessageId: nullableString,
      partId: nullableString,
      toolCallId: nullableString,
      toolName: nullableString,
      input: json.default(null),
    }),
  }),
  z.object({ ...eventBase, type: z.literal("tool.updated"), payload: tool }),
  z.object({
    ...eventBase,
    type: z.literal("turn.failed"),
    payload: z.object({ error: errorDetail }),
  }),
  z.object({
    ...eventBase,
    type: z.literal("turn.completed"),
    payload: z.object({
      response: z.string(),
      resultType: z.enum([
        "success",
        "cancelled",
        "error_max_turns",
        "error_max_budget",
        "error_during_execution",
        "error_max_tool_calls",
      ]),
      usage: z
        .object({
          inputTokens: count,
          outputTokens: count,
          totalTokens: count,
          cacheReadTokens: count.nullish(),
          cacheWriteTokens: count.nullish(),
          reasoningTokens: count.nullish(),
          modelRequestCount: count.nullish(),
        })
        .nullish(),
    }),
  }),
]);
export type RunEvent = z.infer<typeof runEvent>;
const forkRow = z.object({
  rowId: z.int(),
  entityId: nullableString,
  kind: z.string(),
  actions: z.object({ canFork: z.boolean().default(false) }).nullish(),
});
export const forkSnapshot = z.object({
  revision: z.int(),
  logEpoch: z.string(),
  rows: z.object({ window: z.array(forkRow) }),
});
export const forkPage = z.object({
  rows: z.array(forkRow),
  atLogEpoch: z.string(),
  atRevision: z.int(),
  hasMore: z.boolean(),
});
export const acceptedFork = z.object({
  status: z.literal("accepted"),
  result: z.object({ type: z.literal("forkAssistant"), sessionId: z.string() }),
});
export const commands = z.object({
  presentation: z.object({
    slashCommands: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        source: z.enum(["builtin", "custom"]).nullish(),
        inputHint: nullableString,
      }),
    ),
  }),
  skills: z.object({
    authority: z.enum(["session", "workspace"]),
    skills: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        path: z.string(),
        scope: z.enum(["workspace", "user", "plugin"]),
        enabled: z.literal(true),
        pluginName: nullableString,
      }),
    ),
  }),
});
export const commandProbe = z.object({
  cwd: z.string(),
  sessionId: nullableString,
});
export const commandIntent = z.object({
  command_id: z.string(),
  arguments: z.string().default(""),
});
// Retain existing wire keys so deployed ACP clients keep their provenance and command behavior.
export const RUN_METADATA_KEY = "octomate.dev/run";
export const COMMAND_METADATA_KEY = "octomate.dev/command";
