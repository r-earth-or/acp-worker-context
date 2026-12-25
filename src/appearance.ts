import deepseek from "./icons/deepseek-color.svg";
import opencode from "./icons/opencode.svg";
import gemini from "./icons/gemini-color.svg";
import kimi from "./icons/kimi-color.svg";
import qwen from "./icons/qwen-color.svg";
import devin from "./icons/devin-color.svg";
import grok from "./icons/grok.svg";
import workbuddy from "./icons/workbuddy-color.svg";
import cline from "./icons/cline.svg";
import copilot from "./icons/copilot-color.svg";
import qoder from "./icons/qoder-color.svg";
import goose from "./icons/goose.svg";
import doubao from "./icons/doubao-color.svg";
import junie from "./icons/junie-color.svg";
import kilocode from "./icons/kilocode.svg";
import mistral from "./icons/mistral-color.svg";
import pi from "./icons/pi.svg";
import minimax from "./icons/minimax-color.svg";
import amp from "./icons/amp-color.svg";
import hermes from "./icons/hermesagent.svg";
import openclaw from "./icons/openclaw-color.svg";
import cursor from "./icons/cursor.svg";
import kiro from "./icons/kiro-color.svg";
import muse from "./icons/muse-color.svg";
import trae from "./icons/trae-color.svg";

export const MAX_ICON_CHARS = 8192;

function mark(color: string, svg: string) {
  // Standalone <img> elements don't inherit the surrounding text color.
  // Only strip sizing/style attributes from the root <svg> tag so inner
  // elements like <rect>, <mask>, and <filter> keep their dimensions.
  const compact = svg
    .replace(/<title>[^<]*<\/title>/g, "")
    .replace(/<svg\b[^>]*>/, tag => tag.replace(/\s+(?:style|width|height)="[^"]*"/g, ""))
    .replace(/>\s+</g, "><")
    .replace(/\s{2,}/g, " ")
    .trim();
  const data = Buffer.from(compact.replaceAll("currentColor", color)).toString("base64");
  return { color, icon: "data:image/svg+xml;base64," + data };
}

function fallbackAppearance(id: string) {
  const colors = ["#6963DC", "#207DCA", "#B2558A", "#168475", "#BC602E"];
  const hash = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const initial = id.charAt(0).toUpperCase().replace(/[^A-Z0-9]/, "A");
  return mark(colors[hash % colors.length], `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <rect width="24" height="24" rx="6" fill="currentColor"/>
    <text x="12" y="18" fill="white" text-anchor="middle" font-family="sans-serif" font-size="16" font-weight="bold">${initial}</text>
  </svg>`);
}

export const providerAppearance = mark("#0DA99A", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
  <path d="m10 6 3-3a5.65 5.65 0 0 1 8 8l-3 3M14 18l-3 3a5.65 5.65 0 0 1-8-8l3-3M8 16l8-8"/>
</svg>`);

const presetMarks = new Map([
  ["dsh", mark("#4D6BFE", deepseek)],
  ["opencode", mark("#8888A2", opencode)],
  ["gemini", mark("#4285F4", gemini)],
  ["kimi", mark("#1783FF", kimi)],
  ["qwen-code", mark("#675CFF", qwen)],
  ["devin", mark("#3969CA", devin)],
  ["grok-build", mark("#6B7280", grok)],
  ["workbuddy", mark("#5B5CE2", workbuddy)],
  ["cline", mark("#5C5CFF", cline)],
  ["github-copilot-cli", mark("#24292F", copilot)],
  ["qoder", mark("#5B5CE2", qoder)],
  ["goose", mark("#E86A33", goose)],
  ["doubao", mark("#3370FF", doubao)],
  ["junie", mark("#087CFA", junie)],
  ["kilo", mark("#2D7FF9", kilocode)],
  ["mistral-vibe", mark("#F7D046", mistral)],
  ["pi", mark("#5E5CE6", pi)],
  ["minimax-code", mark("#6C5CE7", minimax)],
  ["amp-acp", mark("#FF6B35", amp)],
  ["hermes", mark("#E07A5F", hermes)],
  ["openclaw", mark("#FF6B35", openclaw)],
  ["cursor", mark("#111111", cursor)],
  ["kiro", mark("#FF9900", kiro)],
  ["muse-code", mark("#7B61FF", muse)],
  ["traecli", mark("#6C5CE7", trae)],
]);

export function agentAppearance(id: string) {
  const preset = presetMarks.get(id);
  if (preset && preset.icon.length <= MAX_ICON_CHARS) return preset;
  return fallbackAppearance(id);
}
