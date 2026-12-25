import { z } from "zod";

export const nameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const nativeSessionIdSchema = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$/);

export interface ProviderHost {
  apiVersion: number;
  stateDir: string;
  workspace: string;
  sessionBriefs: boolean;
  locateBinary(command: string): string | null;
  sanitizeSecrets(text: string): string;
  log?(message: string): void;
}

export function unwrapCenterPrompt(text: string): string {
  if (!text.startsWith("{")) return text;
  try {
    const prompt = JSON.parse(text) as { source?: unknown; brief?: unknown; goal?: unknown };
    if (prompt?.source === "center" && prompt.brief && typeof prompt.goal === "string") return prompt.goal;
  } catch { /* a normal user message */ }
  return text;
}

export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export interface WorkerRunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  goal: string;
  harnessSessionRef: string;
  reportCommand: string;
  brief: { operation: string; scope: string; completion: string; evidence: string; planFirst?: true };
  signal: AbortSignal;
  detachSignal?: AbortSignal;
  onNativeStarted(id: string): void;
  onProgress?(entry: { kind: "commentary" | "tools" | "status"; text: string }): void;
  onActivity?(kind: "event" | "message" | "tool" | "result"): void;
  onActiveTool?(tool: string | null): void;
  registerSteer?(handler: (message: string) => Promise<void>): void;
  askCenter?(request: { kind: "question"; text: string; options: string[] }): Promise<{ text: string } | null>;
}

export interface PluginRunOutcome {
  summary: string;
  report?: { kind: "question" | "blocked"; text: string };
}
