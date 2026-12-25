import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createWorkerProvider } from "../dist/worker-plugin.js";

// Actual DSH and its on-disk session store. Only the HTTP model is a fixture.
test("dsh ACP round trip across processes with isolated history", { timeout: 60000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "cds-dsh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "project");
  mkdirSync(workspace);
  const { env, requests } = await modelFixture(t, dir);
  Object.assign(process.env, env);
  const bin = process.env.PATH.split(path.delimiter).map(entry => path.join(entry, "dsh")).find(p => existsSync(p));
  assert.ok(bin, "dsh must be installed");
  const provider = createWorkerProvider({ apiVersion:1, workspace, stateDir: dir, sessionBriefs:false,
    locateBinary: name => name === "dsh" ? bin : null, sanitizeSecrets: text => text });
  assert.deepEqual(provider.discover().map(c => c.id), ["dsh"]);
  const plugin = await provider.open("dsh");
  assert.ok(plugin.capabilities.includes("resume"));
  const ids = [];
  const input = { workspace, taskId:"fixture", bindingId:"fixture", goal:"alpha-goal", brief:{operation:"execute"},
    onNativeStarted:id => ids.push(id), signal:AbortSignal.timeout(35000) };
  assert.equal((await plugin.run("start", input)).summary, "dsh-result-1");
  const [listed] = await plugin.sessions.list(workspace);
  assert.equal(listed.sessionId, ids[0]);
  assert.ok(listed.title && Number.isFinite(Date.parse(listed.updatedAt)) && listed.sizeBytes > 0);
  assert.ok(plugin.capabilities.includes("session_read"));
  await assert.rejects(plugin.sessions.read(dir, ids[0]), /workspace/);
  const history = await plugin.sessions.read(workspace, ids[0], {tail:true});
  assert.match(history.excerpt, /\[user\] alpha-goal/);
  assert.match(history.excerpt, /\[assistant\] dsh-result-1/);
  assert.doesNotMatch(history.excerpt, /"instructions"|reportCommand/);
  assert.deepEqual(await plugin.sessions.list(dir), []);
  assert.equal((await plugin.run("resume", {...input, goal:"beta-goal", harnessSessionRef:ids[0]})).summary, "dsh-result-2");
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0]);
  assert.match(JSON.stringify(requests.at(-1)), /alpha-goal/);
  assert.match(JSON.stringify(requests.at(-1)), /dsh-result-1/);
  assert.match(JSON.stringify(requests.at(-1)), /beta-goal/);
  // Temp-dir workspaces are intentionally ignored by discoverWorkspaces().
  assert.deepEqual(await plugin.discoverWorkspaces(), []);
});

async function modelFixture(t, dir) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data.messages);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (type, rest) => res.write("event: " + type + "\ndata: " + JSON.stringify({type, ...rest}) + "\n\n");
    emit("message_start", {message:{id:"msg_fixture", type:"message", role:"assistant", model:data.model, content:[], stop_reason:null,
      usage:{input_tokens:10, output_tokens:0}}});
    emit("content_block_start", {index:0, content_block:{ type:"text", text:"" }});
    emit("content_block_delta", {index:0, delta:{type:"text_delta", text:"dsh-result-" + requests.length}});
    emit("content_block_stop", {index:0});
    emit("message_delta", {delta:{stop_reason:"end_turn", stop_sequence:null},usage:{output_tokens:5}});
    emit("message_stop", {});
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const env = { DSH_HOME:path.join(dir, "home") };
  env.DEEPSEEK_API_KEY = "fixture-only";
  env.DEEPSEEK_BASE_URL = "http://127.0.0.1:" + server.address().port + "/anthropic";
  return { requests, env };
}

test("DSH via center WebSocket, release Worker, provider activation and native resume", { timeout: 90000 }, async t => {
  const { spawn } = await import("node:child_process");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { fileURLToPath } = await import("node:url");
  const { CenterStore } = await import("../../superagent-core/dist/center/store.js");
  const { attachWorkerSockets } = await import("../../superagent-core/dist/center/worker-ws.js");
  const { declaredWorkspaces } = await import("../../superagent-core/dist/center/sessions.js");
  const { summaryTools } = await import("../../superagent-core/dist/center/project-summary.js");
  const dir = mkdtempSync(path.join(tmpdir(), "cds-dsh-ws-"));
  const workspace = path.join(dir, "project");
  mkdirSync(workspace);
  const {env, requests} = await modelFixture(t, dir);
  const store = new CenterStore(path.join(dir, "center"));
  const server = createServer();
  const workerId = "dsh-test";
  const transport = attachWorkerSockets(server, store, { authorize: id => id === workerId });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const entry = fileURLToPath(new URL("../../superagent-core/dist/release/superagent-worker.mjs", import.meta.url));
  const stateDir = path.join(dir, "worker");
  const workerEnv = { ...process.env, ...env, SUPERAGENT_WS_URL: "ws://127.0.0.1:" + server.address().port + "/worker/ws",
    SUPERAGENT_WORKER_TOKEN: "fixture", SUPERAGENT_WORKER_ID:workerId, SUPERAGENT_WORKSPACE:workspace,
    SUPERAGENT_STATE_DIR:stateDir, SUPERAGENT_PLUGIN_PATHS:fileURLToPath(new URL("../", import.meta.url)) };
  let stderr = "";
  const start = () => {
    const child = spawn(process.execPath, [entry, "run"], {env: workerEnv,stdio:["ignore","ignore","pipe"]});
    child.stderr.on("data", chunk => {stderr += chunk;});
    return child;
  };
  let child = start();
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "close");
    child.kill();
    await done;
  };
  t.after(async () => {
    await stop();
    await transport.close();
    server.close();
    store.close();
    rmSync(dir, {recursive:true, force:true});
  });
  const worker = () => store.getWorker(workerId);
  const until = async check => {
    for (let i = 0; i < 500; i++) {
      if (check()) return;
      if (child.exitCode !== null) break;
      await delay(40);
    }
    assert.fail("Worker timeout " + stderr);
  };
  await until(() => transport.online(workerId));
  assert.deepEqual(worker().plugins, []);
  const provider = worker().runtime.providers.find(p => p.id === "acp");
  assert.ok(provider.agents.some(a => a.id === "dsh" && !a.enabled));
  assert.equal(existsSync(env.DSH_HOME), false);
  const select = (agentId,enabled) => transport.managePlugin(workerId, {action:"provider_set",providerId:"acp",agentId,enabled});
  assert.equal((await select("codex",true)).ok,false);
  const activation = await select("dsh", true);
  assert.ok(activation.ok,activation.error);
  await until(() => worker().plugins.some(p => p.id === "dsh"));
  const [dsh] = worker().plugins;
  assert.equal(dsh.providerId, "acp");
  assert.match(provider.appearance.icon, /^data:image\/svg/);
  assert.deepEqual(dsh.appearance, provider.agents.find(a => a.id === "dsh").appearance);
  assert.equal(dsh.appearance.color, "#4D6BFE");
  assert.ok(dsh.capabilities.includes("session_append"));
  assert.deepEqual(declaredWorkspaces(store, workerId),[workspace]);
  const run = async (goal, resumeBindingId) => {
    const task = store.createTask(goal);
    const brief = { workspace, operation: resumeBindingId ? "reply" : "execute", scope:"fixture", completion:"reply", evidence:"text" };
    const outcome = store.createDispatch({taskId:task.taskId, workerId, goal, brief, resumeBindingId, pluginId:"dsh"});
    assert.ok(outcome.ok,outcome.error);
    transport.notify(workerId);
    const row = () => store.getDispatch(outcome.dispatchId);
    await until(() => ["completed","failed"].includes(row().status));
    assert.equal(row().status,"completed",stderr);
    return store.bindingsForTask(task.taskId)[0];
  };
  const first = await run("ws-alpha");
  const list = await transport.queryContext(workerId,{kind:"list_sessions",workspace});
  assert.equal(list.sessions[0].sessionId,first.harnessSessionRef);
  const transcript = await transport.queryContext(workerId, {
    kind:"read_session", workspace, pluginId:"dsh", sessionId:first.harnessSessionRef, tail:true,
  });
  assert.equal(transcript.sourceFormat, "dsh-jsonl");
  assert.match(transcript.excerpt, /ws-alpha/);
  assert.match(transcript.excerpt, /dsh-result-1/);
  // Center-dispatched sessions stay excluded; user-originated DSH sessions feed summaries.
  const summary = summaryTools({store, queryContext:async () => list},workerId,workspace,()=>{});
  const result = await summary.find(x=>x.name==="project_list_sessions").execute("test",{});
  assert.deepEqual(JSON.parse(result.content[0].text),[]);
  const userSession = { ...list.sessions[0], sessionId: "user-dsh-session", title: "user work" };
  const summaryWithUser = summaryTools({store, queryContext:async () => ({ sessions: [...list.sessions, userSession] })},workerId,workspace,()=>{});
  const userResult = await summaryWithUser.find(x=>x.name==="project_list_sessions").execute("test",{});
  assert.deepEqual(JSON.parse(userResult.content[0].text).map(s => s.sessionId), ["user-dsh-session"]);
  const toggle = enabled => transport.managePlugin(workerId, {action:"provider_set",providerId:"acp",enabled});
  assert.equal((await toggle(false)).ok, true);
  await until(() => worker().runtime.providers[0].disabled && worker().plugins.length === 0);
  await stop();
  await until(() => !transport.online(workerId));
  child = start();
  await until(() => transport.online(workerId) && worker().runtime.providers[0].disabled);
  assert.equal(worker().plugins.length, 0);
  assert.equal((await select("dsh", true)).ok, false);
  assert.equal((await toggle(true)).ok, true);
  await until(() => transport.online(workerId) && worker().plugins.some(p=>p.id==="dsh"));
  const second = await run("ws-beta", first.bindingId);
  assert.equal(second.harnessSessionRef,first.harnessSessionRef);
  assert.match(JSON.stringify(requests.at(-1)),/ws-alpha/);
  assert.match(JSON.stringify(requests.at(-1)),/ws-beta/);
  assert.equal((await select("dsh", false)).ok,true);
  await until(() => worker().plugins.length===0);
});
