import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";

await build({
  entryPoints: ["src/worker-plugin.ts"], outfile: "dist/worker-plugin.js",
  bundle: true, platform: "node", target: "node24", format: "esm",
  loader: { ".svg": "text" },
});
const licenses = ["@agentclientprotocol/sdk/LICENSE", "zod/LICENSE"];
writeFileSync("dist/THIRD_PARTY_LICENSES.txt", licenses.map(file =>
  file + "\n\n" + readFileSync("node_modules/" + file, "utf8")).join("\n\n"));
