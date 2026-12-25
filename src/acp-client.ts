import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import path from "node:path";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type AgentCapabilities, type ClientContext,
  type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpDefinition } from "./acp-registry.js";

export interface AcpHandlers {
  readOnly?: boolean;
  update?(notification: SessionNotification): void;
  permission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  signal?: AbortSignal;
  activeSession?: string;
  log?(message: string): void;
  sanitizeSecrets?(text: string): string;
}

export async function bounded<T>(operation: Promise<T>, ms = 60_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("ACP request timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

const CLIENT_READ_LIMIT = 1 * 1024 * 1024;
const CLIENT_WRITE_LIMIT = 4 * 1024 * 1024;
const MAX_SCAN_FILE_BYTES = 16 * 1024 * 1024;
const TERMINAL_OUTPUT_LIMIT = 4 * 1024 * 1024;
const MAX_TERMINALS = 16;

function stripExtendedPrefix(p: string): string {
  return process.platform === "win32" && p.startsWith("\\\\?\\") ? p.slice(4) : p;
}

export function isWithinRoot(rootPath: string, targetPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export function normalizeWorkspacePath(p: string): string {
  const resolved = stripExtendedPrefix(path.resolve(p));
  let canonical = resolved;
  try {
    canonical = stripExtendedPrefix(realpathSync(resolved));
  } catch {
    // Path may no longer exist locally; compare resolved form.
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function sameWorkspacePath(a: string, b: string): boolean {
  const ra = stripExtendedPrefix(path.resolve(a));
  const rb = stripExtendedPrefix(path.resolve(b));
  const direct = process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  if (direct) return true;
  return normalizeWorkspacePath(ra) === normalizeWorkspacePath(rb);
}

function workspacePath(root: string, raw: string): string {
  const rootReal = realpathSync(root);
  const candidate = path.resolve(root, String(raw || ""));
  let mapped: string;
  if (isWithinRoot(root, candidate)) {
    mapped = path.join(rootReal, path.relative(root, candidate));
  } else if (isWithinRoot(rootReal, candidate)) {
    mapped = candidate;
  } else {
    throw new Error("ACP path is outside the workspace");
  }
  const rel = path.relative(rootReal, mapped);
  if (!rel) return rootReal;
  const parts = rel.split(path.sep).filter(Boolean);
  let current = rootReal;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(current, parts[i]);
    let st;
    try {
      st = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        current = path.join(current, ...parts.slice(i));
        if (!isWithinRoot(rootReal, current)) throw new Error("ACP path is outside the workspace");
        return current;
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = realpathSync(next);
      } catch {
        // Fail closed on dangling or looping symlinks inside the workspace.
        throw new Error("ACP path is outside the workspace");
      }
      if (!isWithinRoot(rootReal, resolved)) throw new Error("ACP path is outside the workspace");
      current = resolved;
    } else {
      current = next;
    }
  }
  return current;
}

function processDiagnostic(stderr: string): string {
  const text = stderr.toLowerCase();
  if (/unknown option|unrecognized option|invalid option|unexpected argument/.test(text)) return "CLI 不支持当前 ACP 启动参数";
  if (/unauthori[sz]ed|not logged in|login required|authentication|api[_ -]?key|(?:access|auth|bearer|oauth|refresh)[_ -]?token|missing token/.test(text)) return "CLI 需要先完成登录或认证";
  if (/module not found|cannot find module|no such file|command not found|not recognized/.test(text)) return "CLI 依赖或启动文件缺失";
  if (/(?:node|runtime|engine)\s+version[^\n]*(?:unsupported|requires|incompatible)|requires\s+node\s*>=?|unsupported\s+(?:node|runtime)/.test(text)) return "CLI 运行时版本不兼容";
  if (stderr.trim()) return "CLI 启动失败并输出了错误信息";
  return "CLI 未完成 ACP 握手";
}

function unwrapWindowsCmdShim(shimPath: string): string | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const match = /["']?%~?dp0%?\\?([^"'\r\n]+?\.(?:c|m)?js)["']?/i.exec(content);
  if (!match?.[1]) return null;
  const candidate = path.resolve(path.dirname(shimPath), match[1].replace(/\\/g, path.sep));
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function spawnSpec(command: string, args: string[], env: NodeJS.ProcessEnv) {
  if (/\.(?:cjs|mjs|js)$/i.test(command)) return { command: process.execPath, args: [command, ...args] };
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
    const unwrapped = unwrapWindowsCmdShim(command);
    if (unwrapped) return { command: process.execPath, args: [unwrapped, ...args] };
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    return { command: comSpec, args: ["/d", "/c", command, ...args] };
  }
  return { command, args };
}

function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // Fall through to plain kill below.
      }
    } else {
      try {
        process.kill(-proc.pid, signal);
        return;
      } catch {
        // The process group may already be gone.
      }
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Process already exited.
  }
}

type TerminalState = {
  child: ChildProcess;
  chunks: Buffer[];
  totalBytes: number;
  limit: number;
  truncated: boolean;
  killTimer?: NodeJS.Timeout;
  exitStatus?: { exitCode: number | null; signal: string | null };
  waiters: Array<(value: { exitCode: number | null; signal: string | null }) => void>;
};

function appendTerminalOutput(state: TerminalState, chunk: Buffer): void {
  if (chunk.length === 0) return;
  state.chunks.push(chunk);
  state.totalBytes += chunk.length;
  if (state.totalBytes <= state.limit) return;
  state.truncated = true;
  while (state.totalBytes > state.limit && state.chunks.length > 0) {
    const excess = state.totalBytes - state.limit;
    if (state.chunks[0].length <= excess) {
      state.totalBytes -= state.chunks[0].length;
      state.chunks.shift();
    } else {
      state.chunks[0] = state.chunks[0].subarray(excess);
      state.totalBytes -= excess;
    }
  }
}

function readTerminalOutput(state: TerminalState): string {
  let buf = state.chunks.length === 0
    ? Buffer.alloc(0)
    : (state.chunks.length === 1 ? state.chunks[0] : Buffer.concat(state.chunks, state.totalBytes));
  if (state.truncated) {
    // Advance past any split leading UTF-8 continuation bytes.
    let start = 0;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    if (start > 0) buf = buf.subarray(start);
  }
  return buf.toString("utf8");
}

function terminateTerminal(terminal: TerminalState, graceMs = 2000): void {
  if (terminal.exitStatus) return;
  killProcessTree(terminal.child, "SIGTERM");
  if (!terminal.killTimer) {
    terminal.killTimer = setTimeout(() => {
      if (!terminal.exitStatus) killProcessTree(terminal.child, "SIGKILL");
    }, graceMs);
    terminal.killTimer.unref();
  }
}

// A connection belongs to one query or one dispatch. Never share permission
// callbacks, in-flight sessions or workspace state between concurrent jobs.
export async function withAcp<T>(def: AcpDefinition, cwd: string, handlers: AcpHandlers,
  run: (agent: ClientContext, capabilities: AgentCapabilities) => Promise<T>): Promise<T> {
  const { signal } = handlers;
  const readOnly = handlers.readOnly !== false;
  signal?.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^SUPERAGENT_/i.test(key)));
  const invocation = spawnSpec(def.command, def.args, env);
  const child = spawn(invocation.command, invocation.args, {
    cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  let stderrText = "";
  let terminalSeq = 0;
  const terminals = new Map<string, TerminalState>();
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderrText = (stderrText + String(chunk)).slice(-8192);
    });
  }
  const root = path.resolve(cwd);
  const assertWritableSession = (sessionId: string) => {
    if (readOnly) throw RequestError.methodNotFound("ACP client capability disabled in read-only mode");
    if (!handlers.activeSession || sessionId !== handlers.activeSession) {
      throw RequestError.invalidParams(undefined, "ACP session mismatch");
    }
  };
  const readTextFile = ({ params }: { params: { sessionId: string; path: string; line?: number | null; limit?: number | null } }) => {
    assertWritableSession(params.sessionId);
    let file: string;
    try {
      file = workspacePath(root, params.path);
    } catch (err) {
      throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
    }
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw RequestError.invalidParams(undefined, "ACP path is not a regular file");
      const hasRange = params.line != null || params.limit != null;
      if (!hasRange) {
        if (stat.size > CLIENT_READ_LIMIT) throw RequestError.invalidParams(undefined, "ACP file exceeds the 1 MiB client limit");
        return { content: readFileSync(fd).toString("utf8") };
      }
      if (stat.size > MAX_SCAN_FILE_BYTES) throw RequestError.invalidParams(undefined, "ACP file exceeds the 16 MiB scan limit");
      const lines = readFileSync(fd).toString("utf8").split(/\r?\n/);
      const startLine = Math.max(0, Math.floor(params.line ?? 1) - 1);
      const count = params.limit == null ? undefined : Math.max(0, Math.floor(params.limit));
      const endLine = count === undefined ? lines.length : startLine + count;
      const content = lines.slice(startLine, endLine).join("\n");
      if (Buffer.byteLength(content, "utf8") > CLIENT_READ_LIMIT) {
        throw RequestError.invalidParams(undefined, "ACP file slice exceeds the 1 MiB client limit");
      }
      return { content };
    } finally {
      closeSync(fd);
    }
  };
  const writeTextFile = ({ params }: { params: { sessionId: string; path: string; content: string } }) => {
    assertWritableSession(params.sessionId);
    if (Buffer.byteLength(params.content, "utf8") > CLIENT_WRITE_LIMIT) {
      throw RequestError.invalidParams(undefined, "ACP file exceeds the 4 MiB write limit");
    }
    let file: string;
    try {
      file = workspacePath(root, params.path);
    } catch (err) {
      throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o666);
    try {
      writeFileSync(fd, params.content, "utf8");
    } finally {
      closeSync(fd);
    }
    return {};
  };
  const createTerminal = ({ params }: { params: { sessionId: string; command: string; args?: string[]; cwd?: string | null; env?: Array<{ name: string; value: string }>; outputByteLimit?: number | null } }) => {
    assertWritableSession(params.sessionId);
    if (terminals.size >= MAX_TERMINALS) throw RequestError.invalidParams(undefined, "ACP terminal limit reached");
    let workdir: string;
    try {
      workdir = workspacePath(root, params.cwd || root);
    } catch (err) {
      throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
    }
    const terminalId = `acp-${++terminalSeq}`;
    const limit = Math.max(1024, Math.min(Number(params.outputByteLimit) || 256 * 1024, TERMINAL_OUTPUT_LIMIT));
    const terminalEnv: NodeJS.ProcessEnv = Object.fromEntries([
      ...Object.entries(env),
      ...(params.env ?? []).filter(item => item?.name && !/^SUPERAGENT_/i.test(item.name)).map(item => [item.name, item.value]),
    ]);
    const terminalInvocation = spawnSpec(params.command, params.args ?? [], terminalEnv);
    const terminal: TerminalState = {
      child: spawn(terminalInvocation.command, terminalInvocation.args, {
        cwd: workdir,
        env: terminalEnv,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
      }),
      chunks: [],
      totalBytes: 0,
      limit,
      truncated: false,
      waiters: [],
    };
    terminals.set(terminalId, terminal);
    const settleExit = (status: { exitCode: number | null; signal: string | null }) => {
      if (terminal.exitStatus) return;
      if (terminal.killTimer) { clearTimeout(terminal.killTimer); terminal.killTimer = undefined; }
      terminal.exitStatus = status;
      for (const waiter of terminal.waiters.splice(0)) waiter(status);
    };
    const append = (chunk: Buffer | string) => appendTerminalOutput(terminal, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    terminal.child.stdout?.on("data", append);
    terminal.child.stderr?.on("data", append);
    terminal.child.once("error", error => {
      append(Buffer.from(`\n${error.message}\n`));
      settleExit({ exitCode: 1, signal: null });
    });
    terminal.child.once("close", (code, sig) => {
      settleExit({ exitCode: typeof code === "number" ? code : null, signal: sig || null });
    });
    return { terminalId };
  };
  const getTerminal = (sessionId: string, id: string) => {
    assertWritableSession(sessionId);
    const terminal = terminals.get(id);
    if (!terminal) throw new Error("ACP terminal not found");
    return terminal;
  };
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
  const connection = client({ name: "superagent-worker" })
    .onNotification(methods.client.session.update, ({ params }) => handlers.update?.(params))
    .onRequest(methods.client.session.requestPermission, ({ params }) =>
      handlers.permission?.(params) ?? { outcome: { outcome: "cancelled" as const } })
    .onRequest(methods.client.fs.readTextFile, readTextFile)
    .onRequest(methods.client.fs.writeTextFile, writeTextFile)
    .onRequest(methods.client.terminal.create, createTerminal)
    .onRequest(methods.client.terminal.output, ({ params }) => {
      const terminal = getTerminal(params.sessionId, params.terminalId);
      return { output: readTerminalOutput(terminal), truncated: terminal.truncated, exitStatus: terminal.exitStatus ?? null };
    })
    .onRequest(methods.client.terminal.waitForExit, async ({ params }) => {
      const terminal = getTerminal(params.sessionId, params.terminalId);
      if (terminal.exitStatus) return terminal.exitStatus;
      return await new Promise(resolve => terminal.waiters.push(resolve));
    })
    .onRequest(methods.client.terminal.kill, ({ params }) => {
      const terminal = getTerminal(params.sessionId, params.terminalId);
      terminateTerminal(terminal);
      return {};
    })
    .onRequest(methods.client.terminal.release, ({ params }) => {
      const terminal = getTerminal(params.sessionId, params.terminalId);
      terminateTerminal(terminal);
      for (const waiter of terminal.waiters.splice(0)) {
        waiter(terminal.exitStatus ?? { exitCode: null, signal: null });
      }
      terminals.delete(params.terminalId);
      return {};
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  child.on("error", error => connection.close(error));
  child.stdin.on("error", error => connection.close(error));
  const { agent } = connection;
  let grace: NodeJS.Timeout | undefined;
  const abort = () => {
    const sessionId = handlers.activeSession;
    if (!sessionId) return connection.close(new Error("ACP aborted"));
    void agent.notify("session/cancel", { sessionId }).catch(() => {});
    grace = setTimeout(() => connection.close(new Error("ACP cancelled")), 3000);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    let init;
    try {
      init = await bounded(agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: readOnly ? {} : { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "superagent-worker", version: "1" },
      }));
    } catch (error) {
      if (signal?.aborted) throw error;
      if (child.exitCode === null) {
        await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 50))]);
      }
      if (stderrText.trim()) {
        const clean = (handlers.sanitizeSecrets ? handlers.sanitizeSecrets(stderrText) : stderrText).trim().slice(-2048);
        handlers.log?.(`${def.id} initialize stderr: ${clean}`);
      }
      const detail = processDiagnostic(stderrText);
      throw new Error(`${error instanceof Error ? error.message : String(error)} (${detail})`);
    }
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("unsupported ACP protocol version");
    signal?.throwIfAborted();
    const caps = init.agentCapabilities ?? {};
    try {
      let result: T;
      try {
        result = await run(agent, caps);
      } catch (error) {
        if (typeof error === "object" && error && (error as { code?: unknown }).code === -32000) {
          throw new Error("ACP agent requires authentication before it can accept a session");
        }
        throw error;
      }
      signal?.throwIfAborted();
      return result;
    } finally {
      if (handlers.activeSession && caps.sessionCapabilities?.close && !signal?.aborted) {
        await bounded(agent.request("session/close", { sessionId: handlers.activeSession }), 2000).catch(() => {});
      }
    }
  } finally {
    clearTimeout(grace);
    signal?.removeEventListener("abort", abort);
    child.stdin.end();
    connection.close();
    for (const terminal of terminals.values()) terminateTerminal(terminal, 1000);
    terminals.clear();
    // Allow persistence to drain on EOF, then reap an unresponsive child tree.
    const terminate = setTimeout(() => killProcessTree(child, "SIGTERM"), 800);
    const force = setTimeout(() => {
      killProcessTree(child, "SIGKILL");
      // A helper process may still hold a copy of the agent's stdio/stderr.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }, 2000);
    await exited;
    clearTimeout(terminate);
    clearTimeout(force);
  }
}
