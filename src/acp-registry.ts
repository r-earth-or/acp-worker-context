import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { nameSchema, type ProviderHost } from "./contract.js";

const definition = z.strictObject({
  id: nameSchema,
  label: z.string().trim().min(1).max(64),
  command: z.string().min(1).max(4096).refine(value => path.isAbsolute(value) || nameSchema.safeParse(value).success),
  args: z.array(z.string().max(4096)).max(32),
});
export type AcpDefinition = z.infer<typeof definition>;

// Only worker-local definitions can specify an executable. Discovery never
// invokes a package manager or starts a process, even to check the version.
// Detected to recommend the dedicated plugin only. Never start these via ACP.
export const dedicated = [
  { id: "claude-code", label: "Claude Code", command: "claude" },
  { id: "agy", label: "Antigravity CLI", command: "agy" },
];
const reserved = new Set([
  // Codex is exclusively managed by its dedicated plugin, including discovery.
  "acp", "codex", "codex-acp", "claude-agent-acp", "claude-code-acp", "antigravity",
  ...dedicated.flatMap(agent => [agent.id, agent.command]),
]);
function isReserved(command: string): boolean {
  return reserved.has(path.basename(command).toLowerCase().replace(/\.(exe|cmd|bat|ps1|[cm]?js)$/, ""));
}

// Local configurations can also name an adapter through a package runner or Node.
function namesCodexAdapter(arg: string): boolean {
  return /(?:^|[/\\=])codex-acp(?:@[^/\\]+|\.[cm]?js)?$/i.test(arg) ||
    /(?:^|[/\\=])@openai[/\\]codex(?:@[^/\\]+)?$/i.test(arg);
}

function parseSemver(name: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(name);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareNvmVersionsDesc(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (va && vb) {
    if (va[0] !== vb[0]) return vb[0] - va[0];
    if (va[1] !== vb[1]) return vb[1] - va[1];
    if (va[2] !== vb[2]) return vb[2] - va[2];
  } else if (va) return -1;
  else if (vb) return 1;
  return b.localeCompare(a);
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Extra directories beyond PATH (host.locateBinary already searches PATH).
function executableCandidate(command: string): string[] {
  if (path.isAbsolute(command)) return [command];
  const names = process.platform === "win32" ? [command + ".exe", command + ".cmd", command + ".bat", command] : [command];
  const dirs = new Set<string>();
  const home = os.homedir();
  if (process.env.PNPM_HOME) dirs.add(process.env.PNPM_HOME);
  if (process.env.VOLTA_HOME) dirs.add(path.join(process.env.VOLTA_HOME, "bin"));
  if (process.env.NPM_CONFIG_PREFIX) dirs.add(path.join(process.env.NPM_CONFIG_PREFIX, "bin"));
  if (process.platform === "win32") {
    dirs.add(path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"));
    dirs.add(path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pnpm"));
  } else {
    dirs.add(path.join(home, ".local", "bin"));
    dirs.add(path.join(home, ".npm-global", "bin"));
    dirs.add("/usr/local/bin");
    dirs.add("/opt/homebrew/bin");
    const nvmDir = process.env.NVM_DIR || path.join(home, ".nvm");
    const nodeRoot = path.join(nvmDir, "versions", "node");
    try {
      for (const version of readdirSync(nodeRoot).sort(compareNvmVersionsDesc)) {
        dirs.add(path.join(nodeRoot, version, "bin"));
      }
    } catch { /* optional NVM installation */ }
  }
  return [...dirs].flatMap(dir => names.map(name => path.join(dir, name)));
}

function resolvePresetBinary(command: string, host: ProviderHost): string | null {
  const direct = host.locateBinary(command);
  if (direct) {
    return path.isAbsolute(direct) && isExecutableFile(direct) ? direct : null;
  }
  for (const candidate of executableCandidate(command)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const commandAliases: Record<string, string[]> = {
  workbuddy: ["cbc"],
  qoder: ["qodercli"],
  kimi: ["kimi-code"],
  "github-copilot-cli": ["github-copilot"],
  openclaw: ["moltbot", "clawdbot"],
};

const presets: AcpDefinition[] = [
  { id: "dsh", label: "DeepSeek Harness", command: "dsh", args: ["--profile", "acp"] },
  { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"] },
  { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"] },
  { id: "kimi", label: "Kimi CLI", command: "kimi", args: ["acp"] },
  { id: "qwen-code", label: "Qwen Code", command: "qwen", args: ["--acp"] },
  { id: "devin", label: "Devin", command: "devin", args: ["acp"] },
  { id: "grok-build", label: "Grok Build", command: "grok", args: ["agent", "stdio"] },
  { id: "workbuddy", label: "WorkBuddy", command: "codebuddy", args: ["--acp"] },
  { id: "cline", label: "Cline", command: "cline", args: ["--acp"] },
  { id: "github-copilot-cli", label: "GitHub Copilot", command: "copilot", args: ["--acp", "--stdio"] },
  { id: "qoder", label: "Qoder CLI", command: "qoder", args: ["--acp"] },
  { id: "goose", label: "Goose", command: "goose", args: ["acp"] },
  { id: "doubao", label: "Doubao CLI", command: "doubao", args: ["acp", "serve"] },
  { id: "junie", label: "Junie", command: "junie", args: ["--acp", "true"] },
  { id: "kilo", label: "Kilo", command: "kilo", args: ["acp"] },
  { id: "mistral-vibe", label: "Mistral Vibe", command: "vibe-acp", args: [] },
  { id: "pi", label: "Pi", command: "pi-acp", args: [] },
  { id: "minimax-code", label: "MiniMax Code", command: "mcode", args: ["acp"] },
  { id: "amp-acp", label: "Amp", command: "amp-acp", args: [] },
  { id: "hermes", label: "Hermes Agent", command: "hermes", args: ["acp"] },
  { id: "openclaw", label: "OpenClaw", command: "openclaw", args: ["acp"] },
  { id: "cursor", label: "Cursor", command: "cursor-agent", args: ["acp"] },
  { id: "kiro", label: "Kiro CLI", command: "kiro-cli", args: ["acp"] },
  { id: "muse-code", label: "Muse Code", command: "muse", args: ["acp"] },
  { id: "traecli", label: "TRAE CLI", command: "traecli", args: ["acp", "serve"] },
];

const MAX_CUSTOM_AGENTS = 32;

function loadCatalog(host: ProviderHost): { entries: Map<string, AcpDefinition>; customIds: Set<string> } {
  const entries = new Map(presets.map(item => [item.id, item]));
  const customIds = new Set<string>();
  const file = path.join(host.stateDir, "acp-agents.json");
  if (!existsSync(file)) return { entries, customIds };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    host.log?.(`ignoring unreadable acp-agents.json: ${error instanceof Error ? error.message : String(error)}`);
    return { entries, customIds };
  }
  if (!Array.isArray(raw)) {
    host.log?.("ignoring acp-agents.json: expected a JSON array");
    return { entries, customIds };
  }
  if (raw.length > MAX_CUSTOM_AGENTS) {
    host.log?.(`acp-agents.json has ${raw.length} entries; only the first ${MAX_CUSTOM_AGENTS} will be read`);
  }
  for (const [index, entry] of raw.slice(0, MAX_CUSTOM_AGENTS).entries()) {
    const parsed = definition.safeParse(entry);
    if (!parsed.success) {
      host.log?.(`ignoring invalid acp-agents.json entry #${index + 1}: ${parsed.error.issues[0]?.message ?? "validation failed"}`);
      continue;
    }
    const item = parsed.data;
    if (isReserved(item.id) || isReserved(item.command) || item.args.some(namesCodexAdapter)) {
      host.log?.(`ignoring reserved acp-agents.json entry "${item.id}" (${item.command})`);
      continue;
    }
    entries.set(item.id, item);
    customIds.add(item.id);
  }
  return { entries, customIds };
}

function resolveEntry(item: AcpDefinition, isCustom: boolean, host: ProviderHost): AcpDefinition | null {
  if (isReserved(item.id) || isReserved(item.command)) return null;
  const aliases = isCustom ? [] : (commandAliases[item.id] ?? []);
  const command = [item.command, ...aliases]
    .map(candidate => resolvePresetBinary(candidate, host))
    .find(Boolean) ?? null;
  if (!command || isReserved(command)) return null;
  try {
    if (isReserved(realpathSync(command))) return null;
  } catch { return null; }
  return { ...item, command };
}

export function discoverAcp(host: ProviderHost): AcpDefinition[] {
  const { entries, customIds } = loadCatalog(host);
  const found: AcpDefinition[] = [];
  for (const item of entries.values()) {
    const resolved = resolveEntry(item, customIds.has(item.id), host);
    if (resolved) found.push(resolved);
  }
  return found;
}

export function resolveAcpAgent(host: ProviderHost, id: string): AcpDefinition | null {
  const { entries, customIds } = loadCatalog(host);
  const item = entries.get(id);
  if (!item) return null;
  return resolveEntry(item, customIds.has(id), host);
}
