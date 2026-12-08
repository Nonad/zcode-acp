import { createHash, createDecipheriv } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fetch, type Dispatcher } from "undici";
import { json, type Json, type JsonObject } from "./wire.js";

const exec = promisify(execFile);
export const hash = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");
const accountSchema = z.object({
  userId: z.string(),
  customerId: z.string().nullish(),
  accessToken: z.string(),
});
const locationSchema = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  apiKeyId: z.string(),
});
const envelopeSchema = z.object({
  code: z.union([z.int(), z.string()]).nullish(),
  success: z.boolean().nullish(),
  data: json.default(null),
});
const subscriptionsSchema = z.array(
  z.object({
    productId: z.string().default(""),
    productName: z.string().default(""),
    status: z.string().default(""),
    inCurrentPeriod: z.boolean().default(false),
  }),
);
const tokenSchema = z.object({
  accessToken: z.string(),
  tokenType: z.literal("Bearer"),
  expiresAt: z.number(),
  enable: z.boolean().default(true),
});
export const builtinSchema = z.object({ revision: z.int() });
const credentialsSchema = z.record(z.string(), z.string());
const profileSchema = z.object({ user_id: z.string() });

export class Credentials {
  key?: Buffer;
  constructor(
    readonly path: string,
    readonly env: NodeJS.ProcessEnv = process.env,
  ) {}
  async read(): Promise<Record<string, string>> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch {
      throw new Error(
        "Cannot read ZCode credentials; sign in and check the configured credential file",
      );
    }
    let saved: Record<string, string>;
    try {
      saved = credentialsSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("Unsupported ZCode credentials format");
    }
    if (!Object.keys(saved).length)
      throw new Error(
        "ZCode has no saved login; sign in before starting the adapter",
      );
    this.key ??= await this.loadKey();
    try {
      return Object.fromEntries(
        Object.entries(saved).map(([name, value]) => [
          name,
          this.decrypt(value),
        ]),
      );
    } catch {
      throw new Error(
        "Cannot decrypt ZCode credentials with the configured key",
      );
    }
  }
  async loadKey(): Promise<Buffer> {
    let secret = this.env.ZCODE_CREDENTIAL_SECRET;
    const file = this.env.ZCODE_CREDENTIAL_SECRET_FILE;
    if (secret && file)
      throw new Error("Configure only one ZCode credential secret source");
    if (file) {
      try {
        secret = await readFile(file, "utf8");
      } catch {
        throw new Error(
          "Cannot read ZCode credential secret; provision the user's config volume",
        );
      }
    }
    if (secret !== undefined) {
      if (Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 4096)
        throw new Error("ZCode credential secret must contain 32-4096 bytes");
      return createHash("sha256").update(secret).digest();
    }
    if (process.platform !== "darwin")
      throw new Error("This environment requires ZCODE_CREDENTIAL_SECRET_FILE");
    try {
      const result = await exec(
        "/usr/bin/security",
        [
          "find-generic-password",
          "-s",
          "ZCode Credential Encryption",
          "-a",
          hash(resolve(this.path)),
          "-w",
        ],
        { timeout: 120_000 },
      );
      return Buffer.from(result.stdout.trim(), "base64url");
    } catch {
      throw new Error(
        "The macOS Keychain could not provide the ZCode credential key; allow access and retry",
      );
    }
  }
  decrypt(value: string): string {
    if (!this.key) throw new Error("Load the ZCode credential key first");
    const [prefix, version, source, fingerprint, payload, ...extra] =
      value.split(":");
    if (
      prefix !== "enc" ||
      version !== "v2" ||
      !source ||
      !["os", "env"].includes(source) ||
      !payload ||
      extra.length
    )
      throw new Error("Unsupported ZCode credential format");
    if (hash(this.key).slice(0, 24) !== fingerprint)
      throw new Error("ZCode credential key does not match");
    const parts = payload.split(".");
    if (parts.length !== 3)
      throw new Error("Unsupported ZCode credential format");
    const [iv, tag, data] = parts.map((part) => Buffer.from(part, "base64url"));
    if (!iv || !tag || !data)
      throw new Error("Unsupported ZCode credential format");
    const cipher = createDecipheriv("aes-256-gcm", this.key, iv);
    cipher.setAuthTag(tag);
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat([cipher.update(data), cipher.final()]),
    );
  }
}
export class CodingPlan {
  account?: z.infer<typeof accountSchema>;
  login?: string;
  location?: z.infer<typeof locationSchema>;
  loginState: Record<string, string> = {};
  scope = "";
  constructor(
    readonly family: "bigmodel" | "zai",
    readonly credentials: Credentials,
    readonly builtinConfig: string,
    readonly dispatcher?: Dispatcher,
  ) {}
  get providerId(): string {
    return `account:${this.family}-individual-coding-plan`;
  }
  get origin(): string {
    return this.family === "bigmodel"
      ? "https://bigmodel.cn"
      : "https://api.z.ai";
  }
  async request(
    method: string,
    path: string,
    authorization: string,
    body?: JsonObject,
  ): Promise<Json> {
    let envelope: z.infer<typeof envelopeSchema>;
    try {
      const response = await fetch(this.origin + path, {
        method,
        headers: {
          Authorization: authorization,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
        dispatcher: this.dispatcher,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      envelope = envelopeSchema.parse(await response.json());
    } catch {
      throw new Error(
        "ZCode account request failed; check the login and network",
      );
    }
    if (
      envelope.success === false ||
      ![undefined, null, 0, 200, "0", "200"].includes(envelope.code)
    )
      throw new Error("ZCode account service rejected the request");
    return envelope.data;
  }
  async initialize(): Promise<JsonObject> {
    const saved = await this.credentials.read(),
      active = saved["oauth:active_provider"];
    if (!active || !["zai", "zai_cn"].includes(active))
      throw new Error("Sign in with a ZCode account before using Coding Plan");
    const profile = profileSchema.parse(
      JSON.parse(saved[`oauth:${active}:user_info`] ?? "{}"),
    );
    if (this.family === "bigmodel") {
      if (!saved["oauth:linked_bigmodel"])
        throw new Error("ZCode has no linked BigModel account");
      this.account = accountSchema.parse(
        JSON.parse(saved["oauth:linked_bigmodel"]),
      );
      if (this.account.userId !== profile.user_id)
        throw new Error(
          "The linked BigModel account belongs to another ZCode login",
        );
    } else {
      const token = saved["oauth:zai:access_token"];
      if (active !== "zai" || !token)
        throw new Error("ZCode has no Z.AI login");
      this.account = { userId: profile.user_id, accessToken: token };
    }
    this.login = this.account.accessToken;
    this.loginState = Object.fromEntries(
      Object.entries(saved)
        .filter(([key]) => key.startsWith("oauth:") || key === "zcodejwttoken")
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    // Python's existing scope uses sorted keys and ASCII escapes. Preserve it across the migration.
    this.scope = hash(
      JSON.stringify([this.providerId, this.loginState]).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      ),
    );
    const subscriptions = subscriptionsSchema.parse(
      await this.request("GET", "/api/biz/subscription/list", this.login),
    );
    if (
      !subscriptions.some(
        (s) =>
          s.status === "VALID" &&
          s.inCurrentPeriod &&
          (s.productId + s.productName).toLowerCase().includes("coding"),
      )
    )
      throw new Error(
        "The selected ZCode account has no active individual Coding Plan",
      );
    const locationKey = encodeURIComponent(
      JSON.stringify([
        this.origin,
        this.family,
        this.account.customerId || this.account.userId,
        null,
        1,
        "non-team",
      ]),
    ).replace(
      /[!'()*]/g,
      (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
    );
    const location = saved["project-key-location:v1:" + locationKey];
    if (!location)
      throw new Error(
        "Run one ZCode desktop Coding Plan task to provision its project token location",
      );
    this.location = locationSchema.parse(JSON.parse(location));
    const builtin = builtinSchema.parse(
      JSON.parse(await readFile(this.builtinConfig, "utf8")),
    );
    return {
      revision: "octomate-individual-plan",
      basedOnZCodeBuiltinRevision: `zcode-builtin:${builtin.revision}:${hash(resolve(this.builtinConfig))}`,
      providers: {
        [this.providerId]: {
          access: { type: "zhipu-account", entitled: true },
        },
      },
      states: {
        [this.providerId]: {
          availability: "available",
          entitled: true,
          current: true,
        },
      },
    };
  }
  async headers(
    providerId: string,
    expectedScope?: string | null,
    rejectedToken?: string | null,
  ): Promise<JsonObject> {
    if (providerId !== this.providerId || !this.login || !this.location)
      throw new Error(
        "ZCode requested credentials for an unconfigured account",
      );
    if (
      (expectedScope != null && expectedScope !== this.scope) ||
      (rejectedToken && expectedScope == null)
    )
      throw new Error("ZCode request belongs to another login");
    await this.checkLogin();
    const location = this.location;
    const path = `/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`;
    const token = tokenSchema.parse(
      await this.request("POST", path, `Bearer ${this.login}`, {
        clientType: "zcode",
        clientVersion: "4.0.0",
      }),
    );
    await this.checkLogin();
    if (!token.enable)
      throw new Error("ZCode project tokens are disabled for this account");
    return {
      headersApplied: true,
      requestAuth: {
        apiKey: token.accessToken,
        apiKeyId: location.apiKeyId,
        accountScope: this.scope,
      },
    };
  }
  async checkLogin(): Promise<void> {
    const current = Object.fromEntries(
      Object.entries(await this.credentials.read()).filter(
        ([key]) => key.startsWith("oauth:") || key === "zcodejwttoken",
      ),
    );
    if (!isDeepStrictEqual(current, this.loginState))
      throw new Error("ZCode login changed; restart the adapter");
  }
}
