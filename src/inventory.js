import { readCompose } from './compose/reader.js';
import { readTree } from './tree.js';

export const inventoryVersion = 1;

export async function readInventory({ tree = process.cwd(), compose } = {}) {
  const workspace = await readTree(tree);
  const inventory = await readCompose(workspace.root, compose);
  return { version: inventoryVersion, tree: workspace, ...inventory };
}
