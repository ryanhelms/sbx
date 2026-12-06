import { isAbsolute } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { isWithin } from '../files.js';
import { createRegistry } from '../providers/registry.js';
import { executableIdentity } from '../trust/identity.js';
import { readSettings } from '../wiring/settings.js';
import { promptAgent } from './acp.js';

/**
 * The agent port. A gateway takes one text prompt and returns the text an agent answered with.
 * It is optional and off by default. Only `detect --suggest` asks it, and only for facts at the
 * lowest tier.
 *
 * Rules every gateway keeps:
 * - The agent is handed text and nothing else: no path, no file access, no terminal, no tool.
 * - Its answer is data. The core checks it and decides what to keep.
 *
 * @typedef {object} AgentGateway
 * @property {string} type Such as 'acp'.
 * @property {boolean} contacts False for a gateway that never starts anything.
 * @property {(request: {command: string[], prompt: string, limits?: object, signal?: AbortSignal}) =>
 *   Promise<{text: string, stopReason: string, refused: object[]}>} ask
 */
export const agentGateways = createRegistry('agent gateway', ['ask']);

// The default: nothing is started and nothing is asked.
agentGateways.register({ type: 'none', contacts: false, ask: async () => ({ text: '', stopReason: 'none', refused: [] }) });
agentGateways.register({ type: 'acp', contacts: true, ask: promptAgent });

const fail = (code, message, location) => { throw new DiscoveryError(code, message, location); };

/**
 * The gateway bound by `ai.agent`. Only machine and private settings may set it, and both live
 * outside the checkout, so a repo can neither turn an agent on nor choose one. The program is an
 * absolute path outside the tree. It is never searched for, and it is hashed before each use.
 */
export async function agentBinding(root, machine) {
  const settings = await readSettings({ root, ...machine });
  const layer = [settings.private, settings.global].find((entry) => entry?.data.ai?.agent);
  if (!layer) return { gateway: agentGateways.get('none'), allow: [], settings: settings.paths.global };
  const { type, command, allow = [] } = layer.data.ai.agent;
  const at = (...keys) => layer.at('ai', 'agent', ...keys);
  const gateway = agentGateways.get(type, at('type'));
  if (!gateway.contacts) return { gateway, allow: [], settings: layer.file, location: at() };
  if (!command || !isAbsolute(command[0])) {
    fail('INVALID_SETTINGS', `An ${type} agent needs a \`command\` that starts with an absolute path.`,
      at(command ? 'command' : 'type'));
  }
  const outside = (path) => {
    if (isWithin(root, path)) {
      fail('AGENT_UNAVAILABLE', 'An agent program and its arguments must live outside the tree.', at('command'));
    }
  };
  const { path, sha256 } = await executableIdentity(command[0], 'AGENT_UNAVAILABLE', outside, at('command'));
  command.slice(1).filter((argument) => isAbsolute(argument)).forEach(outside);
  return { gateway, command: [path, ...command.slice(1)], tool: { path, sha256 }, allow, settings: layer.file, location: at() };
}
