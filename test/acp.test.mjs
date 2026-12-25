import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerProvider } from "../dist/worker-plugin.js";

function fixture(t, mode, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "acp-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls");
  const logs = [];
  const agent = { id: "fixture", label: "Fixture", command: process.execPath, args: [fileURLToPath(new URL("fake-agent.mjs", import.meta.url)), mode, log] };
  writeFileSync(path.join(dir, "acp-agents.json"), JSON.stringify([
    agent, { ...agent, id: "codex" }, { ...agent, id: "Codex" }, { ...agent, id: "wrapped", command: "codex-acp" },
    { ...agent, id: "other", command: path.join(dir, "CLAUDE.EXE") },
  ]));
  const provider = createWorkerProvider({
    apiVersion: 1, stateDir: dir, workspace: dir, sessionBriefs: false,
    locateBinary: name => ["codex", "codex-acp", path.join(dir, "CLAUDE.EXE"), process.execPath].includes(name) ? process.execPath : null,
    sanitizeSecrets: text => text.replaceAll("history-token", "[redacted]"),
    log: message => logs.push(message),
    ...extra,
  });
  const input = {
    workspace: dir, taskId: "fixture", bindingId: "fixture", harnessSessionRef: "ses_fixture-1",
    goal: "work", brief: { operation: "execute" }, onNativeStarted: id => assert.equal(id, "ses_fixture-1"),
    signal: AbortSignal.timeout(8000),
  };
  return { dir, provider, input, log, logs, open: () => provider.open("fixture") };
}

test("discovery has no side effects and dedicated agents cannot be opened", async t => {
  const { provider, log, logs } = fixture(t, "basic");
  assert.deepEqual(provider.discover().map(item => item.id).filter(id => ["codex", "Codex", "wrapped", "fixture"].includes(id)), ["fixture"]);
  assert.ok(logs.some(line => line.includes("reserved")));
  await assert.rejects(provider.open("codex"), /unavailable/);
  await assert.rejects(provider.open("wrapped"), /unavailable/);
  assert.equal(existsSync(log), false);
});

test("Codex is excluded from ACP while other dedicated recommendations remain", async t => {
  const { provider, dir, log } = fixture(t, "basic", { locateBinary: () => process.execPath });
  const command = path.join(dir, "CODEX-ACP.cmd");
  const alias = path.join(dir, "alias");
  writeFileSync(command, "", { mode: 0o755 });
  symlinkSync(command, alias);
  writeFileSync(path.join(dir, "acp-agents.json"), JSON.stringify([
    { id: "codex-acp", label: "Adapter", command: process.execPath, args: [] },
    { id: "custom", label: "Custom", command, args: [] },
    { id: "wrapper", label: "Wrapper", command: "codex", args: [] },
    { id: "runner", label: "Runner", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
    { id: "script", label: "Script", command: "node", args: [path.join(dir, "codex-acp.js")] },
  ]));
  const ids = provider.discover().map(item => item.id);
  assert.ok(ids.includes("claude-code") && ids.includes("agy"));
  for (const id of ["codex", "codex-acp", "custom", "wrapper", "runner", "script"]) {
    assert.ok(!ids.includes(id));
    await assert.rejects(provider.open(id), /unavailable/);
  }
  const linked = createWorkerProvider({apiVersion: 1, stateDir: dir, workspace: dir, sessionBriefs: false,
    locateBinary: name => name === "grok" ? alias : null, sanitizeSecrets: s => s });
  assert.ok(!linked.discover().some(item => item.id === "grok-build"));
  await assert.rejects(linked.open("grok-build"), /unavailable/);
  assert.equal(existsSync(log), false);
});

test("execute-only agent, no secret environment, no plan-first, no reasoning or cross-session output", async t => {
  process.env.SUPERAGENT_TEST_TOKEN = "must-not-pass";
  t.after(() => delete process.env.SUPERAGENT_TEST_TOKEN);
  const { open, input } = fixture(t, "basic");
  const plugin = await open();
  assert.deepEqual(plugin.capabilities, ["execute", "review", "test"]);
  assert.equal((await plugin.run("start", input)).summary, "ok");
  await assert.rejects(plugin.run("start", { ...input, brief: { planFirst: true } }), /approval/);
  await assert.rejects(plugin.run("resume", input), /restore/);
  await plugin.close();
});

test("load replay is scoped, paginated, redacted, unwrapped and has no leading newline", async t => {
  const { open, input } = fixture(t, "load");
  const plugin = await open();
  assert.deepEqual((await plugin.sessions.list(input.workspace)).map(s => s.sessionId), ["ses_fixture-1"]);
  await assert.rejects(plugin.sessions.read(input.workspace, "other"), /workspace/);
  const read = await plugin.sessions.read(input.workspace, input.harnessSessionRef);
  assert.equal(read.excerpt, "[user] old question\n[assistant] [redacted]");
  assert.doesNotMatch(read.excerpt, /foreign|history-token|"source":"center"/);
  assert.equal((await plugin.run("resume", input)).summary, "ok");
});

test("excerpt always makes forward progress on tiny limitBytes with multi-byte UTF-8", async t => {
  const { open, input } = fixture(t, "replay-big");
  const plugin = await open();
  await assert.rejects(plugin.sessions.read(input.workspace, input.harnessSessionRef), /4 MiB/);
  const tail = await plugin.sessions.read(input.workspace, input.harnessSessionRef, { tail: true, limitBytes: 64 });
  assert.match(tail.excerpt, /TAIL-END$/);
});

for (const mode of ["lost", "mismatch"]) test("resume fails closed: " + mode, async t => {
  const { open, input, log } = fixture(t, mode);
  await assert.rejects((await open()).run("resume", input));
  assert.doesNotMatch(readFileSync(log, "utf8"), /session\/(new|prompt)/);
});

test("permission supports natural approval, title fallback and cancel on null answer", async t => {
  const { open, input } = fixture(t, "permission");
  const plugin = await open();
  assert.equal((await plugin.run("start", input)).summary, "deny");
  assert.equal((await plugin.run("start", {
    ...input,
    askCenter: async q => {
      assert.match(q.text, /Read README/);
      return { text: q.options[0] };
    },
  })).summary, "allow");
  assert.equal((await plugin.run("start", { ...input, askCenter: async () => null })).summary, "cancelled");
  assert.equal((await plugin.run("start", { ...input, askCenter: async () => ({ text: "允许" }) })).summary, "allow");

  const noTitle = await fixture(t, "permission-no-title").open();
  assert.equal((await noTitle.run("start", {
    ...input,
    askCenter: async q => {
      assert.match(q.text, /execute/);
      return { text: "yes" };
    },
  })).summary, "allow");
});

test("structured questions unwrap code fences and ignore objects with extra keys", async t => {
  const qPlugin = await fixture(t, "question").open();
  assert.deepEqual((await qPlugin.run("start", fixture(t, "question").input)).report, { kind: "question", text: "which file?" });

  const extraFix = fixture(t, "json-extra-keys");
  const extraOut = await (await extraFix.open()).run("start", extraFix.input);
  assert.equal(extraOut.report, undefined);
  assert.equal(extraOut.summary, '{"kind":"blocked","text":"not a report","extra":1}');
});

test("tool_call_update after text preserves final summary and max_tokens keeps partial output", async t => {
  const fix = fixture(t, "tool-update-after-text");
  const activities = [];
  const res = await (await fix.open()).run("start", { ...fix.input, onActivity: k => activities.push(k) });
  assert.equal(res.summary, "final answer preserved");
  assert.ok(activities.includes("tool") && activities.includes("result"));

  const maxFix = fixture(t, "max-tokens");
  const maxRes = await (await maxFix.open()).run("start", maxFix.input);
  assert.match(maxRes.summary, /partial output/);
  assert.match(maxRes.summary, /max_tokens/);
});

test("steering clears active tool, cancels turn and continues same session, abort ends it", async t => {
  const { open, input, log } = fixture(t, "hold");
  const plugin = await open();
  let steer;
  const seenTools = [];
  const result = await plugin.run("start", {
    ...input,
    registerSteer: fn => { steer = fn; },
    onActiveTool: tool => {
      seenTools.push(tool);
      if (tool === "started") void steer("corrected");
    },
  });
  assert.equal(result.summary, "new answer");
  assert.deepEqual(seenTools, ["started", null]);
  assert.equal(readFileSync(log, "utf8").match(/session\/new/g).length, 1);

  const controller = new AbortController();
  await assert.rejects(plugin.run("start", {
    ...input,
    signal: controller.signal,
    onActiveTool: tool => {
      if (tool === "started") controller.abort();
    },
  }));
  assert.equal(readFileSync(log, "utf8").match(/session\/cancel/g).length, 2);
});

test("late permission reply from steered turn is cancelled", async t => {
  const fix = fixture(t, "permission-steer-race");
  const plugin = await fix.open();
  let steer;
  let resolvePerm;
  const runPromise = plugin.run("start", {
    ...fix.input,
    registerSteer: fn => { steer = fn; },
    askCenter: () => new Promise(resolve => { resolvePerm = resolve; }),
    onActiveTool: tool => {
      if (tool === "slow-tool") {
        setTimeout(() => void steer("corrected"), 20);
      } else if (tool === "turn2-tool") {
        resolvePerm?.({ text: "仅允许这一次" });
      }
    },
  });
  const result = await runPromise;
  assert.equal(result.summary, "new answer");
  assert.match(readFileSync(fix.log, "utf8"), /perm902:cancelled:/);
});

test("workspacePath blocks dangling symlinks, allows ..env, supports line/limit and enforces limits", { skip: process.platform === "win32" }, async t => {
  const fix = fixture(t, "fs-security");
  const outsideTarget = path.join(fix.dir, "..", "nonexistent-escape-" + process.pid + ".txt");
  rmSync(outsideTarget, { force: true });
  t.after(() => rmSync(outsideTarget, { force: true }));
  symlinkSync(outsideTarget, path.join(fix.dir, "dangling-link"));
  writeFileSync(path.join(fix.dir, "multiline.txt"), "one\ntwo\nthree\nfour\n");
  writeFileSync(path.join(fix.dir, "oversize.txt"), "a".repeat(1024 * 1024 + 10));

  const res = await (await fix.open()).run("start", fix.input);
  const replies = JSON.parse(res.summary);
  assert.match(replies[801].error, /outside the workspace/);
  assert.equal(existsSync(outsideTarget), false);
  assert.deepEqual(replies[802].result, {});
  assert.equal(readFileSync(path.join(fix.dir, "..env"), "utf8"), "allowed-dotdot");
  assert.equal(replies[803].result.content, "two\nthree");
  assert.match(replies[804].error, /1 MiB/);
  assert.match(replies[805].error, /4 MiB/);
});

test("terminal truncates UTF-8 on character boundary and preserves ENOENT exitCode 1", async t => {
  const fix = fixture(t, "terminal-tests");
  const res = await (await fix.open()).run("start", fix.input);
  const replies = JSON.parse(res.summary);
  assert.equal(replies[810].truncated, true);
  assert.ok(!replies[810].output.includes("\uFFFD"), "output must not split UTF-8 characters");
  assert.ok(replies[810].output.endsWith("尾"));
  assert.equal(replies[811].exitStatus.exitCode, 1);
});

test("read-only operations disable fs/write and terminal/create", async t => {
  const fix = fixture(t, "readonly-probe");
  const plugin = await fix.open();
  await plugin.sessions.list(fix.dir);
  const logText = readFileSync(fix.log, "utf8");
  assert.match(logText, /"701":"err:.*ACP client capability disabled in read-only mode"/);
  assert.match(logText, /"702":"err:.*ACP client capability disabled in read-only mode"/);
  assert.equal(existsSync(path.join(fix.dir, "should-fail.txt")), false);
});

test("grandchild holding stderr open does not hang withAcp cleanup", { skip: process.platform === "win32" }, async t => {
  const fix = fixture(t, "grandchild-stderr");
  const started = Date.now();
  const res = await (await fix.open()).run("start", fix.input);
  const elapsed = Date.now() - started;
  assert.equal(res.summary, "spawned");
  assert.ok(elapsed < 4500, `cleanup took too long: ${elapsed}ms`);
  const match = /grandchild:(\d+)/.exec(readFileSync(fix.log, "utf8"));
  if (match) {
    try { process.kill(Number(match[1]), "SIGKILL"); } catch { /* already dead */ }
  }
});

test("stderr diagnostics preserve large chunks, log locally, and avoid false auth classification", async t => {
  const tokenFix = fixture(t, "init-stderr-token");
  await assert.rejects(tokenFix.open(), err => {
    assert.doesNotMatch(err.message, /登录或认证/);
    return true;
  });
  assert.ok(tokenFix.logs.some(line => line.includes("Unexpected token")));

  const largeFix = fixture(t, "init-stderr-large");
  await assert.rejects(largeFix.open(), /不支持当前 ACP 启动参数/);
  assert.ok(largeFix.logs.some(line => line.includes("unknown option --acp")));
});

test("symlinked workspace matches sessions in list and read", { skip: process.platform === "win32" }, async t => {
  const fix = fixture(t, "load");
  const link = path.join(path.dirname(fix.dir), "acp-ws-link-" + process.pid + "-" + Date.now());
  symlinkSync(fix.dir, link);
  t.after(() => rmSync(link, { force: true }));
  const plugin = await fix.open();
  const listed = await plugin.sessions.list(link);
  assert.deepEqual(listed.map(s => s.sessionId), ["ses_fixture-1"]);
  const read = await plugin.sessions.read(link, "ses_fixture-1");
  assert.match(read.excerpt, /old question/);
});

test("commandAliases match by id, curated presets avoid collisions, and malformed acp-agents.json degrades gracefully", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "acp-reg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  const fakeBins = new Map([["cbc", "/usr/bin/cbc"], ["github-copilot", "/usr/bin/github-copilot"], ["fx", "/usr/bin/fx"], ["nova", "/usr/bin/nova"], ["pool", "/usr/bin/pool"]]);
  const provider = createWorkerProvider({
    apiVersion: 1, stateDir: dir, workspace: dir, sessionBriefs: false,
    locateBinary: cmd => fakeBins.has(cmd) ? process.execPath : null,
    sanitizeSecrets: s => s,
    log: msg => logs.push(msg),
  });
  const ids = provider.discover().map(a => a.id);
  assert.ok(ids.includes("workbuddy"), "workbuddy should resolve via cbc alias");
  assert.ok(ids.includes("github-copilot-cli"), "github-copilot-cli should resolve via github-copilot alias");
  assert.ok(!ids.includes("fx") && !ids.includes("nova") && !ids.includes("poolside"));

  // Bad JSON
  writeFileSync(path.join(dir, "acp-agents.json"), "{broken");
  assert.ok(provider.discover().some(a => a.id === "workbuddy"));
  assert.ok(logs.some(msg => msg.includes("unreadable acp-agents.json")));

  // Partial invalid entry
  logs.length = 0;
  writeFileSync(path.join(dir, "acp-agents.json"), JSON.stringify([
    { id: "bad", label: "Bad", extra: true },
    { id: "good", label: "Good", command: process.execPath, args: [] },
  ]));
  const afterPartial = provider.discover().map(a => a.id);
  assert.ok(afterPartial.includes("good") && afterPartial.includes("workbuddy"));
  assert.ok(logs.some(msg => msg.includes("invalid acp-agents.json")));
});

test("discoverWorkspaces returns real projects and skips tmp, hidden home dirs, root, missing dirs and duplicates", async t => {
  const realDir = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  const hiddenHomeDir = readdirSync(homedir())
    .filter(name => name.startsWith(".") && name !== "." && name !== "..")
    .map(name => path.join(homedir(), name))
    .find(full => {
      try { return statSync(full).isDirectory(); } catch { return false; }
    });
  const candidates = [
    realDir,
    realDir, // duplicate
    tmpdir(), // temp root
    path.join(realDir, "does-not-exist-acp-test"), // missing
    path.parse(realDir).root, // filesystem root
    ...(hiddenHomeDir ? [hiddenHomeDir] : []),
  ];
  process.env.ACP_TEST_DISCOVER_LIST = JSON.stringify(candidates);
  t.after(() => delete process.env.ACP_TEST_DISCOVER_LIST);
  const plugin = await fixture(t, "discover-workspaces").open();
  assert.deepEqual(await plugin.discoverWorkspaces(), [realDir]);
});

test("ACP skips Codex scratch roots, nested directories and aliases only during discovery", async t => {
  const base = mkdtempSync(path.join(realpathSync(process.cwd()), ".acp-projects-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "Documents", "Codex");
  const chat = path.join(root, "2026-09-10", "new-chat", "work");
  const sibling = path.join(base, "Documents", "Codex-tools");
  const repo = path.join(base, "work", "Codex");
  const alias = path.join(base, "linked");
  for (const dir of [chat, sibling, repo]) mkdirSync(dir, { recursive: true });
  symlinkSync(chat, alias, "junction");
  process.env.ACP_TEST_DISCOVER_LIST = JSON.stringify([root, chat, alias, sibling, repo]);
  t.after(() => delete process.env.ACP_TEST_DISCOVER_LIST);
  const plugin = await fixture(t, "discover-workspaces").open();
  assert.deepEqual(await plugin.discoverWorkspaces(), [sibling, repo]);
  assert.ok((await plugin.sessions.list(chat)).some(row => row.sessionId === "ses_disc-1"));
});

test("discovered presets and custom agents have valid icons within host 8192 limit", t => {
  const { input } = fixture(t, "basic");
  const provider = createWorkerProvider({
    apiVersion: 1, stateDir: input.workspace, workspace: input.workspace, sessionBriefs: false,
    locateBinary: () => process.execPath, sanitizeSecrets: value => value,
  });
  const agents = provider.discover().filter(a => !["codex", "claude-code", "agy"].includes(a.id));
  const ids = agents.map(a => a.id);
  assert.ok(ids.includes("devin") && ids.includes("grok-build") && ids.includes("hermes") && ids.includes("qoder"));
  assert.ok(ids.includes("dsh") && ids.includes("opencode") && ids.includes("qwen-code"));
  assert.equal(agents.find(a => a.id === "cursor")?.label, "Cursor");
  assert.equal(ids.at(-1), "fixture");
  for (const { id, appearance } of [{ id: "provider", appearance: provider.appearance }, ...agents]) {
    assert.match(appearance.color, /^#[0-9A-F]{6}$/i);
    assert.match(appearance.icon, /^data:image\/svg\+xml;base64,/);
    assert.ok(appearance.icon.length <= 8192, `${id} icon too large: ${appearance.icon.length}`);
  }
  const customIcon = Buffer.from(agents.find(a => a.id === "fixture").appearance.icon.split(",")[1], "base64").toString("utf8");
  assert.match(customIcon, /<rect width="24" height="24"/);
  const workbuddyIcon = Buffer.from(agents.find(a => a.id === "workbuddy").appearance.icon.split(",")[1], "base64").toString("utf8");
  assert.match(workbuddyIcon, /<mask[^>]*style="mask-type:/);
});
