import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  lstatSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import {
  resolve,
  join,
  dirname,
  relative,
  isAbsolute,
  basename,
  sep,
} from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { decodeBase64 } from "./content.js";
import { hash } from "./auth.js";
import { record, type JsonObject } from "./wire.js";

export const TABLES = [
  "session",
  "message",
  "part",
  "session_entry",
  "todo",
  "session_target",
] as const;
const artifactReference = /zcode-artifact:\/\/[^"\\\s]+/g;
const storageRow = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);
export const historyArtifact = z
  .strictObject({
    uri: z.string(),
    filename: z.string(),
    data: z.string(),
    sha256: z.string(),
  })
  .superRefine((item, ctx) => {
    if (!/^zcode-artifact:\/\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(item.uri)) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid ZCode artifact identity",
      });
      return;
    }
    const id = new URL(item.uri).pathname.slice(1);
    if (
      basename(item.filename) !== item.filename ||
      item.filename.includes("\\") ||
      !item.filename.includes(id)
    )
      ctx.addIssue({
        code: "custom",
        message: "Invalid ZCode artifact filename",
      });
    try {
      if (hash(decodeBase64(item.data)) !== item.sha256) throw new Error();
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "ZCode artifact content digest does not match",
      });
    }
  });
export const nativeHistory = z
  .strictObject({
    version: z.literal(1).default(1),
    session_id: z.string(),
    cwd: z.string(),
    artifacts: z.array(historyArtifact).default([]),
    migrations: z.record(z.string(), z.string()),
    tables: z.record(z.enum(TABLES), z.array(storageRow)),
  })
  .superRefine((history, ctx) => {
    const sessions = history.tables.session;
    const error = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (sessions.length !== 1 || sessions[0]?.id !== history.session_id)
      error("History must contain exactly its source session");
    if (sessions[0]?.directory !== history.cwd)
      error("History workspace does not match its session");
    if (
      !["interactive", "fork", "subagent_child"].includes(
        String(sessions[0]?.task_type),
      )
    )
      error("Unsupported ZCode session kind");
    for (const table of TABLES)
      if (
        table !== "session" &&
        history.tables[table].some(
          (row) => row.session_id !== history.session_id,
        )
      )
        error("History contains records from another session");
    const messages = new Set(history.tables.message.map((row) => row.id));
    if (history.tables.part.some((row) => !messages.has(row.message_id)))
      error("History contains orphan message parts");
  });
export type NativeHistory = z.infer<typeof nativeHistory>;
export const forkRequest = z.object({
  session_id: z.string(),
  cwd: z.string(),
  target_session_id: z.uuidv7(),
  history: nativeHistory.nullish(),
  entity_id: z.string().nullish(),
});
export type ForkRequest = z.infer<typeof forkRequest>;
const stagedImport = z.object({
  session_id: z.string(),
  history_sha256: z.string(),
});
export function requirePortable(history: NativeHistory): void {
  if (history.tables.session[0]?.task_type === "subagent_child")
    throw new Error(
      "A ZCode child cannot be imported as an independent session",
    );
  if (history.tables.session_target.length)
    throw new Error("ZCode goal history transfer is not supported");
  const { artifacts, ...raw } = history;
  const references = new Set(
      JSON.stringify(raw).match(artifactReference) ?? [],
    ),
    uris = new Set(artifacts.map((a) => a.uri));
  if (!isDeepStrictEqual(references, uris) || uris.size !== artifacts.length)
    throw new Error(
      "ZCode history has missing, duplicate or unreferenced artifacts",
    );
  for (const row of history.tables.part) {
    const part = record.parse(JSON.parse(z.string().parse(row.data))),
      metadata = record.parse(part.metadata ?? {});
    if (part.type === "file" && metadata.storageKind === "local_ref")
      throw new Error(
        "ZCode local path references are not portable attachment bytes",
      );
  }
}
export function compactions(history: NativeHistory): JsonObject {
  const boundaries: JsonObject[] = [];
  for (const row of history.tables.part) {
    const part = record.parse(JSON.parse(z.string().parse(row.data)));
    if (
      part.type !== "compaction" ||
      !part.compactBoundary ||
      typeof part.compactBoundary !== "object" ||
      Array.isArray(part.compactBoundary)
    )
      continue;
    if (part.timelineStatus != null && part.timelineStatus !== "completed")
      continue;
    const boundary = part.compactBoundary,
      ids = z.array(z.unknown()).parse(boundary.summaryMessageIds ?? []),
      summary: string[] = [];
    for (const candidate of history.tables.part) {
      if (
        !ids.includes(candidate.message_id) ||
        typeof candidate.data !== "string"
      )
        continue;
      const text = record.parse(JSON.parse(candidate.data));
      if (text.type === "text" && typeof text.text === "string")
        summary.push(text.text);
    }
    boundaries.push({
      id: z.string().parse(boundary.boundaryId),
      trigger:
        boundary.trigger === "manual" || boundary.trigger === "auto"
          ? boundary.trigger
          : "unknown",
      timestamp: z.number().parse(row.time_updated),
      summary: summary.join("\n"),
      provenance: boundary,
    });
  }
  return { boundaries };
}
export class HistoryStore {
  readonly root: string;
  readonly path: string;
  constructor(root?: string, env: NodeJS.ProcessEnv = process.env) {
    this.root = resolve(
      root ??
        env.ZCODE_STORAGE_DIR ??
        join(env.ZCODE_DATA_BASE_DIR ?? homedir(), ".zcode"),
    );
    const database = env.ZCODE_SESSION_DB_PATH || env.ZCODE_SESSION_DB;
    this.path =
      !root && database
        ? resolve(database.replace(/^~(?=\/)/, homedir()))
        : join(this.root, "cli/db/db.sqlite");
  }
  completedFork(request: ForkRequest): boolean {
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      const session = db
        .prepare(
          "SELECT directory, task_type, parent_id FROM session WHERE id=?",
        )
        .get(request.target_session_id);
      if (!session) return false;
      if (
        session.task_type !== "fork" ||
        session.parent_id !== request.session_id ||
        realpathSync(z.string().parse(session.directory)) !==
          realpathSync(request.cwd)
      )
        throw new Error("ZCode fork destination belongs to another operation");
      for (const row of db
        .prepare("SELECT data FROM part WHERE session_id=?")
        .all(request.target_session_id)) {
        const part = record.parse(JSON.parse(z.string().parse(row.data)));
        if (
          part.type === "timeline" &&
          part.timelineType === "session_fork" &&
          part.status === "completed" &&
          part.sourceCommandId === request.target_session_id &&
          part.parentSessionId === request.session_id &&
          (request.entity_id == null ||
            part.targetMessageId === request.entity_id)
        )
          return true;
      }
      throw new Error(
        "ZCode fork destination exists without matching completion evidence",
      );
    } finally {
      db.close();
    }
  }
  export(sessionId: string, artifacts = true): NativeHistory {
    const db = new DatabaseSync(this.path, { readOnly: true });
    let history: NativeHistory;
    try {
      db.exec("BEGIN");
      const tables = Object.fromEntries(
        TABLES.map((table) => {
          const ordering =
            table === "message"
              ? " ORDER BY sequence IS NULL, sequence, time_created, rowid"
              : table === "part"
                ? " ORDER BY message_id, sequence IS NULL, sequence, time_created, id"
                : "";
          return [
            table,
            db
              .prepare(
                `SELECT * FROM ${table} WHERE ${table === "session" ? "id" : "session_id"}=?${ordering}`,
              )
              .all(sessionId),
          ];
        }),
      );
      const session = tables.session?.[0];
      if (!session)
        throw new Error("Native ZCode session is missing from local storage");
      history = nativeHistory.parse({
        session_id: sessionId,
        cwd: session.directory,
        migrations: Object.fromEntries(
          db
            .prepare("SELECT id, checksum FROM schema_migration")
            .all()
            .map((row) => [row.id, row.checksum]),
        ),
        tables,
      });
    } finally {
      db.close();
    }
    if (!artifacts) return history;
    for (const uri of [
      ...new Set(JSON.stringify(history).match(artifactReference) ?? []),
    ].sort()) {
      if (!/^zcode-artifact:\/\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(uri))
        throw new Error("Invalid artifact reference");
      const parsed = new URL(uri),
        directory = join(this.root, "cli/artifacts", parsed.hostname);
      this.checkArtifactPath(directory);
      const matches = readdirSync(directory).filter((name) =>
        name.includes(parsed.pathname.slice(1)),
      );
      if (matches.length !== 1)
        throw new Error("Referenced ZCode artifact is missing or ambiguous");
      const filename = matches[0]!,
        path = join(directory, filename),
        stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile())
        throw new Error("Referenced ZCode artifact is missing or ambiguous");
      const data = readFileSync(path);
      history.artifacts.push(
        historyArtifact.parse({
          uri,
          filename,
          data: data.toString("base64"),
          sha256: hash(data),
        }),
      );
    }
    return history;
  }
  checkArtifactPath(directory: string): void {
    let existing = directory;
    while (
      !existsSync(existing) &&
      !lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()
    )
      existing = dirname(existing);
    const rel = relative(realpathSync(this.root), realpathSync(existing));
    if (
      lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink() ||
      rel === ".." ||
      rel.startsWith(".." + sep) ||
      isAbsolute(rel)
    )
      throw new Error("Artifact reference escapes native storage");
  }
  stage(history: NativeHistory, operationId: string): void {
    history = nativeHistory.parse(history);
    requirePortable(history);
    z.uuidv7().parse(operationId);
    const marker = join(
      this.root,
      "cli/octomate-imports",
      `${operationId}.json`,
    );
    const ownership = {
      session_id: history.session_id,
      history_sha256: hash(JSON.stringify(history)),
    };
    if (!existsSync(this.path))
      throw new Error("Native ZCode database is missing");
    const db = new DatabaseSync(this.path),
      created: string[] = [];
    try {
      db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      const migrations = Object.fromEntries(
        db
          .prepare("SELECT id, checksum FROM schema_migration")
          .all()
          .map((row) => [row.id, row.checksum]),
      );
      if (!isDeepStrictEqual(migrations, history.migrations))
        throw new Error("ZCode history and installed runtime schemas differ");
      const exists = db
        .prepare("SELECT 1 FROM session WHERE id=?")
        .get(history.session_id);
      if (existsSync(marker)) {
        if (
          !isDeepStrictEqual(
            stagedImport.parse(JSON.parse(readFileSync(marker, "utf8"))),
            ownership,
          )
        )
          throw new Error(
            "ZCode import operation belongs to different history",
          );
        if (exists) {
          db.exec("COMMIT");
          return;
        }
      } else if (exists)
        throw new Error(
          "ZCode import source already exists in destination storage",
        );
      mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
      if (!existsSync(marker)) {
        writeFileSync(marker, JSON.stringify(ownership), {
          flag: "wx",
          mode: 0o600,
        });
        created.push(marker);
      }
      for (const artifact of history.artifacts) {
        const directory = join(
            this.root,
            "cli/artifacts",
            new URL(artifact.uri).hostname,
          ),
          target = join(directory, artifact.filename);
        this.checkArtifactPath(directory);
        if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error("Cannot import through an artifact symlink");
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const data = decodeBase64(artifact.data);
        if (existsSync(target)) {
          if (!readFileSync(target).equals(data))
            throw new Error("Existing ZCode artifact has different bytes");
        } else {
          writeFileSync(target, data, { flag: "wx", mode: 0o600 });
          created.push(target);
        }
      }
      for (const table of TABLES) {
        const columns = db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((row) => z.string().parse(row.name));
        const insert = db.prepare(
          `INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`,
        );
        for (const row of history.tables[table]) {
          if (!isDeepStrictEqual(new Set(Object.keys(row)), new Set(columns)))
            throw new Error(
              "ZCode history columns do not match the installed runtime",
            );
          insert.run(...columns.map((column) => row[column] ?? null));
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      for (const path of created.reverse()) unlinkSync(path);
      throw error;
    } finally {
      db.close();
    }
  }
  removeStaged(sessionId: string, operationId: string): void {
    z.uuidv7().parse(operationId);
    const marker = join(
      this.root,
      "cli/octomate-imports",
      `${operationId}.json`,
    );
    if (!existsSync(marker)) return;
    if (
      stagedImport.parse(JSON.parse(readFileSync(marker, "utf8")))
        .session_id !== sessionId
    )
      throw new Error("ZCode staged source belongs to another operation");
    if (!existsSync(this.path))
      throw new Error("Native ZCode database is missing");
    const db = new DatabaseSync(this.path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      db.prepare("DELETE FROM session WHERE id=?").run(sessionId);
    } finally {
      db.close();
    }
    unlinkSync(marker);
  }
  compactions(sessionId: string): JsonObject {
    return compactions(this.export(sessionId, false));
  }
}
