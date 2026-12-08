import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MockAgent } from "undici";
import { Credentials, CodingPlan, hash } from "../src/auth.js";

const SECRET = "test-credential-secret-with-32-bytes";
const KEY = createHash("sha256").update(SECRET).digest();
function save(path: string, entries: Record<string, string>): void {
  writeFileSync(
    path,
    JSON.stringify(
      Object.fromEntries(
        Object.entries(entries).map(([name, value]) => {
          const iv = randomBytes(12),
            cipher = createCipheriv("aes-256-gcm", KEY, iv),
            data = Buffer.concat([cipher.update(value), cipher.final()]);
          return [
            name,
            `enc:v2:env:${hash(KEY).slice(0, 24)}:${[iv, cipher.getAuthTag(), data].map((part) => part.toString("base64url")).join(".")}`,
          ];
        }),
      ),
    ),
  );
}
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "zcode-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "credentials.json"),
    builtin = join(root, "builtin.json");
  writeFileSync(builtin, '{"revision":44}');
  const key =
    "project-key-location:v1:" +
    encodeURIComponent(
      JSON.stringify([
        "https://bigmodel.cn",
        "bigmodel",
        "customer",
        null,
        1,
        "non-team",
      ]),
    );
  save(path, {
    "oauth:active_provider": "zai_cn",
    "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user" }),
    "oauth:linked_bigmodel": JSON.stringify({
      userId: "user",
      customerId: "customer",
      accessToken: "login-secret",
    }),
    [key]: JSON.stringify({
      organizationId: "org",
      projectId: "project",
      apiKeyId: "key",
    }),
  });
  return {
    path,
    builtin,
    credentials: new Credentials(path, { ZCODE_CREDENTIAL_SECRET: SECRET }),
  };
}
test("encrypted credentials are read-only and reject another key", async (t) => {
  const { path, credentials } = fixture(t),
    before = readFileSync(path);
  assert.equal((await credentials.read())["oauth:active_provider"], "zai_cn");
  assert.deepEqual(readFileSync(path), before);
  await assert.rejects(
    new Credentials(path, {
      ZCODE_CREDENTIAL_SECRET: "another-secret-with-at-least-32-bytes",
    }).read(),
    /Cannot decrypt/,
  );
});
for (const logout of [false, true])
  test(`scoped token exchange, logout during issuance=${logout}`, async (t) => {
    const { path, builtin, credentials } = fixture(t),
      http = new MockAgent();
    http.disableNetConnect();
    t.after(() => http.close());
    const pool = http.get("https://bigmodel.cn");
    pool
      .intercept({
        method: "GET",
        path: "/api/biz/subscription/list",
        headers: { authorization: "login-secret" },
      })
      .reply(200, {
        code: 200,
        data: [
          { productId: "coding-plan", status: "VALID", inCurrentPeriod: true },
        ],
      });
    pool
      .intercept({
        method: "POST",
        path: "/api/biz/v1/organization/org/projects/project/api_keys/key/access_tokens",
        headers: { authorization: "Bearer login-secret" },
        body: JSON.stringify({ clientType: "zcode", clientVersion: "4.0.0" }),
      })
      .reply(200, () => {
        if (logout) save(path, { "oauth:active_provider": "zai" });
        return {
          data: {
            accessToken: "short-lived-token",
            tokenType: "Bearer",
            expiresAt: 9999999999,
          },
        };
      });
    const account = new CodingPlan("bigmodel", credentials, builtin, http),
      overlay = await account.initialize();
    assert.equal(
      overlay.basedOnZCodeBuiltinRevision,
      `zcode-builtin:44:${hash(builtin)}`,
    );
    await assert.rejects(
      account.headers("account:zai-individual-coding-plan"),
      /unconfigured/,
    );
    await assert.rejects(
      account.headers(account.providerId, "wrong-scope"),
      /another login/,
    );
    await assert.rejects(
      account.headers(account.providerId, undefined, "rejected"),
      /another login/,
    );
    if (logout)
      await assert.rejects(
        account.headers(account.providerId),
        /login changed/,
      );
    else {
      assert.deepEqual(await account.headers(account.providerId), {
        headersApplied: true,
        requestAuth: {
          apiKey: "short-lived-token",
          apiKeyId: "key",
          accountScope: account.scope,
        },
      });
      save(path, {
        ...(await credentials.read()),
        "oauth:session_revision": "another-login",
      });
      await assert.rejects(
        account.headers(account.providerId),
        /login changed/,
      );
    }
    http.assertNoPendingInterceptors();
  });
test("secret file failure never falls back to keychain or creates credentials", async (t) => {
  const { path } = fixture(t);
  await assert.rejects(
    new Credentials(path, {
      ZCODE_CREDENTIAL_SECRET: "",
      ZCODE_CREDENTIAL_SECRET_FILE: path + ".missing",
    }).read(),
    /config volume/,
  );
  await assert.rejects(new Credentials(path + ".missing").read(), /sign in/);
  await assert.rejects(
    new Credentials(path, { ZCODE_CREDENTIAL_SECRET: "short" }).read(),
    /32-4096/,
  );
  await assert.rejects(
    new Credentials(path, {
      ZCODE_CREDENTIAL_SECRET: SECRET,
      ZCODE_CREDENTIAL_SECRET_FILE: path,
    }).read(),
    /only one/,
  );
});
