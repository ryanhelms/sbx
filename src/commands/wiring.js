import { failures, text } from './options.js';

const scope = '[--tree <directory>] [--profile <name>] [--docker-socket <path>]';
const options = { tree: text, profile: text, 'docker-socket': text };

async function wiring(values) {
  const { engineFlags } = await import('../wiring/index.js');
  const layers = { tree: values.tree, profile: values.profile, flags: engineFlags(values) };
  return { report: await import('../wiring/report.js'), layers };
}

export const wiringCommands = [
  {
    type: 'providers',
    usage: [`providers ls ${scope}`, `providers test [<instance>] ${scope}`],
    options,
    positionals: { min: 1, max: 2 },
    actions: ['ls', 'test'],
    validate: (_values, [action, ...rest]) => action === 'test' || !rest.length,
    async execute({ values, positionals: [action, instance] }) {
      const { report, layers } = await wiring(values);
      return action === 'ls' ? report.listProviders(layers) : report.testProviders(layers, instance);
    },
    exitCode: (result) => (result.results?.some(({ status }) => status === 'missing') ? 1 : 0),
    failure: failures.plan,
  },
  {
    type: 'config',
    usage: [`config explain [<setting>] ${scope}`],
    options,
    positionals: { min: 1, max: 2 },
    actions: ['explain'],
    async execute({ values, positionals: [, setting] }) {
      const { report, layers } = await wiring(values);
      return report.explainSettings(layers, setting);
    },
    failure: failures.plan,
  },
];
