import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const [, , mode, log] = process.argv;
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "ses_fixture-1";
const update = (item, id = sessionId) => send({ method: "session/update", params: { sessionId: id, update: item } });
const message = (text, id, sessionUpdate = "agent_message_chunk") => update({ sessionUpdate, content: { type: "text", text } }, id);

let turn;
let pendingTestReq;
let currentModeState = {};

if (mode === "init-stderr-token") {
  process.stderr.write("SyntaxError: Unexpected token '}'\n");
  process.exit(1);
}
if (mode === "init-stderr-large") {
  process.stderr.write("X".repeat(12000) + "\nunknown option --acp\n");
  process.exit(1);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  const reply = value => send({ id, result: value });
  appendFileSync(log, (method || "answer") + "\n");

  if (method === "initialize") {
    if (Object.keys(process.env).some(name => name.startsWith("SUPERAGENT_"))) process.exit(2);
    currentModeState.clientCapabilities = params?.clientCapabilities ?? {};
    reply({
      protocolVersion: 1,
      agentCapabilities: mode === "basic" ? {} : {
        loadSession: mode !== "dsh",
        sessionCapabilities: { list: {}, close: {}, ...(mode === "load" ? {} : { resume: {} }) },
      },
    });
  } else if (method === "session/list") {
    if (mode === "readonly-probe") {
      send({ method: "fs/write_text_file", id: 701, params: { sessionId, path: "should-fail.txt", content: "bad" } });
      send({ method: "terminal/create", id: 702, params: { sessionId, command: process.execPath, args: ["-e", ""] } });
      pendingTestReq = { listId: id, replies: {} };
    } else if (mode === "discover-workspaces") {
      const candidates = JSON.parse(process.env.ACP_TEST_DISCOVER_LIST || "[]");
      reply({ sessions: candidates.map((cwd, i) => ({ sessionId: `ses_disc-${i}`, cwd })) });
    } else {
      reply(params.cursor ? {
        sessions: [{ sessionId, cwd: process.cwd(), ...(mode === "dsh" ? {} : { title: "project title" }) }],
      } : {
        sessions: [{ sessionId: "other", cwd: process.cwd() + "/other" }],
        nextCursor: "next",
      });
    }
  } else if (method === "session/new") {
    reply({ sessionId });
  } else if (method === "session/close") {
    reply({});
  } else if (method === "session/load") {
    if (mode === "replay-big") {
      const centerPrompt = JSON.stringify({ source: "center", brief: { operation: "execute" }, goal: "original-goal" });
      message(centerPrompt, sessionId, "user_message_chunk");
      message("A".repeat(2_500_000));
      message("B".repeat(2_000_000) + "-TAIL-END");
      reply({});
    } else {
      const centerPrompt = mode === "load"
        ? JSON.stringify({ source: "center", brief: { operation: "execute" }, goal: "old question" })
        : "old question";
      message(centerPrompt, sessionId, "user_message_chunk");
      message("history-token");
      message("foreign", "not-this-session");
      reply({});
    }
  } else if (method === "session/resume") {
    if (mode === "lost") send({ id, error: { code: -32002, message: "missing session" } });
    else if (mode === "mismatch") reply({ sessionId: "other" });
    else reply({});
  } else if (method === "session/prompt") {
    turn = id;
    if (params.prompt[0].text === "corrected") {
      if (mode === "permission-steer-race") {
        update({ sessionUpdate: "tool_call", toolCallId: "t4", title: "turn2-tool", status: "pending" });
        pendingTestReq = { wait902Turn: id };
      } else {
        message("new answer");
        reply({ stopReason: "end_turn" });
      }
    } else if (mode === "hold") {
      update({ sessionUpdate: "tool_call", toolCallId: "tool", title: "started", status: "pending" });
    } else if (mode === "permission") {
      update({ sessionUpdate: "tool_call", toolCallId: "tool", title: "Read README", status: "pending" });
      send({
        method: "session/request_permission", id: 900,
        params: {
          sessionId, toolCall: { toolCallId: "tool" }, options: [
            { optionId: "always", name: "Always", kind: "allow_always" },
            { optionId: "allow", name: "Once", kind: "allow_once" },
            { optionId: "deny", name: "No", kind: "reject_once" },
          ],
        },
      });
    } else if (mode === "permission-no-title") {
      send({
        method: "session/request_permission", id: 901,
        params: {
          sessionId, toolCall: { toolCallId: "t2", kind: "execute", rawInput: { cmd: "ls" } }, options: [
            { optionId: "allow", name: "Once", kind: "allow_once" },
            { optionId: "deny", name: "No", kind: "reject_once" },
          ],
        },
      });
    } else if (mode === "permission-steer-race") {
      update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "slow-tool", status: "pending" });
      send({
        method: "session/request_permission", id: 902,
        params: {
          sessionId, toolCall: { toolCallId: "t3", title: "slow-tool" }, options: [
            { optionId: "allow", name: "Once", kind: "allow_once" },
            { optionId: "deny", name: "No", kind: "reject_once" },
          ],
        },
      });
    } else if (mode === "tool-update-after-text") {
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "search", status: "in_progress" });
      message("final answer preserved");
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      reply({ stopReason: "end_turn" });
    } else if (mode === "question") {
      message('```json\n{"kind":"question","text":"which file?"}\n```');
      reply({ stopReason: "end_turn" });
    } else if (mode === "json-extra-keys") {
      message('{"kind":"blocked","text":"not a report","extra":1}');
      reply({ stopReason: "end_turn" });
    } else if (mode === "max-tokens") {
      message("partial output");
      reply({ stopReason: "max_tokens" });
    } else if (mode === "grandchild-stderr") {
      const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], {
        detached: true,
        stdio: ["ignore", "ignore", 2],
      });
      child.unref();
      appendFileSync(log, `grandchild:${child.pid}\n`);
      message("spawned");
      reply({ stopReason: "end_turn" });
    } else if (mode === "fs-security") {
      send({ method: "fs/write_text_file", id: 801, params: { sessionId, path: "dangling-link", content: "escape" } });
      send({ method: "fs/write_text_file", id: 802, params: { sessionId, path: "..env", content: "allowed-dotdot" } });
      send({ method: "fs/read_text_file", id: 803, params: { sessionId, path: "multiline.txt", line: 2, limit: 2 } });
      send({ method: "fs/read_text_file", id: 804, params: { sessionId, path: "oversize.txt" } });
      send({ method: "fs/write_text_file", id: 805, params: { sessionId, path: "huge.txt", content: "z".repeat(4 * 1024 * 1024 + 10) } });
      pendingTestReq = { turnId: id, replies: {} };
    } else if (mode === "terminal-tests") {
      send({
        method: "terminal/create", id: 810,
        params: {
          sessionId,
          command: process.execPath,
          args: ["-e", 'process.stdout.write("前".repeat(600) + "尾")'],
          outputByteLimit: 1024,
        },
      });
      send({
        method: "terminal/create", id: 811,
        params: { sessionId, command: "/nonexistent-binary-acp-test-xyz", args: [] },
      });
      pendingTestReq = { turnId: id, replies: {}, terminals: {} };
    } else {
      message("foreign", "wrong");
      message("hidden", sessionId, "agent_thought_chunk");
      message("ok");
      reply({ stopReason: "end_turn" });
    }
  } else if (method === "session/cancel") {
    send({ id: turn, result: { stopReason: "cancelled" } });
  } else if (id === 900 || id === 901) {
    message(result.outcome.optionId ?? result.outcome.outcome);
    send({ id: turn, result: { stopReason: "end_turn" } });
  } else if (id === 902) {
    appendFileSync(log, `perm902:${result.outcome.outcome}:${result.outcome.optionId ?? ""}\n`);
    if (pendingTestReq?.wait902Turn) {
      message("new answer");
      send({ id: pendingTestReq.wait902Turn, result: { stopReason: "end_turn" } });
    }
  } else if (id === 701 || id === 702) {
    pendingTestReq.replies[id] = error ? `err:${error.message}` : "ok";
    if (Object.keys(pendingTestReq.replies).length === 2) {
      appendFileSync(log, `readonly:${JSON.stringify(pendingTestReq.replies)}\n`);
      send({ id: pendingTestReq.listId, result: { sessions: [{ sessionId, cwd: process.cwd() }] } });
    }
  } else if (id >= 801 && id <= 805) {
    pendingTestReq.replies[id] = error ? { error: error.message } : { result };
    if (Object.keys(pendingTestReq.replies).length === 5) {
      message(JSON.stringify(pendingTestReq.replies));
      send({ id: pendingTestReq.turnId, result: { stopReason: "end_turn" } });
    }
  } else if (id === 810 || id === 811) {
    pendingTestReq.terminals[id] = result.terminalId;
    send({ method: "terminal/wait_for_exit", id: id + 10, params: { sessionId, terminalId: result.terminalId } });
  } else if (id === 820 || id === 821) {
    const tid = pendingTestReq.terminals[id - 10];
    send({ method: "terminal/output", id: id + 10, params: { sessionId, terminalId: tid } });
  } else if (id === 830 || id === 831) {
    pendingTestReq.replies[id - 20] = result;
    if (Object.keys(pendingTestReq.replies).length === 2) {
      message(JSON.stringify(pendingTestReq.replies));
      send({ id: pendingTestReq.turnId, result: { stopReason: "end_turn" } });
    }
  } else {
    process.exit(3);
  }
}
