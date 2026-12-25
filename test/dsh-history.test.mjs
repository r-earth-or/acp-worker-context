import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerProvider } from "../dist/worker-plugin.js";

const id = "ses_fixture-1";
const text = value => ({ type: "text", text: value });
const user = (value, kind = "user") => ({
  type: "user/message", data: { role: "user", source: { kind }, content: [text(value)] },
});
const answer = value => ({
  type: "assistant/message", data: {
    message: {
      role: "assistant", source: { kind: "model" }, content: [
        { type: "reasoning", text: "do-not-display" }, { type: "tool-call", arguments: "private" }, text(value),
      ],
    },
  },
});
const log = rows => rows.map(row => JSON.stringify(row) + "\n").join("");

async function fixture(t) {
  // Match fs.promises.realpath used when opening a workspace. Windows TEMP
  // can contain an 8.3 alias, which produces a different DSH directory slug.
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "dsh-history-")));
  const cwd = path.join(home, "中文 project");
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  const slug = home.replace(/[\\/:]+/g, "-").replace(/^-+/, "").replace(/[^a-zA-Z0-9._-]/g,
    ch => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
  const dir = path.join(home, "sessions", "--" + slug + "-~4E2D~6587~0020project--", id);
  mkdirSync(dir, { recursive: true });
  const header = { type: "session", id, version: 4, cwd, createdAt: 1700000000000 };
  const file = path.join(dir, "session.v4.jsonl.zstd");
  writeFileSync(path.join(home, "acp-agents.json"), JSON.stringify([{
    id: "dsh", label: "Test DSH", command: process.execPath,
    args: [fileURLToPath(new URL("fake-agent.mjs", import.meta.url)), "dsh", path.join(home, "calls")],
  }]));
  const plugin = await createWorkerProvider({
    apiVersion: 1, stateDir: home, workspace: cwd, sessionBriefs: false,
    locateBinary: name => name === process.execPath ? name : null,
    sanitizeSecrets: value => value.replaceAll("sensitive", "[redacted]"),
  }).open("dsh");
  return { home, cwd, dir, header, file, sessions: plugin.sessions };
}

test("DSH uses the latest log, projects real conversation and refreshes appended zstd frames", async t => {
  const { cwd, dir, header, file, sessions } = await fixture(t);
  writeFileSync(path.join(dir, "session.jsonl"), log([{ ...header, version: 0 }, user("obsolete")]));
  writeFileSync(file, zstdCompressSync(log([header, { type: "permission/preset", time: 1700000000000 }])));
  assert.deepEqual(await sessions.list(cwd), []);
  appendFileSync(file, zstdCompressSync(log([
    user("private", "runtime-context"), user("你好"), { type: "tool/result", data: { text: "private" } },
    answer("answer sensitive"), { type: "session/title", data: { title: "first" }, time: 1700000001020 },
  ])));
  assert.equal((await sessions.list(cwd))[0].title, "first");
  appendFileSync(file, zstdCompressSync(log([{ type: "session/title", data: { title: "updated sensitive" }, time: 1700000100000 }])));
  const [row] = await sessions.list(cwd);
  assert.equal(row.title, "updated [redacted]");
  assert.equal(row.updatedAt, new Date(1700000100000).toISOString());
  const read = await sessions.read(cwd, id);
  assert.equal(read.excerpt, "[user] 你好\n[assistant] answer [redacted]");
  assert.equal(read.totalBytes, Buffer.byteLength(read.excerpt));
  const prefix = await sessions.read(cwd, id, { limitBytes: 11 });
  const rest = await sessions.read(cwd, id, { offsetBytes: prefix.nextOffsetBytes });
  assert.equal(prefix.excerpt + rest.excerpt, read.excerpt);
  // Multi-byte UTF-8 progress even with limitBytes: 1
  const tiny = await sessions.read(cwd, id, { offsetBytes: 7, limitBytes: 1 });
  assert.equal(tiny.excerpt, "你");
  assert.ok(tiny.nextOffsetBytes > 7);
  assert.equal((await sessions.read(cwd, id, { tail: true, limitBytes: 10 })).excerpt, "[redacted]");
  await assert.rejects(sessions.read(cwd, "unknown"), /workspace/);
});

test("DSH validates header, supports v5+, prefers zstd on coexisting version, and tolerates corrupt lines", async t => {
  const { home, cwd, dir, header, file, sessions } = await fixture(t);
  writeFileSync(path.join(dir, "session.jsonl"), log([{ ...header, version: 0 }, user("old")]));
  assert.equal((await sessions.list(cwd))[0].title, "old");
  for (const patch of [{ cwd: dir }, { id: "foreign" }, { origin: "subagent" }, { version: 3 }]) {
    writeFileSync(file, zstdCompressSync(log([{ ...header, ...patch }, user("wrong")])));
    assert.equal((await sessions.list(cwd))[0].title, "会话 " + id);
    await assert.rejects(sessions.read(cwd, id), /无法读取/);
  }
  // Coexisting plain v4 and compressed v4: prefers compressed.
  writeFileSync(path.join(dir, "session.v4.jsonl"), log([header, user("plain-v4")]));
  writeFileSync(file, zstdCompressSync(log([header, user("zstd-v4")])));
  assert.equal((await sessions.read(cwd, id)).excerpt, "[user] zstd-v4");

  // Single corrupted JSON line in the middle does not break the whole log.
  writeFileSync(file, zstdCompressSync(
    JSON.stringify(header) + "\n" +
    JSON.stringify(user("before-corrupt")) + "\n" +
    "{broken-json\n" +
    JSON.stringify(answer("after-corrupt")) + "\n",
  ));
  assert.equal((await sessions.read(cwd, id)).excerpt, "[user] before-corrupt\n[assistant] after-corrupt");

  // Corrupt whole file still fails closed.
  writeFileSync(file, "corrupt");
  await assert.rejects(sessions.read(cwd, id), /无法读取/);

  // Newer v5 format with matching header is accepted.
  writeFileSync(path.join(dir, "session.v5.jsonl"), log([{ ...header, version: 5 }, user("v5-msg")]));
  assert.equal((await sessions.read(cwd, id)).excerpt, "[user] v5-msg");

  // Symlinked workspace cwd matches.
  if (process.platform !== "win32") {
    const link = path.join(home, "ws-link");
    symlinkSync(cwd, link);
    assert.equal((await sessions.read(link, id)).excerpt, "[user] v5-msg");
  }
});

test("DSH refuses a symlinked log", { skip: process.platform === "win32" }, async t => {
  const { cwd, header, file, sessions } = await fixture(t);
  const other = path.join(cwd, "other.zstd");
  writeFileSync(other, zstdCompressSync(log([header, user("wrong")])));
  symlinkSync(other, file);
  await assert.rejects(sessions.read(cwd, id), /无法读取/);
});
