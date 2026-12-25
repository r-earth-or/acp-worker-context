import { agentAppearance, providerAppearance } from "./appearance.js";
import { createAcpPlugin } from "./acp-plugin.js";
import { dedicated, discoverAcp, resolveAcpAgent } from "./acp-registry.js";
import type { ProviderHost } from "./contract.js";

export function createWorkerProvider(host: ProviderHost) {
  if (host.apiVersion !== 1) throw new Error("unsupported provider API");
  return {
    appearance: providerAppearance,
    discover() {
      return [
        ...dedicated.filter(item => host.locateBinary(item.command)).map(({ id, label }) => ({ id, label })),
        ...discoverAcp(host).map(({ id, label }) => ({ id, label, appearance: agentAppearance(id) })),
      ];
    },
    async open(id: string) {
      const definition = resolveAcpAgent(host, id);
      if (!definition) throw new Error("ACP agent unavailable: " + id);
      return createAcpPlugin(definition, host);
    },
  };
}
