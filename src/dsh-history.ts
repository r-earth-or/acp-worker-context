import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { constants as zstd, zstdDecompress } from "node:zlib";
import { isWithinRoot, sameWorkspacePath } from "./acp-client.js";
import { nativeSessionIdSchema, unwrapCenterPrompt } from "./contract.js";

const decompress = promisify(zstdDecompress);
const maxLogBytes = 128 * 1024 * 1024;
const largeLineThreshold = 4096;
const quietTypes = new Set(["permission/preset", "sandbox/mode", "approval/policy"]);
const typePattern = /"type"\s*:\s*"([^"]+)"/;
const timePattern = /"time"\s*:\s*(\d+)/;

type Metadata = { title?: string; updatedAt?: string; sizeBytes: number; initializedOnly: boolean };
type Event = {
  type?: string;
  time?: number;
  data?: Message & { title?: string; message?: Message };
};
type Message = {
  role?: string;
  source?: { kind?: string };
  content?: Array<{ type?: string; text?: string }>;
};

// DSH's per-project directory is a *lossy* encoding of the path. Only use it
// to locate an ACP-listed session. Verify the original cwd and ID in the log.
function encodePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, ch => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
}

async function logFile(root: string, cwd: string, id: string) {
  nativeSessionIdSchema.parse(id);
  const slug = encodePart(cwd.replace(/[/\\:]+/g, "-")).replace(/^-+/, "") || "root";
  const rootReal = await realpath(root);
  const projectDir = path.join(rootReal, "--" + slug.slice(0, 251) + "--");
  const dir = path.join(projectDir, encodePart(id));
  if ((await lstat(projectDir)).isSymbolicLink() || (await lstat(dir)).isSymbolicLink()) {
    throw new Error("DSH session directory mismatch");
  }
  const dirReal = await realpath(dir);
  if (!isWithinRoot(rootReal, dirReal)) {
    throw new Error("DSH session directory mismatch");
  }
  // A migrated session keeps its older generations. Pick the newest generation,
  // preferring compressed (.zstd) over plain JSONL when both share a version.
  const logs = (await readdir(dirReal, { withFileTypes: true })).flatMap(entry => {
    const match = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/.exec(entry.name);
    return match ? [{ name: entry.name, version: Number(match[1] ?? 0), compressed: !!match[2], regular: entry.isFile() }] : [];
  }).sort((a, b) => (b.version - a.version) || (Number(b.compressed) - Number(a.compressed)));
  const latest = logs[0];
  if (!latest?.regular) {
    throw new Error("Unsupported DSH session file");
  }
  return { ...latest, file: path.join(dirReal, latest.name) };
}

function messageText(message: Message, role: "assistant" | "user") {
  if (message.role !== role || message.source?.kind !== (role === "user" ? "user" : "model") ||
      !Array.isArray(message.content)) return "";
  const text = message.content.flatMap(part => {
    if (part?.type === "text" && typeof part.text === "string") return [part.text];
    if (role === "user" && part?.type === "image") return ["[图片]"];
    if (role === "user" && part?.type === "file") return ["[文件]"];
    return [];
  }).join("\n").trim();
  return role === "user" ? unwrapCenterPrompt(text) : text;
}

function scan(data: Buffer, version: number, cwd: string, id: string, replay: boolean) {
  const first = data.indexOf(10);
  if (first < 0) throw new Error("Missing session header");
  const headerEnd = first > 0 && data[first - 1] === 13 ? first - 1 : first;
  const header = JSON.parse(data.toString("utf8", 0, headerEnd));
  if (header?.type !== "session" || header.version !== version || header.id !== id || header.origin === "subagent" ||
      typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) || !sameWorkspacePath(header.cwd, cwd)) {
    throw new Error("DSH session header mismatch");
  }
  let title = "";
  let firstUser = "";
  let updated = 0;
  let initializedOnly = true;
  const turns: string[] = [];
  // A concurrent writer may not have committed the last line yet.
  for (let start = first + 1, end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
    const lineEnd = end > start && data[end - 1] === 13 ? end - 1 : end;
    if (lineEnd === start) continue;
    const line = data.toString("utf8", start, lineEnd);
    if (!replay && lineEnd - start > largeLineThreshold &&
        !line.includes('"session/title"') && (firstUser || !line.includes('"user/message"'))) {
      const typeMatch = typePattern.exec(line);
      if (initializedOnly && !quietTypes.has(typeMatch?.[1] ?? "")) initializedOnly = false;
      const timeMatch = timePattern.exec(line);
      if (timeMatch) {
        const ts = Number(timeMatch[1]);
        if (ts > updated && ts <= 8.64e15) updated = ts;
      }
      continue;
    }
    let row: Event;
    try {
      row = JSON.parse(line) as Event;
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    if (initializedOnly && !quietTypes.has(row.type ?? "")) {
      initializedOnly = false;
    }
    if (typeof row.time === "number" && row.time > updated && row.time <= 8.64e15) updated = row.time;
    if (row.type === "session/title" && typeof row.data?.title === "string") {
      title = row.data.title.trim();
    } else if (row.type === "user/message" && row.data && (replay || !firstUser)) {
      const text = messageText(row.data, "user");
      if (text) {
        firstUser ||= text;
        if (replay) turns.push("[user] " + text);
      }
    } else if (replay && row.type === "assistant/message" && row.data?.message) {
      const text = messageText(row.data.message, "assistant");
      if (text) turns.push("[assistant] " + text);
    }
  }
  return { initializedOnly, title: title || firstUser, updatedAt: updated ? new Date(updated).toISOString() : undefined, text: turns.join("\n") };
}

export function dshHistory(sanitize: (text: string) => string) {
  const root = path.join(process.env.DSH_HOME || path.join(homedir(), ".dsh"), "sessions");
  const cache = new Map<string, { revision: string; metadata: Metadata }>();

  async function load(cwd: string, id: string, replay: boolean) {
    const log = await logFile(root, cwd, id);
    const handle = await open(log.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxLogBytes) throw new Error("Unsupported DSH session size");
      const revision = JSON.stringify([cwd, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
      const hit = cache.get(log.file);
      if (!replay && hit?.revision === revision) {
        cache.delete(log.file);
        cache.set(log.file, hit);
        return { metadata: hit.metadata, text: "" };
      }
      const raw = await handle.readFile();
      const data = log.compressed ? await decompress(raw, {
        maxOutputLength: maxLogBytes, params: { [zstd.ZSTD_d_windowLogMax]: 27 },
      }) : raw;
      const result = scan(data, log.version, cwd, id, replay);
      const metadata = {
        title: sanitize(result.title).replace(/\s+/g, " ").trim().slice(0, 256) || undefined,
        updatedAt: result.updatedAt, sizeBytes: stat.size, initializedOnly: result.initializedOnly,
      };
      cache.delete(log.file);
      if (cache.size >= 1024) cache.delete(cache.keys().next().value!);
      cache.set(log.file, { revision, metadata });
      return { metadata, text: result.text };
    } finally {
      await handle.close();
    }
  }
  return {
    async metadata(cwd: string, id: string) {
      try { return (await load(cwd, id, false)).metadata; }
      catch { return undefined; } // Keep other sessions available if one log is missing or corrupt.
    },
    async read(cwd: string, id: string) {
      try { return (await load(cwd, id, true)).text; }
      catch { throw new Error("无法读取该工作区的 DSH 会话记录，请检查本机日志是否完整或格式是否受支持。"); }
    },
  };
}
