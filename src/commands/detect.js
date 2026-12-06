import { failures, text } from './options.js';

export const detectCommands = [{
  type: 'detect',
  usage: ['detect [--tree <directory>] [--app <directory>]'],
  options: { tree: text, app: text },
  async execute({ values }) {
    const { detect } = await import('../detect/index.js');
    return detect(values);
  },
  // A report that leaves a choice open, or that a limit cut short, is printed in full and exits 1.
  exitCode: (result) => (result.decisions.length || result.limits.hit.length ? 1 : 0),
  failure: failures.discovery,
}];
