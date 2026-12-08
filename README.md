# ZCode ACP

A standalone TypeScript bridge from ACP v1 to the ZCode app-server. Use the ZCode agent from Octomate or another ACP client without installing Octomate inside the bridge.

This is an independent integration, not an official Z.ai SDK. It was extracted from [Octomate](https://github.com/kalynnka/octomate) and retains its AGPL-3.0-only license.

## Install

Requires Node.js 24, Git and pnpm 11.25.0 to build this repository. The runtime package requires Node.js 24 but does not require Python. This repository is private: authenticate with an account granted access before cloning. No public npm release is currently available.

```sh
gh repo clone Nonad/zcode-acp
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

For Octomate's ZCode tentacle after the extraction:

```yaml
tentacles:
  zcode:
    type: zcode
    adapter_command: /path/to/zcode-acp
    command: /opt/zcode/zcode
```

Octomate retains ownership of habitats, users and persistence. `catalog_runtime` can independently set `adapter_command`, `command`, `args` and `builtin_config` for host model discovery; sbx execution requires an explicit host catalog runtime. Install the bridge in both the host and guest where needed. Runtime and storage paths are resolved where the bridge executes.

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

Standard ACP clients can use the normal session methods. These existing optional extensions are retained for Octomate compatibility; they are not standard ACP methods:

- `_zcode/commands`: `{cwd, sessionId?}` returns native slash-command and skill catalogs.
- `_zcode/compactions`: `{session_id}` returns completed boundary records.
- `_zcode/fork`: `{session_id, cwd, target_session_id, history?, entity_id?}` returns `{session_id}`. The target must be a UUIDv7; reuse it for the same operation.
- Prompt content `_meta["octomate.dev/command"]`: `{command_id, arguments?}` dispatches a validated native command identity.
- Session-info `_meta["octomate.dev/run"]`: upstream turn identity, trace, timestamp, model, permission mode and reported usage. These existing keys remain unchanged so deployed clients retain history and accounting.

The exact boundary schemas are in `src/wire.ts` and `src/history.ts`.

## Development and validation

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm pack --out zcode-acp.tgz
```

Tests cover a real bridge subprocess speaking ACP to a scripted ZCode peer, attachments, streaming, approvals, cancellation, configuration, commands, encrypted credentials, account isolation, fragmented snapshots, SQLite history, artifact containment, fork retry recovery and installation rollback. They use temporary fixtures, not real account credentials or model calls. Octomate additionally keeps Python-client contract and habitat tests in its own repository.

A passing scripted test does not establish live model behavior. This extraction has not requalified authenticated model calls, SRT confinement, sbx VM restart, a fresh full ZCode source build, or Windows deployment.

### Octomate CI and sandbox images

Octomate CI needs a `ZCODE_ACP_TOKEN` Actions secret with read access to this private repository. The normal Octomate repository token does not automatically grant cross-repository access. No secret is included in this project.

The updated Octomate sandbox Dockerfile accepts this checkout as a named BuildKit context:

```sh
docker buildx build \
  --build-context zcode_acp=/absolute/path/to/zcode-acp \
  -f images/sandbox/Dockerfile .
```

The independent checkout is built and copied into the image; no GitHub credentials are embedded in image layers. Keep the source checkout fixed to a reviewed revision for reproducible builds.
