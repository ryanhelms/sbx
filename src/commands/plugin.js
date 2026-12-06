import { failures, text } from './options.js';

const store = '[--plugin-store <directory>]';

// Only the machine installs a plug-in. A repo names one in its overlay and never adds it.
export const pluginCommands = [{
  type: 'plugin',
  usage: [`plugin add <directory> ${store}`, `plugin ls ${store}`, `plugin remove <name> ${store}`, `plugin test <name> ${store}`],
  options: { 'plugin-store': text },
  positionals: { min: 1, max: 2 },
  actions: ['add', 'ls', 'remove', 'test'],
  validate: (_values, [action, target]) => (action === 'ls') === (target === undefined),
  async execute({ values: { 'plugin-store': path }, positionals: [action, target] }) {
    const { addPlugin, listPlugins, removePlugin, storeVersion: version } = await import('../plugins/store.js');
    switch (action) {
      case 'add':
        return { version, added: await addPlugin(path, target) };
      case 'ls':
        return { version, plugins: await listPlugins(path) };
      case 'remove':
        return { version, removed: await removePlugin(path, target) };
      case 'test': {
        const { testPlugin } = await import('../plugins/check.js');
        return testPlugin(path, target);
      }
    }
  },
  exitCode: (result) => (result.checks?.some(({ status }) => status === 'failed') ? 1 : 0),
  failure: failures.plugin,
}];
