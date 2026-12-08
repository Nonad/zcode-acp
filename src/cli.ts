#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serve } from "./runtime.js";
import { installRuntime } from "./install.js";

try {
  const { values, positionals } = parseArgs({
    options: {
      command: { type: "string" },
      arg: { type: "string", multiple: true },
      "builtin-config": { type: "string" },
      account: { type: "string" },
      node: { type: "string" },
      pnpm: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    process.stdout.write(
      "zcode-acp [--command zcode] [--arg ARG] [--builtin-config PATH] [--account bigmodel|zai]\nzcode-acp install DIRECTORY [--node node] [--pnpm pnpm]\n",
    );
  } else if (values.version) {
    process.stdout.write("0.1.0\n");
  } else if (positionals[0] === "install" && positionals.length === 2) {
    process.stdout.write(
      `ZCode runtime: ${await installRuntime(positionals[1]!, values.node, values.pnpm)}\n`,
    );
  } else {
    if (
      positionals.length &&
      !(positionals.length === 1 && positionals[0] === "acp")
    )
      throw new Error("Unknown command; use --help");
    if (
      values.account !== undefined &&
      values.account !== "bigmodel" &&
      values.account !== "zai"
    )
      throw new Error("Account must be bigmodel or zai");
    await serve({
      command: values.command,
      args: values.arg ?? [],
      builtinConfig: values["builtin-config"],
      account: values.account,
    });
  }
} catch (error) {
  // No exception objects or payloads: validation errors may contain credentials.
  const message =
    error instanceof Error && error.name === "Error"
      ? error.message
      : "Invalid configuration or runtime response";
  process.stderr.write(`ZCode startup failed: ${message}\n`);
  process.exitCode = 1;
}
