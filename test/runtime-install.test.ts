import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { checkRuntime, serve } from "../src/runtime.js";
import { installRuntime, SOURCE_REVISION } from "../src/install.js";

for (const version of ["0.17.0", "0.19.0", "secret-value"])
  test(`unqualified runtime ${version}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "zcode-runtime-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    await assert.rejects(
      checkRuntime(
        process.execPath,
        ["--import", "tsx", resolve("test/fixtures/server.ts")],
        { ...process.env, ZCODE_TEST_ROOT: root, ZCODE_TEST_VERSION: version },
      ),
      (error) =>
        error instanceof Error &&
        error.message.includes("requires Agent CLI 0.18.0") &&
        !error.message.includes(version),
    );
  });
test("missing runtime and startup errors do not expose environment", async () => {
  await assert.rejects(checkRuntime("/no/zcode", [], {}), /runtime command/);
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--command", "/no/zcode"],
    {
      env: {
        ...process.env,
        ZCODE_CREDENTIAL_SECRET: "private-runtime-secret",
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ZCode startup failed/);
  assert.equal(result.stderr.includes("private-runtime-secret"), false);
});
for (const content of [null, "secret-value", "{}"])
  test(`invalid builtin configuration ${content}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "zcode-runtime-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "builtin.json");
    if (content !== null) writeFileSync(path, content);
    await assert.rejects(
      serve({
        command: process.execPath,
        args: [],
        builtinConfig: path,
        account: "bigmodel",
      }),
      (error) =>
        error instanceof Error &&
        error.message.includes("builtin provider configuration") &&
        !error.message.includes("secret-value"),
    );
  });
for (const command of ["observe", "app-server", "extension", "mcp"])
  test(`native connector ${command} not exposed`, () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", command],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown command/);
  });
for (const linked of [false, true])
  for (const failure of ["none", "build", "version", "resources"])
    test(`pinned installer ${failure}, symlink=${linked}`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "zcode-install-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const tools = join(root, "tools"),
        directory = join(root, "runtime with spaces");
      mkdirSync(tools);
      const node = join(tools, "actual-node"),
        pnpm = join(tools, "pnpm"),
        git = join(tools, "git");
      writeFileSync(
        node,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo v24.22.3; else echo '{"cli":{"name":"zcode","version":"${failure === "version" ? "0.19.0" : "0.18.0"}"}}'; fi\n`,
        { mode: 0o755 },
      );
      writeFileSync(git, '#!/bin/sh\nprintf "%s\\n" "$@" >> git-log\n', {
        mode: 0o755,
      });
      writeFileSync(
        pnpm,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo 10.33.2; exit 0; fi\nprintf "%s\\n" "$@" >> pnpm-log\nif [ "$3" = build ]; then\n${failure === "build" ? "exit 1" : "mkdir -p apps/zcode-cli/packages/cli/dist/provider"}\n${failure === "resources" ? "true" : "echo '{}' > apps/zcode-cli/packages/cli/dist/provider/zcode-builtin.json"}\nfi\n`,
        { mode: 0o755 },
      );
      let selected = node;
      if (linked) {
        selected = join(tools, "linked-node");
        symlinkSync(node, selected);
      }
      const old = process.env.PATH;
      process.env.PATH = tools + ":" + old;
      t.after(() => {
        process.env.PATH = old;
      });
      if (failure !== "none") {
        await assert.rejects(installRuntime(directory, selected, pnpm));
        assert.equal(existsSync(directory), false);
        return;
      }
      const launcher = await installRuntime(directory, selected, pnpm);
      assert.match(readFileSync(launcher, "utf8"), /"\$@"/);
      assert.ok(readFileSync(launcher, "utf8").includes(node));
      const manifest = JSON.parse(
        readFileSync(join(directory, "installation.json"), "utf8"),
      );
      assert.equal(manifest.source_revision, SOURCE_REVISION);
      assert.equal(existsSync(manifest.builtin_config), true);
      assert.ok(
        readFileSync(join(directory, "source/git-log"), "utf8").includes(
          SOURCE_REVISION,
        ),
      );
      assert.ok(
        readFileSync(join(directory, "source/pnpm-log"), "utf8").includes(
          "--frozen-lockfile",
        ),
      );
      await assert.rejects(installRuntime(directory, selected, pnpm));
      assert.ok(existsSync(launcher));
    });
