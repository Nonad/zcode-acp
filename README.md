# ZCode ACP

A standalone TypeScript bridge from ACP v1 to the ZCode app-server. Use the ZCode agent from any compatible ACP client.

This is an independent integration, not an official Z.ai SDK. Licensed under AGPL-3.0-only.

## Install

Requires Node.js 24, Git and pnpm 11.25.0 to build this repository. The runtime package requires Node.js 24 but does not require Python. No public npm release is currently available.

```sh
git clone https://github.com/Nonad/zcode-acp.git
cd zcode-acp
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm pack --out zcode-acp.tgz
npm install --global ./zcode-acp.tgz
zcode-acp --help
```

The archive contains compiled JavaScript and declarations. Install the archive in each environment that runs the bridge; it does not need the source checkout or TypeScript compiler at runtime. Dependencies must be available from the npm registry during installation.

## ZCode runtime

The bridge currently qualifies Agent CLI **0.18.0 and 0.18.3**. These are CLI versions, not desktop product versions. It checks `doctor --json` before starting and requires `sessionLifecycleWorkspace` support during initialization. An unsupported runtime is rejected explicitly.

Use an existing compatible ZCode installation, or build the pinned upstream revision with the included installer. Building ZCode requires Node.js **24** and pnpm **10.33.2**, which is separate from this repository's pnpm version:

```sh
zcode-acp install /opt/zcode --node /path/to/node --pnpm /path/to/pnpm-10.33.2
```

The installer retains adjacent native dependencies and runtime resources. It refuses to overwrite an existing directory and removes only its new installation directory if the build fails. The source revision is pinned in `src/install.ts`.

## ACP configuration

Configure an ACP client's executable and arguments:

```json
{
  "command": "zcode-acp",
  "args": ["--command", "/opt/zcode/zcode"]
}
```

For a JavaScript ZCode bundle:

```json
{
  "command": "zcode-acp",
  "args": [
    "--command", "/path/to/node",
    "--arg=/path/to/zcode.cjs",
    "--builtin-config", "/path/to/zcode-builtin.json"
  ]
}
```

`--arg` can be repeated. Input and output are ACP NDJSON over stdio; diagnostics go to stderr. Without `--command`, the bridge searches PATH for `zcode`, then the macOS desktop bundle. Nothing is installed automatically.

## Accounts and storage

Personal model providers work without `--account`. For an existing individual Coding Plan login, pass `--account bigmodel` or `--account zai` and `--builtin-config`. Sign in with ZCode first; the bridge does not perform interactive login or modify the saved login. The selected account must have a current Coding Plan and a project token location already provisioned by a ZCode desktop task.

The bridge reads encrypted credentials, verifies account identity, checks entitlement and requests short-lived project tokens. A login change during token issuance invalidates the result. It does not accept a credential request for a different account or workspace.

Relevant environment variables:

| Variable | Purpose |
| --- | --- |
| `ZCODE_DATA_BASE_DIR` | Base directory, defaulting to the user's home |
| `ZCODE_STORAGE_DIR` | Native storage root, defaulting to `<base>/.zcode` |
| `ZCODE_CREDENTIALS_FILE` | Credential file, defaulting to `<base>/.zcode/v2/credentials.json` |
| `ZCODE_CREDENTIAL_SECRET` / `ZCODE_CREDENTIAL_SECRET_FILE` | Exactly one explicit decryption secret source, 32–4096 bytes |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | Builtin provider configuration if the CLI option is omitted |
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | Personal provider configuration |
| `ZCODE_SESSION_DB_PATH` / `ZCODE_SESSION_DB` | Native database override for history operations |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | Account HTTP proxy configuration; lowercase variants are also recognized |
| `SSL_CERT_FILE` | CA file for account requests and the child runtime |
| `SSL_CERT_DIR` | Additional OpenSSL-style hashed CA directories for account requests |

Without an explicit credential secret, macOS can read ZCode's existing Keychain key. Other platforms require an explicit secret. The bridge itself is not a filesystem sandbox; the launching host must provide confinement and per-user storage.

## Supported behavior

- ACP v1 initialization, new/resumed sessions, close, prompt and cancellation.
- Streaming text and reasoning, tool calls/results, display images and artifact references.
- Permission callbacks and form elicitation when the client advertises it.
- Model and thinking options, permission modes and an independent Plan toggle.
- HTTP MCP server forwarding; additional workspace directories and other MCP transports are explicitly rejected.
- Inline images, PDFs, video and UTF-8 text resources. Resource links are not opened as local files.
- Native command and skill discovery, custom slash commands, `/init` and `/compact`.
- Completed compaction boundaries, native history transfer and independent forks at stable assistant boundaries.
- Fragmented V4 snapshots with checksum, length, identity and duplicate validation.

Goal/workflow continuations, independent import of subagent sessions, local-reference attachment transfer and full effective compaction membership are not supported. Forks require a readable Git destination, matching native database migrations and upstream `worktreeCwd` support. Imported rows and artifact bytes are validated; uploaded SQL is never executed. Fork retries reuse the supplied UUIDv7 destination identity, recover an already committed child and only remove staging owned by that operation.

### Compatibility extensions

Standard ACP clients can use the normal session methods. The following optional extensions are not standard ACP methods:

- `_zcode/commands`: `{cwd, sessionId?}` returns native slash-command and skill catalogs.
- `_zcode/compactions`: `{session_id}` returns completed boundary records.
- `_zcode/fork`: `{session_id, cwd, target_session_id, history?, entity_id?}` returns `{session_id}`. The target must be a UUIDv7; reuse it for the same operation.
- Prompt metadata can carry `{command_id, arguments?}` to dispatch a validated native command identity.
- Session-info metadata reports upstream turn identity, trace, timestamp, model, permission mode and reported usage. See the metadata key constants in `src/wire.ts` for the exact wire format.

The exact boundary schemas are in `src/wire.ts` and `src/history.ts`.

## Development and validation

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm pack --out zcode-acp.tgz
```

Tests cover a real bridge subprocess speaking ACP to a scripted ZCode peer, attachments, streaming, approvals, cancellation, configuration, commands, encrypted credentials, account isolation, fragmented snapshots, SQLite history, artifact containment, fork retry recovery and installation rollback. They use temporary fixtures, not real account credentials or model calls.

Before the TypeScript migration, the original adapter passed live model checks for tools, approvals, cancellation, session recovery and independent forks, including native, SRT and sbx execution. These results remain a historical baseline; they do not establish that every migrated path has been requalified.

On 2026-12-08, the packaged TypeScript bridge passed a live smoke test on macOS with ZCode CLI 0.18.3 and a SiliconFlow personal API provider using DeepSeek-V4.1-Flash. The test verified ACP initialization, session creation, model selection, disabling thinking, streamed text, normal turn completion, usage reporting and session closure. It made one reported model request and did not invoke tools.

Post-migration live checks have not requalified Coding Plan authentication, tool approvals, cancellation, session recovery, forks, SRT confinement, sbx VM restart, a fresh full ZCode source build or Windows deployment. Scripted tests and the smoke test above should be read within those limits.
