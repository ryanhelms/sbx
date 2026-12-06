import { readSource } from './sources/index.js';
import { readTree } from './tree.js';

export const inventoryVersion = 1;

export async function readInventory({ tree = process.cwd(), compose } = {}) {
  const workspace = await readTree(tree);
  const inventory = await readSource(workspace.root, { kind: 'compose', path: compose });
  return { version: inventoryVersion, tree: workspace, ...inventory };
}
