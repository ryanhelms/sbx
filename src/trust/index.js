import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandName } from '../branding.js';
import { compilePlan } from '../plan/compiler.js';
import { readTree } from '../tree.js';
import { requireCapabilities, resolveCapabilities, summarizeCapabilities } from './capabilities.js';
import {
  deny, digest, executableIdentity, identifyCheckout, outsideCheckouts, ownedDirectory, resolveExecutableDirectory,
  sameIdentity, verifyLocation,
} from './identity.js';
import { packageHash } from './package.js';
import { openStore, readGrant, removeGrant, saveGrant } from './store.js';

const version = 1;
const entry = fileURLToPath(new URL(`../../bin/${commandName}.js`, import.meta.url));

function checkoutRoots(tree, family, linkedRoots = []) {
  return [tree.root, family.root.path, family.common?.path, ...linkedRoots.map(({ path }) => path)].filter(Boolean);
}

async function locate(path, authority) {
  const tree = await readTree(path ?? process.cwd());
  const family = await identifyCheckout(tree);
  const store = await openStore(authority.grantStore, checkoutRoots(tree, family));
  return { tree, family, store };
}

async function getLauncher(authority, roots) {
  if (typeof authority.launcher !== 'string' || !isAbsolute(authority.launcher)) {
    deny('TRUST_LAUNCHER', 'A trusted absolute launcher path is required.');
  }
  const launcher = await executableIdentity(authority.launcher, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  if (launcher.path !== entry) deny('TRUST_LAUNCHER', 'Use the entry point from the trusted launcher package.');
  const root = dirname(dirname(launcher.path));
  outsideCheckouts(root, roots, 'TRUST_LAUNCHER');
  const node = await executableIdentity(process.execPath, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  return { ...launcher, packageSha256: await packageHash(root), node: { ...node, version: process.version } };
}

async function verifyStore(authority, roots, store) {
  const current = await openStore(authority.grantStore, roots);
  if (!sameIdentity(current, store)) deny('TRUST_STORE', 'The grant store changed during preflight.');
}

async function verifyCheckout(path, initial, linkedRoots) {
  const current = await readTree(path ?? process.cwd());
  if (current.root !== initial.tree.root || current.git?.gitDir !== initial.tree.git?.gitDir ||
      !sameIdentity(await identifyCheckout(current), initial.family)) {
    deny('TRUST_CHECKOUT', 'The checkout family or worktree registration changed during preflight.');
  }
  await verifyLocation(current, linkedRoots);
}

async function prepareReview(options, authority) {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const linkedRoots = [];
  for (const path of new Set(authority.linkedRoots ?? [])) {
    if (family.kind !== 'git') deny('TRUST_WORKTREE_LOCATION', 'Linked-worktree roots require a Git checkout.');
    linkedRoots.push(await ownedDirectory(path, 'TRUST_WORKTREE_LOCATION'));
  }
  await verifyLocation(tree, linkedRoots);
  const roots = checkoutRoots(tree, family, linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');
  const executableDirs = [];
  for (const directory of new Set(authority.executableDirs ?? [])) {
    const path = await resolveExecutableDirectory(directory);
    outsideCheckouts(path, roots, 'TRUST_EXECUTABLE');
    executableDirs.push(path);
  }
  const plan = await compilePlan(options);
  if (plan.inventory.tree.root !== tree.root || plan.inventory.tree.git?.gitDir !== tree.git?.gitDir) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const rows = await resolveCapabilities(plan, executableDirs, roots);
  const launcher = await getLauncher(authority, roots);
  await verifyCheckout(options.tree, initial, linkedRoots);
  await verifyStore(authority, roots, store);
  const policy = {
    version, family, launcher, linkedRoots, executableDirs, store,
    capabilities: rows.map(({ capability }) => capability),
  };
  return { tree, store, policy, reviewId: digest(policy) };
}

export async function reviewTrust(options, authority) {
  const { tree, policy, reviewId } = await prepareReview(options, authority);
  return {
    version, reviewId, tree: tree.root, family: policy.family, launcher: policy.launcher,
    linkedRoots: policy.linkedRoots, executableDirs: policy.executableDirs, grantStore: policy.store.path,
    capabilities: summarizeCapabilities(policy.capabilities),
  };
}

export async function enrollTrust(options, authority, approvedReviewId) {
  const { tree, store, policy, reviewId } = await prepareReview(options, authority);
  if (approvedReviewId !== reviewId) {
    deny('TRUST_REVIEW_CHANGED', 'The approval does not match this review. Review the current plan before enrolling.');
  }
  await saveGrant(store, policy, reviewId);
  return { version, tree: tree.root, grantId: reviewId, enrolled: true };
}

export async function revokeTrust(path, authority) {
  const { tree, family, store } = await locate(path, authority);
  return { version, tree: tree.root, grantId: await removeGrant(store, family), revoked: true };
}

async function preflight(options, authority) {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const { grantId, policy } = await readGrant(store, family);
  await verifyLocation(tree, policy.linkedRoots);
  const roots = checkoutRoots(tree, family, policy.linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');

  const launcher = await getLauncher(authority, roots);
  if (!sameIdentity(launcher, policy.launcher)) deny('TRUST_LAUNCHER', 'The launcher differs from the approved launcher.');
  const plan = await compilePlan(options);
  if (plan.inventory.tree.root !== tree.root || plan.inventory.tree.git?.gitDir !== tree.git?.gitDir) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const rows = await resolveCapabilities(plan, policy.executableDirs, roots);
  requireCapabilities(rows, policy.capabilities);
  await verifyCheckout(options.tree, initial, policy.linkedRoots);
  await verifyStore(authority, roots, store);
  if ((await readGrant(store, family)).grantId !== grantId) deny('TRUST_POLICY_CHANGED', 'The grant changed during preflight.');

  const capabilities = rows.map(({ capability }) => capability);
  const report = { version, tree: tree.root, grantId, approved: true, capabilities: summarizeCapabilities(capabilities) };
  const executables = capabilities.filter(({ kind }) => kind === 'executable').map(({ id, scope }) => ({ id, ...scope }));
  return { plan, executables, report };
}

export async function checkTrust(options, authority) {
  return (await preflight(options, authority)).report;
}

// The effect receives the checked snapshot and canonical executable paths.
export async function withApprovedPlan(options, authority, effect) {
  return effect(await preflight(options, authority));
}
