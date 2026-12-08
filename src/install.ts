import { mkdir, rm, writeFile, symlink, access } from "node:fs/promises";
import { resolve, join, dirname, relative } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { doctor } from "./wire.js";
import { resolvedExecutable } from "./runtime.js";

const exec = promisify(execFile);
export const SOURCE_REVISION = "a4b4445141eb7d3b3e99eada9292775383bfc44e";
export const PNPM_VERSION = "10.33.2";
const quote = (text: string): string => "'" + text.replace(/'/g, "'\\''") + "'";
export async function installRuntime(
  directory: string,
  node = "node",
  pnpm = "pnpm",
): Promise<string> {
  const [nodePath, pnpmPath, git] = await Promise.all([
    resolvedExecutable(node),
    resolvedExecutable(pnpm),
    resolvedExecutable("git"),
  ]);
  const nodeVersion = (await exec(nodePath, ["--version"])).stdout.trim(),
    pnpmVersion = (await exec(pnpmPath, ["--version"])).stdout.trim();
  if (!nodeVersion.startsWith("v24.") || pnpmVersion !== PNPM_VERSION)
    throw new Error("ZCode source builds require Node.js 24 and pnpm 10.33.2");
  directory = resolve(directory.replace(/^~(?=\/)/, homedir()));
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory);
  try {
    const source = join(directory, "source"),
      buildTools = join(directory, "build-tools");
    await mkdir(source);
    await mkdir(buildTools);
    for (const [name, path] of [
      ["node", nodePath],
      ["pnpm", pnpmPath],
    ])
      await writeFile(
        join(buildTools, name!),
        `#!/bin/sh\nexec ${quote(path!)} "$@"\n`,
        { mode: 0o755 },
      );
    const env = {
      ...process.env,
      ZCODE_ENV: "production",
      PATH: buildTools + ":" + (process.env.PATH ?? ""),
    };
    for (const [command, ...args] of [
      [git, "init", "--quiet"],
      [
        git,
        "fetch",
        "--depth=1",
        "https://github.com/zai-org/ZCode.git",
        SOURCE_REVISION,
      ],
      [git, "checkout", "--detach", "FETCH_HEAD"],
      [pnpmPath, "--filter", "@zcode/cli...", "install", "--frozen-lockfile"],
      [pnpmPath, "--filter", "@zcode/cli...", "build"],
    ]) {
      // Keep build logs off ACP stdout; this subcommand does not start an ACP connection.
      const result = await exec(command!, args, {
        cwd: source,
        env,
        maxBuffer: 64 * 1024 * 1024,
      });
      process.stderr.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    const dist = join(source, "apps/zcode-cli/packages/cli/dist");
    doctor.parse(
      JSON.parse(
        (
          await exec(nodePath, [join(dist, "zcode.cjs"), "doctor", "--json"], {
            env,
          })
        ).stdout,
      ),
    );
    const builtin = join(dist, "provider/zcode-builtin.json");
    await access(builtin);
    await symlink(
      relative(directory, builtin),
      join(directory, "builtin.json"),
    );
    const launcher = join(directory, "zcode");
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(nodePath)} ${quote(join(dist, "zcode.cjs"))} "$@"\n`,
      { mode: 0o755 },
    );
    await writeFile(
      join(directory, "installation.json"),
      JSON.stringify(
        {
          source_revision: SOURCE_REVISION,
          node: nodeVersion,
          pnpm: pnpmVersion,
          builtin_config: join(directory, "builtin.json"),
        },
        null,
        2,
      ) + "\n",
    );
    return launcher;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
