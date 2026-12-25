import { dshHistory } from "./dsh-history.js";
import { agentAppearance } from "./appearance.js";
import { realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentCapabilities, ClientContext, SessionInfo } from "@agentclientprotocol/sdk";
import { nativeSessionIdSchema, sliceUtf8Bytes, unwrapCenterPrompt, type PluginRunOutcome, type WorkerRunInput, type ProviderHost } from "./contract.js";
import { bounded, isWithinRoot, normalizeWorkspacePath, sameWorkspacePath, withAcp, type AcpHandlers } from "./acp-client.js";
import type { AcpDefinition } from "./acp-registry.js";

const CONTEXT_READ_MAX_BYTES = 64 * 1024;
const REPLAY_MAX_BYTES = 4 * 1024 * 1024;
const LIST_MAX_ROWS = 1024;
const LIST_CACHE_TTL_MS = 5000;
const DISCOVER_MAX_WORKSPACES = 64;
// The Codex plugin groups these sessions into one virtual project.
const CODEX_SCRATCH = /[/\\]Documents[/\\]Codex(?:[/\\]|$)/i;
const APPROVAL_PATTERN = /^(?:仅允许这一次|允许这一次|允许|同意|通过|确认|yes|y|allow|allow_once|ok)$/i;
const canResume = (caps: AgentCapabilities) => Boolean(caps.sessionCapabilities?.resume || caps.loadSession);

function isIgnoredDiscoveredWorkspace(resolved: string): boolean {
  if (path.parse(resolved).root === resolved) return true;
  const norm = normalizeWorkspacePath(resolved);
  const tmpRoots = new Set<string>(["/tmp", "/private/tmp", os.tmpdir()]);
  for (const key of ["TMPDIR", "TEMP", "TMP"]) {
    const value = process.env[key];
    if (value) tmpRoots.add(value);
  }
  for (const rawTmp of tmpRoots) {
    const tmpNorm = normalizeWorkspacePath(rawTmp);
    if (isWithinRoot(tmpNorm, norm)) return true;
  }
  const home = normalizeWorkspacePath(os.homedir());
  if (home && isWithinRoot(home, norm)) {
    const rel = path.relative(home, norm);
    const first = rel.split(path.sep)[0];
    if (first && first.startsWith(".")) return true;
  }
  return false;
}

function trimLeadingSurrogate(text: string): string {
  if (!text) return text;
  const code = text.charCodeAt(0);
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(1) : text;
}

function sliceTailChars(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : trimLeadingSurrogate(text.slice(-maxChars));
}

function sliceTailUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function parseStructuredReport(summary: string): { kind: "question" | "blocked"; text: string } | undefined {
  const trimmed = summary.trim();
  const unwrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed)?.[1]?.trim() ?? trimmed;
  if (!unwrapped.startsWith("{") || !unwrapped.endsWith("}")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const keys = Object.keys(parsed);
  const { kind, text } = parsed as { kind?: unknown; text?: unknown };
  if (keys.length === 2 && (kind === "question" || kind === "blocked") && typeof text === "string" && text.trim()) {
    return { kind, text: sliceUtf8Bytes(text.trim(), 4096) };
  }
  return undefined;
}

async function enumerate(agent: ClientContext, cwd?: string, maxRows = LIST_MAX_ROWS): Promise<{ rows: SessionInfo[]; truncated: boolean }> {
  const seen = new Set<string>();
  const rows: SessionInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await agent.request("session/list", { cwd, cursor });
    for (const row of page.sessions) {
      if (!nativeSessionIdSchema.safeParse(row.sessionId).success || !path.isAbsolute(row.cwd) ||
          row.additionalDirectories?.length || (cwd && !sameWorkspacePath(row.cwd, cwd))) continue;
      rows.push(row);
      if (rows.length >= maxRows) return { rows, truncated: true };
    }
    cursor = page.nextCursor ?? undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (seen.size < 64);
  return { rows, truncated: Boolean(cursor) };
}

async function resume(agent: ClientContext, caps: AgentCapabilities, cwd: string, sessionId: string, replay = false) {
  const params = { sessionId, cwd, mcpServers: [] };
  if (!canResume(caps) || (replay && !caps.loadSession)) throw new Error("ACP session restore unavailable");
  const response = !replay && caps.sessionCapabilities?.resume
    ? await agent.request("session/resume", params)
    : await agent.request("session/load", params);
  // Standard v1 resumes need not echo the ID. Never accept a replacement.
  if (response && typeof response === "object" && "sessionId" in response && response.sessionId !== sessionId) throw new Error("ACP session ID mismatch");
}

function excerpt(workspace: string, sessionId: string, text: string,
  options: {offsetBytes?: number; limitBytes?: number; tail?: boolean}, sourceFormat: string) {
  const data = Buffer.from(text);
  const limit = Math.max(1, Math.min(Math.floor(options.limitBytes ?? CONTEXT_READ_MAX_BYTES), CONTEXT_READ_MAX_BYTES));
  const rawOffset = Math.max(0, Math.floor(options.offsetBytes ?? 0));
  let start = options.tail ? Math.max(0, data.length - limit) : Math.min(rawOffset, data.length);
  let end = Math.min(start + limit, data.length);
  while (start < end && (data[start] & 192) === 128) start++;
  while (end > start && end < data.length && (data[end] & 192) === 128) end--;
  // Ensure forward progress when limitBytes is smaller than a single UTF-8 character.
  if (end === start && start < data.length) {
    end = start + 1;
    while (end < data.length && (data[end] & 192) === 128) end++;
  }
  return {
    workspace, sessionId, excerpt: data.toString("utf8", start, end), offsetBytes: start, nextOffsetBytes: end,
    totalBytes: data.length, servedBytes: end - start, truncated: options.tail ? start > 0 : end < data.length,
    sourceFormat, offsetUnit: "bytes" as const, fetchedAt: new Date().toISOString(),
  };
}

function sessionProvider(def: AcpDefinition, caps: AgentCapabilities, host: ProviderHost) {
  const { sanitizeSecrets, log } = host;
  type Snapshot = { promise: Promise<{ rows: SessionInfo[]; truncated: boolean }>; validUntil: number };
  // Share a short-lived metadata snapshot across burst queries (never transcript text).
  let dshSnapshot: Snapshot | undefined;
  const cwdCache = new Map<string, Snapshot>();
  function listRows(workspace: string, filter?: string) {
    return withAcp(def, workspace, { readOnly: true, log, sanitizeSecrets }, async (agent, current) => {
      if (!current.sessionCapabilities?.list) throw new Error("ACP session listing unavailable");
      return bounded(enumerate(agent, filter));
    });
  }
  const local = def.id === "dsh" ? dshHistory(sanitizeSecrets) : undefined;
  async function rowsFor(cwd: string): Promise<SessionInfo[]> {
    if (!local) {
      const existing = cwdCache.get(cwd);
      if (existing && (existing.validUntil === 0 || Date.now() <= existing.validUntil)) {
        return (await existing.promise).rows;
      }
      const entry: Snapshot = { promise: undefined!, validUntil: 0 };
      const pending = listRows(cwd, cwd).then(result => {
        if (cwdCache.get(cwd) === entry) entry.validUntil = Date.now() + LIST_CACHE_TTL_MS;
        return result;
      }).catch(err => {
        if (cwdCache.get(cwd) === entry) cwdCache.delete(cwd);
        throw err;
      });
      entry.promise = pending;
      cwdCache.set(cwd, entry);
      return (await pending).rows;
    }
    if (!dshSnapshot || (dshSnapshot.validUntil !== 0 && Date.now() > dshSnapshot.validUntil)) {
      const entry: Snapshot = { promise: undefined!, validUntil: 0 };
      const pending = listRows(cwd).then(result => {
        if (dshSnapshot === entry) entry.validUntil = Date.now() + LIST_CACHE_TTL_MS;
        return result;
      }).catch(err => {
        if (dshSnapshot === entry) dshSnapshot = undefined;
        throw err;
      });
      entry.promise = pending;
      dshSnapshot = entry;
    }
    const result = await dshSnapshot.promise;
    if (result.truncated) {
      return (await listRows(cwd, cwd)).rows;
    }
    return result.rows.filter(row => sameWorkspacePath(row.cwd, cwd));
  }
  return {
    invalidate() {
      dshSnapshot = undefined;
      cwdCache.clear();
    },
    async listAll(): Promise<SessionInfo[]> {
      if (!caps.sessionCapabilities?.list) return [];
      if (!local) {
        return (await listRows(host.workspace)).rows;
      }
      if (!dshSnapshot || (dshSnapshot.validUntil !== 0 && Date.now() > dshSnapshot.validUntil)) {
        const entry: Snapshot = { promise: undefined!, validUntil: 0 };
        const pending = listRows(host.workspace).then(result => {
          if (dshSnapshot === entry) entry.validUntil = Date.now() + LIST_CACHE_TTL_MS;
          return result;
        }).catch(err => {
          if (dshSnapshot === entry) dshSnapshot = undefined;
          throw err;
        });
        entry.promise = pending;
        dshSnapshot = entry;
      }
      return (await dshSnapshot.promise).rows;
    },
    async list(workspace: string) {
      if (!caps.sessionCapabilities?.list) return [];
      const cwd = await realpath(workspace);
      const rows = await rowsFor(cwd);
      const entries = [];
      // Process cold logs one at a time to limit decompression memory.
      for (const row of rows) {
        const meta = await local?.metadata(cwd, row.sessionId);
        if (meta?.initializedOnly) continue;
        entries.push({
          sessionId: row.sessionId, title: row.title?.trim() || meta?.title || "会话 " + row.sessionId,
          sizeBytes: meta?.sizeBytes ?? 0, updatedAt: row.updatedAt || meta?.updatedAt || "unknown",
          resumable: canResume(caps),
        });
      }
      return entries;
    },
    ...((caps.loadSession || local) && caps.sessionCapabilities?.list && {
      async read(workspace: string, sessionId: string, options: {offsetBytes?: number; limitBytes?: number; tail?: boolean} = {}) {
        const cwd = await realpath(workspace);
        if (local && !caps.loadSession) {
          if (!(await rowsFor(cwd)).some(row => row.sessionId === sessionId)) {
            throw new Error("ACP session not found in this workspace");
          }
          const text = await local.read(cwd, sessionId);
          return excerpt(workspace, sessionId, sanitizeSecrets(text), options, "dsh-jsonl");
        }
        const tailMode = Boolean(options.tail);
        const lines: string[] = [];
        let linesBytes = 0;
        let currentRole: "user_message_chunk" | "agent_message_chunk" | "" = "";
        let currentText = "";
        let overflow = false;
        const flushCurrent = () => {
          if (!currentRole || overflow) return;
          const content = currentRole === "user_message_chunk" ? unwrapCenterPrompt(currentText) : currentText;
          let line = (currentRole === "user_message_chunk" ? "[user] " : "[assistant] ") + content;
          let byteLen = Buffer.byteLength(line, "utf8");
          if (tailMode) {
            if (byteLen > REPLAY_MAX_BYTES) {
              line = sliceTailUtf8Bytes(line, REPLAY_MAX_BYTES);
              byteLen = Buffer.byteLength(line, "utf8");
              lines.length = 0;
              linesBytes = 0;
            }
            lines.push(line);
            linesBytes += byteLen + (lines.length > 1 ? 1 : 0);
            while (linesBytes > REPLAY_MAX_BYTES && lines.length > 1) {
              const removed = lines.shift()!;
              linesBytes -= Buffer.byteLength(removed, "utf8") + 1;
            }
          } else {
            lines.push(line);
            linesBytes += byteLen + (lines.length > 1 ? 1 : 0);
            if (linesBytes > REPLAY_MAX_BYTES) overflow = true;
          }
          currentRole = "";
          currentText = "";
        };
        const handlers: AcpHandlers = {
          readOnly: true,
          log,
          sanitizeSecrets,
          update: event => {
            if (event.sessionId !== sessionId || !handlers.activeSession || overflow) return;
            const item = event.update;
            if ((item.sessionUpdate === "user_message_chunk" || item.sessionUpdate === "agent_message_chunk") &&
                item.content.type === "text") {
              if (currentRole !== item.sessionUpdate) {
                flushCurrent();
                currentRole = item.sessionUpdate;
              }
              currentText += item.content.text;
              if (tailMode) {
                if (currentText.length > REPLAY_MAX_BYTES) {
                  currentText = sliceTailChars(currentText, REPLAY_MAX_BYTES);
                }
              } else if (linesBytes + Buffer.byteLength(currentText, "utf8") > REPLAY_MAX_BYTES) {
                overflow = true;
              }
            }
          },
        };
        await withAcp(def, cwd, handlers, async (agent, current) => {
          if (!current.sessionCapabilities?.list ||
              !(await bounded(enumerate(agent, cwd))).rows.some(row => row.sessionId === sessionId)) {
            throw new Error("ACP session not found in this workspace");
          }
          handlers.activeSession = sessionId;
          await bounded(resume(agent, current, cwd, sessionId, true));
        });
        flushCurrent();
        if (overflow) throw new Error("ACP session replay exceeds 4 MiB of text");
        return excerpt(workspace, sessionId, sanitizeSecrets(lines.join("\n")), options, "acp-replay");
      },
    }),
  };
}

function taskPrompt(input: WorkerRunInput, briefs: boolean): string {
  return JSON.stringify({
    source: "center", taskId: input.taskId, goal: input.goal, brief: input.brief,
    instructions: '执行目标并提供结果和验证依据。需要追问时只输出 {"kind":"question","text":"具体问题"}，无法继续时只输出 {"kind":"blocked","text":"阻塞原因"}。不要输出凭据。',
    ...(briefs && { afterwards: '后续用户直接在此会话对话时，每轮结束用 ' + input.reportCommand +
      " new-id 获取 UUID，再用 " + input.reportCommand +
      " <UUID> session_brief --text '<简报>' 同步本轮进展。不要包含凭据。中心派工时不要发送简报。" }),
  });
}

async function runTurn(def: AcpDefinition, action: "start" | "resume", input: WorkerRunInput, host: ProviderHost) {
  const { sanitizeSecrets, sessionBriefs: briefs, log } = host;
  if (input.brief.planFirst) throw new Error("ACP cannot enforce plan approval");
  const signal = input.detachSignal ? AbortSignal.any([input.signal, input.detachSignal]) : input.signal;
  const cwd = await realpath(input.workspace);
  const tools = new Map<string, string>();
  const steers: string[] = [];
  let segmentText = "";
  let lastNonEmptyText = "";
  let active = false;
  let prompting = false;
  let currentTurn = 0;
  const handlers: AcpHandlers = {
    readOnly: false,
    signal,
    log,
    sanitizeSecrets,
    update({ sessionId, update }) {
      if (!prompting || sessionId !== handlers.activeSession) return;
      input.onActivity?.("event");
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        segmentText = sliceTailChars(segmentText + update.content.text, 65_536);
        input.onActivity?.("message");
      } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        input.onActivity?.("tool");
        if (update.sessionUpdate === "tool_call" && segmentText.trim()) {
          lastNonEmptyText = segmentText;
          input.onProgress?.({ kind: "commentary", text: sliceTailChars(segmentText, 1800) });
          segmentText = "";
        }
        const id = update.toolCallId;
        const title = update.title || tools.get(id) || "";
        if (update.status === "completed" || update.status === "failed") tools.delete(id);
        else tools.set(id, title);
        input.onActiveTool?.(tools.values().next().value ?? null);
        if (update.sessionUpdate === "tool_call") input.onProgress?.({ kind: "tools", text: title || "ACP tool" });
      }
    },
    async permission({ sessionId, toolCall, options }) {
      const cancelled = { outcome: { outcome: "cancelled" as const } };
      const myTurn = currentTurn;
      if (!prompting || sessionId !== handlers.activeSession || signal.aborted) return cancelled;
      const allow = options.find(o => o.kind === "allow_once");
      const deny = options.find(o => o.kind === "reject_once") ?? options.find(o => o.kind === "reject_always");
      const denyOrCancel = () => deny ? { outcome: { outcome: "selected" as const, optionId: deny.optionId } } : cancelled;
      if (!input.askCenter) return denyOrCancel();
      const title = toolCall.title?.trim() || tools.get(toolCall.toolCallId)?.trim() ||
        toolCall.name?.trim() || toolCall.kind?.trim() || (toolCall.rawInput !== undefined ? "ACP tool" : "");
      if (!allow || !title) return denyOrCancel();
      let rawInputText = "";
      if (toolCall.rawInput !== undefined) {
        try { rawInputText = JSON.stringify(toolCall.rawInput).slice(0, 4096); }
        catch { rawInputText = String(toolCall.rawInput).slice(0, 4096); }
      }
      const answer = await input.askCenter({
        kind: "question",
        text: "是否允许本次工具调用？\n" + title + (rawInputText ? "\n" + rawInputText : ""),
        options: ["仅允许这一次", "拒绝"],
      });
      if (signal.aborted || !prompting || currentTurn !== myTurn || answer === null) return cancelled;
      const approved = APPROVAL_PATTERN.test(answer.text.trim());
      return approved ? { outcome: { outcome: "selected", optionId: allow.optionId } } : denyOrCancel();
    },
  };
  return withAcp<PluginRunOutcome>(def, cwd, handlers, async (agent, caps) => {
    let sessionId: string;
    if (action === "start") {
      const opened = await bounded(agent.request("session/new", { cwd, mcpServers: [] }));
      sessionId = nativeSessionIdSchema.parse(opened.sessionId);
    } else {
      sessionId = nativeSessionIdSchema.parse(input.harnessSessionRef);
      await bounded(resume(agent, caps, cwd, sessionId));
    }
    handlers.activeSession = sessionId;
    input.onNativeStarted(sessionId);
    input.registerSteer?.(async message => {
      if (!active || signal.aborted) throw new Error("ACP turn is no longer active");
      steers.push(message);
      if (prompting && steers.length === 1) await agent.notify("session/cancel", { sessionId });
    });
    let prompt = taskPrompt(input, briefs);
    active = true;
    try {
      for (;;) {
        signal.throwIfAborted();
        currentTurn++;
        if (tools.size > 0) {
          tools.clear();
          input.onActiveTool?.(null);
        }
        segmentText = "";
        lastNonEmptyText = "";
        prompting = true;
        const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
        prompting = false;
        signal.throwIfAborted();
        if (steers.length && ["cancelled", "end_turn"].includes(result.stopReason)) {
          prompt = steers.splice(0).join("\n");
          continue;
        }
        const finalRaw = segmentText.trim() || lastNonEmptyText.trim();
        let outputText = finalRaw;
        if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
          if (!finalRaw) throw new Error("ACP stopped: " + result.stopReason);
          outputText = `${finalRaw}\n\n[ACP stopped: ${result.stopReason}]`;
        } else if (result.stopReason !== "end_turn") {
          throw new Error("ACP stopped: " + result.stopReason);
        }
        input.onActivity?.("result");
        const summary = sliceTailChars(sanitizeSecrets(outputText), 32_768);
        if (!summary) throw new Error("ACP returned no final message");
        const report = parseStructuredReport(summary);
        if (report) {
          return { summary, report };
        }
        return { summary };
      }
    } finally {
      active = false;
      prompting = false;
    }
  });
}

export async function createAcpPlugin(def: AcpDefinition, host: ProviderHost) {
  const caps = await withAcp(def, host.workspace, {
    readOnly: true,
    log: host.log,
    sanitizeSecrets: host.sanitizeSecrets,
  }, async (_, capabilities) => capabilities);
  const list = Boolean(caps.sessionCapabilities?.list);
  const sessions = sessionProvider(def, caps, host);
  return {
    id: def.id, harness: def.id, label: def.label, appearance: agentAppearance(def.id),
    capabilities: ["execute", "review", "test", ...(canResume(caps) ? ["resume", "reply"] : []),
      ...(list ? ["context", ...(sessions.read ? ["session_read"] : [])] : [])],
    sessions,
    async discoverWorkspaces() {
      if (!list) return [];
      const rows = await sessions.listAll();
      const sorted = [...rows].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
      const seen = new Set<string>();
      const found: string[] = [];
      for (const row of sorted) {
        if (!path.isAbsolute(row.cwd) || CODEX_SCRATCH.test(path.resolve(row.cwd))) continue;
        let resolved: string;
        try {
          resolved = realpathSync(row.cwd);
          if (!statSync(resolved).isDirectory()) continue;
        } catch {
          continue;
        }
        if (CODEX_SCRATCH.test(resolved) || isIgnoredDiscoveredWorkspace(resolved)) continue;
        const key = normalizeWorkspacePath(resolved);
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(resolved);
        if (found.length >= DISCOVER_MAX_WORKSPACES) break;
      }
      return found;
    },
    async run(action: "start" | "resume", input: WorkerRunInput) {
      try { return await runTurn(def, action, input, host); }
      finally { sessions.invalidate(); }
    },
    async close() { sessions.invalidate(); },
  };
}
