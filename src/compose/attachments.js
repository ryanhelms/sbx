import { isIP } from 'node:net';
import { boolean, fields, invalid, isExpression, items, string, stringChoices } from './fields.js';

function portNumber(value, node, target = false) {
  if (isExpression(value)) return value;
  const match = /^(\d+)(?:-(\d+))?$/.exec(value);
  const start = Number(match?.[1]);
  const end = match?.[2] === undefined ? start : Number(match[2]);
  if (!match || start < (target ? 1 : 0) || start > end || end > 65535) {
    invalid(node, 'Port declarations need a valid target or publication.');
  }
  return match[2] === undefined ? start : { start, end };
}

function hostIp(value, node) {
  if (!isIP(value) && !isExpression(value)) invalid(node, 'A port host_ip must be an IP address.');
  return value;
}

function shortPort(node) {
  if (typeof node.value === 'number') return { target: portNumber(node.value, node, true), protocol: 'tcp' };
  const raw = string(node, 'Port');
  if (isExpression(raw)) return { expression: raw };
  const match = /^(?:(?:(\[[^\]]+\]|[^:[\]]+):)?([\d-]+):)?([\d-]+)(?:\/(tcp|udp))?$/.exec(raw);
  if (!match) invalid(node, 'Unsupported short port declaration.');
  const [, host, published, target, protocol = 'tcp'] = match;
  const port = { target: portNumber(target, node, true), protocol };
  if (published !== undefined) port.published = portNumber(published, node);
  if (host !== undefined) port.hostIp = hostIp(host.replace(/^\[|\]$/g, ''), node);
  return port;
}

function longPort(node) {
  const spec = fields(node, 'port', ['target', 'published', 'host_ip', 'protocol', 'app_protocol', 'mode', 'name']);
  if (!spec.has('target')) invalid(node, 'A port mapping needs a target.');
  const target = spec.get('target');
  const port = { target: portNumber(target.value, target, true), protocol: 'tcp' };
  if (spec.has('published')) {
    const published = spec.get('published');
    port.published = portNumber(published.value, published);
  }
  if (spec.has('protocol')) port.protocol = stringChoices(spec.get('protocol'), 'port protocol', ['tcp', 'udp']);
  if (spec.has('host_ip')) port.hostIp = hostIp(string(spec.get('host_ip'), 'host_ip'), spec.get('host_ip'));
  if (spec.has('app_protocol')) port.appProtocol = string(spec.get('app_protocol'), 'app_protocol');
  if (spec.has('name')) port.name = string(spec.get('name'), 'port name');
  if (spec.has('mode')) port.mode = stringChoices(spec.get('mode'), 'port mode', ['host', 'ingress']);
  return port;
}

export function ports(node) {
  return items(node, 'ports').map((entry) => ({
    ...(entry.kind === 'scalar' ? shortPort(entry) : longPort(entry)), location: entry.location,
  }));
}

function volumeMount(node) {
  const raw = string(node, 'Volume mount');
  if (isExpression(raw)) return { kind: 'expression', expression: raw };
  const match = /^([\w.-]+):(\/[^:]*)(?::(ro|rw))?$/.exec(raw);
  if (!match) invalid(node, 'Only named volume mounts are supported.', 'UNSUPPORTED_COMPOSE');
  return { kind: 'volume', source: match[1], target: match[2], readOnly: match[3] === 'ro' };
}

function longVolume(node) {
  const spec = fields(node, 'volume mount', ['type', 'source', 'target', 'read_only', 'volume']);
  if (spec.get('type')?.value !== 'volume' || !spec.has('source') || !spec.has('target')) {
    invalid(node, 'Only named volume mounts are supported.', 'UNSUPPORTED_COMPOSE');
  }
  const source = string(spec.get('source'), 'Volume source');
  const target = string(spec.get('target'), 'Volume target');
  if (!/^[\w.-]+$/.test(source) && !isExpression(source)) invalid(node, 'Expected a named volume source.');
  if (!target.startsWith('/') && !isExpression(target)) invalid(node, 'Expected an absolute volume target.');
  const result = { kind: 'volume', source, target, readOnly: boolean(spec.get('read_only'), 'read_only', false) };
  if (spec.has('volume')) {
    const options = fields(spec.get('volume'), 'volume mount options', ['nocopy']);
    result.noCopy = boolean(options.get('nocopy'), 'nocopy', false);
  }
  return result;
}

export function mounts(node) {
  return items(node, 'volumes').map((entry) => ({
    ...(entry.kind === 'scalar' ? volumeMount(entry) : longVolume(entry)), location: entry.location,
  }));
}

export function volumes(node) {
  if (!node) return [];
  return Array.from(fields(node, 'volumes'), ([id, entry]) => {
    if (entry.value !== null) fields(entry, 'named volume', [], true);
    if (!/^[\w.-]+$/.test(id)) invalid(entry, 'Invalid named volume ID.');
    return { id, kind: 'volume', location: entry.keyLocation };
  });
}
