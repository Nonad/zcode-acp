import { spawn, execFile } from "node:child_process";
import { access, readFile, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, delimiter, resolve } from "node:path";
import { homedir } from "node:os";
import { rootCertificates } from "node:tls";
import { promisify } from "node:util";
import { Readable, Writable } from "node:stream";
import { Agent, EnvHttpProxyAgent } from "undici";
import { ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { ZcodeAdapter } from "./adapter.js";
import { CodingPlan, Credentials, builtinSchema } from "./auth.js";
import { doctor } from "./wire.js";
import { ZcodeConnection } from "./rpc.js";

const exec = promisify(execFile);
export interface RuntimeOptions {
  command?: string;
  args: string[];
  builtinConfig?: string;
  account?: "bigmodel" | "zai";
}
export async function executable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const paths = command.includes("/")
    ? [resolve(command)]
    : (env.PATH ?? "").split(delimiter).map((path) => join(path, command));
  for (const path of paths) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      /* Search the next PATH entry. */
    }
  }
  return undefined;
}
export async function checkRuntime(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  let output: string;
  try {
    output = (
      await exec(command, [...args, "doctor", "--json"], {
        env,
        timeout: 15_000,
        maxBuffer: 20 * 1024 * 1024,
      })
    ).stdout;
  } catch {
    throw new Error(
      "Cannot qualify ZCode; check the runtime command, arguments and dependencies",
    );
  }
  try {
    doctor.parse(JSON.parse(output));
  } catch {
    throw new Error(
      "Unsupported ZCode runtime; this bridge requires Agent CLI 0.18.0 or 0.18.3",
    );
  }
}
export async function serve(options: RuntimeOptions): Promise<void> {
  const env = { ...process.env },
    args = [...options.args],
    desktop = "/Applications/ZCode.app/Contents/Resources";
  let command = options.command ?? (await executable("zcode")),
    builtinConfig = options.builtinConfig;
  if (!command) {
    try {
      await access(join(desktop, "glm/zcode.cjs"));
    } catch {
      throw new Error("Install ZCode or provide --command and --arg");
    }
    command = await executable("node");
    if (!command)
      throw new Error("Install Node.js to run the ZCode desktop bundle");
    args.unshift(join(desktop, "glm/zcode.cjs"));
    builtinConfig ??= join(desktop, "config/provider/zcode-builtin.json");
  }
  const dataRoot = env.ZCODE_DATA_BASE_DIR ?? homedir();
  env.ZCODE_STORAGE_DIR ??= join(dataRoot, ".zcode");
  const proxy =
    env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
  if (proxy) env.ZCODE_HTTP_PROXY ??= proxy;
  env.ZCODE_NO_PROXY ??= env.no_proxy ?? env.NO_PROXY ?? "";
  if (env.SSL_CERT_FILE) env.ZCODE_AGENT_CA_CERT ??= env.SSL_CERT_FILE;
  builtinConfig ??= env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  if (builtinConfig) {
    try {
      builtinSchema.parse(JSON.parse(await readFile(builtinConfig, "utf8")));
    } catch {
      throw new Error(
        "Cannot read a valid ZCode builtin provider configuration",
      );
    }
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinConfig;
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ??= join(
      dataRoot,
      ".zcode/v2/provider_config.json",
    );
  }
  await checkRuntime(command, args, env);
  // Node's bundled roots avoid accessing the macOS Keychain from a confined habitat.
  const ca = env.SSL_CERT_FILE
    ? [await readFile(env.SSL_CERT_FILE, "utf8")]
    : env.SSL_CERT_DIR
      ? [...rootCertificates]
      : undefined;
  if (env.SSL_CERT_DIR && ca) {
    for (const directory of env.SSL_CERT_DIR.split(delimiter)) {
      for (const filename of await readdir(directory)) {
        if (/^[0-9a-f]{8}\.[0-9]+$/i.test(filename)) {
          ca.push(await readFile(join(directory, filename), "utf8"));
        }
      }
    }
  }
  const dispatcher = proxy
    ? new EnvHttpProxyAgent({
        httpProxy: env.http_proxy ?? env.HTTP_PROXY,
        httpsProxy: env.https_proxy ?? env.HTTPS_PROXY,
        noProxy: env.no_proxy ?? env.NO_PROXY,
        requestTls: { ca },
        proxyTls: { ca },
      })
    : new Agent({ connect: { ca } });
  if (options.account && !builtinConfig) {
    await dispatcher.close();
    throw new Error(
      "Coding Plan login requires --builtin-config or ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
    );
  }
  const child = spawn(
    command,
    [...args, "app-server", "--stdio", "--surface", "terminal"],
    { env, stdio: ["pipe", "pipe", "ignore"] },
  );
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const adapter: ZcodeAdapter = new ZcodeAdapter((method, params) =>
    backend.request(method, params),
  );
  const backend: ZcodeConnection = new ZcodeConnection(
    child.stdout,
    child.stdin,
    (method, params, notification) =>
      adapter.backendMessage(method, params, notification),
  );
  if (options.account && builtinConfig)
    adapter.account = new CodingPlan(
      options.account,
      new Credentials(
        env.ZCODE_CREDENTIALS_FILE ??
          join(dataRoot, ".zcode/v2/credentials.json"),
        env,
      ),
      builtinConfig,
      dispatcher,
    );
  const connection = adapter
    .app()
    .connect(
      ndJsonStream(
        Writable.toWeb(process.stdout),
        Readable.toWeb(process.stdin),
        { maxMessageBytes: 20 * 1024 * 1024 },
      ),
    );
  child.once("error", () => {
    backend.stop(new Error("Cannot start ZCode app-server"));
    adapter.disconnected();
    connection.close();
  });
  const monitor = backend
    .run()
    .catch(() => {})
    .finally(() => adapter.disconnected());
  const stop = () => connection.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await connection.closed;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    adapter.disconnected();
    backend.stop(new Error("ACP client disconnected"));
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
    kill.unref();
    await closed;
    clearTimeout(kill);
    await monitor;
    await dispatcher.close();
  }
}
export async function resolvedExecutable(command: string): Promise<string> {
  const path = await executable(command);
  if (!path) throw new Error(`Executable not found: ${command}`);
  return realpath(path);
}
