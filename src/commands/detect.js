import { failures, flag, text } from './options.js';

export const detectCommands = [{
  type: 'detect',
  usage: ['detect [--tree <directory>] [--app <directory>] [--env-templates]'],
  options: { tree: text, app: text, 'env-templates': flag },
  async execute({ values }) {
    const { detect } = await import('../detect/index.js');
    return detect({ tree: values.tree, app: values.app, envTemplates: values['env-templates'] });
  },
  // A report that leaves a choice open, or that a limit cut short, is printed in full and exits 1.
  exitCode: (result) => (result.decisions.length || result.limits.hit.length ? 1 : 0),
  failure: failures.discovery,
}];
