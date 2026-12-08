import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  renameSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { v7 as uuid7 } from "uuid";
import {
  HistoryStore,
  nativeHistory,
  historyArtifact,
  requirePortable,
} from "../src/history.js";
import { ZcodeAdapter } from "../src/adapter.js";
import { record, type Json } from "../src/wire.js";

const schema = `CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT);
INSERT INTO schema_migration VALUES ('fixture','checksum');
CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, task_type TEXT, parent_id TEXT);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE, data TEXT, sequence INTEGER, time_created INTEGER DEFAULT 0);
CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE, message_id TEXT REFERENCES message(id) ON DELETE CASCADE, data TEXT, time_updated INTEGER, sequence INTEGER, time_created INTEGER DEFAULT 0);
CREATE TABLE session_entry (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE, type TEXT, data TEXT);
CREATE TABLE todo (session_id TEXT REFERENCES session(id) ON DELETE CASCADE, content TEXT);
CREATE TABLE session_target (session_id TEXT REFERENCES session(id) ON DELETE CASCADE);
CREATE TABLE session_input (session_id TEXT, status TEXT);`;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = new HistoryStore(join(root, "source")),
    destination = new HistoryStore(join(root, "destination"));
  for (const store of [source, destination]) {
    mkdirSync(dirname(store.path), { recursive: true });
    const db = new DatabaseSync(store.path);
    db.exec(schema);
    db.close();
  }
  const sid = uuid7(),
    message = uuid7(),
    parent = uuid7(),
    artifact = uuid7(),
    uri = `zcode-artifact://${parent}/${artifact}`,
    directory = join(source.root, "cli/artifacts", parent),
    artifactPath = join(directory, `attachment-${artifact}.txt`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(artifactPath, "data:image/png;base64,fixture");
  const db = new DatabaseSync(source.path);
  db.prepare(
    "INSERT INTO session VALUES (?, '/client/project', 'interactive', ?)",
  ).run(sid, parent);
  db.prepare(
    "INSERT INTO session VALUES (?, '/client/unrelated', 'interactive', NULL)",
  ).run(uuid7());
  db.prepare("INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)").run(
    message,
    sid,
    JSON.stringify({ role: "user" }),
  );
  db.prepare(
    "INSERT INTO part (id, session_id, message_id, data, time_updated) VALUES (?, ?, ?, ?, 1000)",
  ).run(
    uuid7(),
    sid,
    message,
    JSON.stringify({
      type: "file",
      mime: "image/png",
      url: uri,
      metadata: { storageKind: "artifact" },
    }),
  );
  db.prepare(
    "INSERT INTO session_entry VALUES (?, ?, 'runtime/model_selection', '{}')",
  ).run(uuid7(), sid);
  db.prepare("INSERT INTO session_input VALUES (?, 'admitted')").run(sid);
  db.close();
  return { root, source, destination, sid, message, artifactPath };
}
test("export and stage preserve cross-session artifacts and exclude queue", (t) => {
  const { source, destination, sid } = fixture(t),
    history = source.export(sid),
    operation = uuid7();
  requirePortable(history);
  assert.equal(history.tables.session.length, 1);
  assert.equal("session_input" in history.tables, false);
  destination.stage(history, operation);
  assert.deepEqual(destination.export(sid), history);
  const db = new DatabaseSync(destination.path);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM session_input").get()?.n,
    0,
  );
  db.close();
  destination.removeStaged(sid, operation);
  const after = new DatabaseSync(destination.path);
  assert.equal(after.prepare("SELECT count(*) AS n FROM message").get()?.n, 0);
  after.close();
  assert.ok(
    readdirSync(join(destination.root, "cli/artifacts"), {
      recursive: true,
    }).some((path) => String(path).endsWith(".txt")),
  );
});
test("schema, identity collisions, foreign records and orphan parts rejected", (t) => {
  const { source, destination, sid } = fixture(t),
    history = source.export(sid);
  assert.throws(
    () =>
      destination.stage(
        { ...history, migrations: { fixture: "different" } },
        uuid7(),
      ),
    /schemas differ/,
  );
  destination.stage(history, uuid7());
  assert.throws(() => destination.stage(history, uuid7()), /already exists/);
  const foreign = structuredClone(history);
  foreign.tables.message[0]!.session_id = uuid7();
  assert.throws(() => nativeHistory.parse(foreign), /another session/);
  const orphan = structuredClone(history);
  orphan.tables.part[0]!.message_id = uuid7();
  assert.throws(() => nativeHistory.parse(orphan), /orphan/);
});
test("missing, corrupt, traversal and duplicate artifacts rejected", (t) => {
  const { source, sid, artifactPath } = fixture(t),
    history = source.export(sid),
    artifact = history.artifacts[0]!;
  assert.throws(
    () =>
      historyArtifact.parse({
        ...artifact,
        data: Buffer.from("changed").toString("base64"),
      }),
    /digest/,
  );
  assert.throws(
    () =>
      historyArtifact.parse({
        ...artifact,
        filename: "../" + artifact.filename,
      }),
    /filename/,
  );
  assert.throws(
    () =>
      historyArtifact.parse({ ...artifact, uri: "zcode-artifact://../secret" }),
    /identity/,
  );
  assert.throws(
    () => requirePortable({ ...history, artifacts: [] }),
    /missing/,
  );
  assert.throws(
    () => requirePortable({ ...history, artifacts: [artifact, artifact] }),
    /duplicate/,
  );
  unlinkSync(artifactPath);
  assert.throws(() => source.export(sid), /missing/);
});
test("artifact symlinks cannot escape source or destination", (t) => {
  const { root, source, destination, sid } = fixture(t),
    outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(destination.root, "cli/artifacts"));
  assert.throws(
    () => destination.stage(source.export(sid), uuid7()),
    /escapes|symlink/,
  );
  assert.deepEqual(readdirSync(outside), []);
  const artifacts = join(source.root, "cli/artifacts");
  renameSync(artifacts, join(root, "moved"));
  symlinkSync(join(root, "moved"), artifacts);
  assert.throws(() => source.export(sid), /escapes/);
});
test("failed import rolls back rows, marker and newly written artifacts", (t) => {
  const { source, destination, sid } = fixture(t),
    history = source.export(sid);
  history.tables.message[0]!.unexpected_column = "invalid";
  assert.throws(() => destination.stage(history, uuid7()), /columns/);
  const db = new DatabaseSync(destination.path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM session").get()?.n, 0);
  db.close();
  assert.ok(
    !readdirSync(join(destination.root, "cli/artifacts"), {
      recursive: true,
    }).some((path) => String(path).endsWith(".txt")),
  );
  assert.deepEqual(
    readdirSync(join(destination.root, "cli/octomate-imports")),
    [],
  );
});
for (const kind of ["fork", "background", "subagent_child"])
  test(`native session kind ${kind}`, (t) => {
    const { source, sid } = fixture(t),
      db = new DatabaseSync(source.path);
    db.prepare("UPDATE session SET task_type=? WHERE id=?").run(kind, sid);
    db.close();
    if (kind === "background")
      assert.throws(() => source.export(sid), /Unsupported/);
    else if (kind === "subagent_child")
      assert.throws(() => requirePortable(source.export(sid)), /independent/);
    else requirePortable(source.export(sid));
  });
test("local references and goal transfer are explicitly unsupported", (t) => {
  const { source, sid } = fixture(t),
    history = source.export(sid);
  assert.throws(
    () =>
      requirePortable({
        ...history,
        tables: { ...history.tables, session_target: [{ session_id: sid }] },
      }),
    /goal/,
  );
  history.tables.part[0]!.data = JSON.stringify({
    type: "file",
    metadata: { storageKind: "local_ref" },
  });
  history.artifacts = [];
  assert.throws(() => requirePortable(history), /not portable/);
});
test("completed compactions keep summary, provenance and skip failed states", (t) => {
  const { source, sid, message } = fixture(t),
    db = new DatabaseSync(source.path),
    boundary = uuid7();
  db.prepare(
    "INSERT INTO part (id,session_id,message_id,data,time_updated) VALUES (?,?,?,?,2000)",
  ).run(
    uuid7(),
    sid,
    message,
    JSON.stringify({ type: "text", text: "preserved summary" }),
  );
  for (const status of [
    "completed",
    "failed",
    "started",
    "retrying",
    "cancelled",
    "unknown",
  ])
    db.prepare(
      "INSERT INTO part (id,session_id,message_id,data,time_updated) VALUES (?,?,?,?,2000)",
    ).run(
      uuid7(),
      sid,
      message,
      JSON.stringify({
        type: "compaction",
        timelineStatus: status,
        compactBoundary: {
          boundaryId: boundary,
          trigger: "manual",
          summaryMessageIds: [message],
        },
      }),
    );
  db.close();
  assert.deepEqual(source.compactions(sid), {
    boundaries: [
      {
        id: boundary,
        trigger: "manual",
        timestamp: 2000,
        summary: "preserved summary",
        provenance: {
          boundaryId: boundary,
          trigger: "manual",
          summaryMessageIds: [message],
        },
      },
    ],
  });
});
test("staging retry and cleanup require operation ownership", (t) => {
  const { source, destination, sid } = fixture(t),
    history = source.export(sid),
    operation = uuid7();
  destination.stage(history, operation);
  destination.stage(history, operation);
  destination.removeStaged(sid, uuid7());
  assert.deepEqual(destination.export(sid), history);
  assert.throws(
    () => destination.removeStaged(uuid7(), operation),
    /another operation/,
  );
  const changed = structuredClone(history);
  changed.tables.message[0]!.data = '{"role":"assistant"}';
  assert.throws(
    () => destination.stage(changed, operation),
    /different history/,
  );
  destination.removeStaged(sid, operation);
  destination.removeStaged(sid, operation);
  assert.deepEqual(
    readdirSync(join(destination.root, "cli/octomate-imports")),
    [],
  );
});
test("upstream sequence order is retained", (t) => {
  const { source, sid } = fixture(t),
    db = new DatabaseSync(source.path),
    messages = [uuid7(), uuid7(), uuid7()],
    parts = [uuid7(), uuid7(), uuid7()];
  db.exec("DELETE FROM part; DELETE FROM message");
  for (const [index, sequence] of [null, 2, 1].entries())
    db.prepare(
      "INSERT INTO message (id,session_id,data,sequence,time_created) VALUES (?,?,?,?,?)",
    ).run(messages[index]!, sid, '{"role":"user"}', sequence, index);
  for (const [index, sequence] of [null, 2, 1].entries())
    db.prepare(
      "INSERT INTO part (id,session_id,message_id,data,sequence,time_created) VALUES (?,?,?,?,?,?)",
    ).run(
      parts[index]!,
      sid,
      messages[0]!,
      '{"type":"text","text":"x"}',
      sequence,
      index,
    );
  db.close();
  const history = source.export(sid);
  assert.deepEqual(
    history.tables.message.map((row) => row.id),
    [messages[2], messages[1], messages[0]],
  );
  assert.deepEqual(
    history.tables.part.map((row) => row.id),
    [parts[2], parts[1], parts[0]],
  );
});
for (const failure of ["lost_reply", "unsubscribe", "cleanup", "none"])
  test(`fork pagination and recovery ${failure}`, async (t) => {
    const { root, source, destination, sid } = fixture(t);
    execFileSync("git", ["init", "--quiet", root]);
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "fixture",
    ]);
    const request = {
        session_id: sid,
        target_session_id: uuid7(),
        cwd: root,
        history: source.export(sid),
        entity_id: "boundary",
      },
      child = request.target_session_id,
      creations: string[] = [],
      pages: (number | undefined)[] = [];
    let cleanupFails = failure === "cleanup";
    const cleanup = destination.removeStaged.bind(destination);
    destination.removeStaged = (sid, operation) => {
      if (cleanupFails) {
        cleanupFails = false;
        throw new Error("Storage unavailable during cleanup");
      }
      cleanup(sid, operation);
    };
    const adapter = new ZcodeAdapter(async (method, params): Promise<Json> => {
      if (method === "runtime/capabilities") return { worktreeCwd: true };
      if (method === "v4/conversation/subscribe") {
        adapter.forkSnapshots
          .get(sid)!
          .resolve({ revision: 1, logEpoch: "epoch", rows: { window: [] } });
        return { ack: { subscriptionId: "subscription" } };
      }
      if (method === "v4/conversation/rowsRange") {
        const first = params.beforeRowId === undefined;
        pages.push(
          typeof params.beforeRowId === "number"
            ? params.beforeRowId
            : undefined,
        );
        return {
          atLogEpoch: "epoch",
          atRevision: 1,
          hasMore: first,
          rows: [
            {
              rowId: first ? 20 : 1,
              kind: "assistantText",
              entityId: first ? "later" : "boundary",
              actions: { canFork: true },
            },
          ],
        };
      }
      if (method === "v4/command") {
        assert.equal(params.commandId, child);
        assert.deepEqual(record.parse(params.payload).target, {
          rowId: 1,
          entityId: "boundary",
        });
        creations.push(child);
        const db = new DatabaseSync(destination.path),
          message = uuid7();
        db.prepare("INSERT INTO session VALUES (?,?,'fork',?)").run(
          child,
          root,
          sid,
        );
        db.prepare(
          "INSERT INTO message (id,session_id,data) VALUES (?,?,'{}')",
        ).run(message, child);
        db.prepare(
          "INSERT INTO part (id,session_id,message_id,data,time_updated) VALUES (?,?,?,?,1)",
        ).run(
          uuid7(),
          child,
          message,
          JSON.stringify({
            type: "timeline",
            timelineType: "session_fork",
            status: "completed",
            sourceCommandId: child,
            parentSessionId: sid,
            targetMessageId: "boundary",
          }),
        );
        db.close();
        if (failure === "lost_reply")
          throw new Error("Response lost after atomic commit");
        return {
          status: "accepted",
          result: { type: "forkAssistant", sessionId: child },
        };
      }
      if (method === "v4/conversation/unsubscribe") {
        if (failure === "unsubscribe")
          throw new Error("Connection closed during cleanup");
        return {};
      }
      throw new Error(method);
    }, destination);
    if (["lost_reply", "cleanup"].includes(failure))
      await assert.rejects(
        adapter.fork(request),
        /Response lost|Storage unavailable/,
      );
    else assert.deepEqual(await adapter.fork(request), { session_id: child });
    assert.deepEqual(await adapter.fork(request), { session_id: child });
    destination.stage(request.history, uuid7());
    assert.deepEqual(await adapter.fork(request), { session_id: child });
    assert.deepEqual(destination.export(sid), request.history);
    assert.deepEqual(creations, [child]);
    assert.deepEqual(pages, [undefined, 20]);
  });
