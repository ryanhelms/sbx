import { readInventory } from '../inventory.js';
import { failures, flag, text } from './options.js';

const source = { tree: text, compose: text };
const plan = { ...source, config: text, profile: text };

async function report(values, explain) {
  const { compilePlan } = await import('../plan/compiler.js');
  const { planReport } = await import('../plan/report.js');
  return planReport(await compilePlan(values), explain);
}

export const planCommands = [
  {
    type: 'inventory',
    usage: ['inventory [--tree <directory>] [--compose <file>]'],
    options: source,
    execute: ({ values }) => readInventory({ tree: values.tree, compose: values.compose }),
    failure: failures.discovery,
  },
  {
    type: 'doctor',
    usage: ['doctor [--tree <directory>] [--config <file>] [--profile <name>] [--docker-socket <path>]'],
    options: { ...plan, 'docker-socket': text },
    async execute({ values }) {
      const { doctor } = await import('../run/doctor.js');
      return doctor(values);
    },
    exitCode: (result) => (result.prerequisites.some(({ status }) => status === 'missing') ? 1 : 0),
    failure: failures.plan,
  },
  {
    type: 'validate',
    usage: ['validate [--tree <directory>] [--config <file>] [--profile <name>]'],
    options: plan,
    execute: ({ values }) => report(values, true),
    failure: failures.plan,
  },
  {
    type: 'plan',
    usage: ['plan [--explain] [--tree <directory>] [--config <file>] [--profile <name>]'],
    options: { ...plan, explain: flag },
    execute: ({ values }) => report(values, values.explain),
    failure: failures.plan,
  },
  {
    type: 'init',
    usage: ['init [--write] [--tree <directory>] [--config <file>] [--profile <name>]'],
    options: { ...plan, write: flag },
    async execute({ values }) {
      const { initOverlay } = await import('../plan/compiler.js');
      return initOverlay(values, values.write);
    },
    failure: failures.plan,
  },
];
