import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DiscoveryError } from '../errors.js';
import { inventoryVersion } from '../inventory.js';
import { selectPlugin } from '../plugins/provider.js';
import { loadRecipes } from '../recipes/index.js';
import { readTree } from '../tree.js';
import { apiVersion, defaultConfig, detectedVersion, fail, readOverlay } from './config.js';
import { compileEngineOptions } from './engines.js';
import { classifyEnvironment, coverEnvFiles, makeEnvironmentRules } from './environment.js';
import { checkGraph, runnable } from './graph.js';
import {
  compileChecks, compileJobs, compileListeners, compileOutputs, compileRoutes, compileWorkloadValues, readListeners,
} from './runtime.js';
import { compileInputs, valueCompiler } from './values.js';
import { walkPlan } from './walk.js';
import { classifyWorkload, createInventory, isSelected, planProfiles } from './workloads.js';

export const planVersion = 1;

// Builds the capability scopes from the plan walk, so a scope cannot name a part the walk does not visit.
function capabilities(plan) {
  const scopes = {
    network: null, containers: [], native: [], listeners: [], routes: [], jobs: [], probes: [], checks: [],
  };
  walkPlan(plan, {
    workload(workload) {
      if (!workload.active || !runnable(workload)) return;
      const { id, run, probe } = workload;
      if (run === 'container') {
        const { image, imageSource, build, ports, storage, networkAliases, mount } = workload;
        // A plan without a tree mount or an image source gains no key, so its capabilities are unchanged.
        scopes.containers.push({
          id, image, ...(imageSource && { imageSource }), build, ports, storage, networkAliases, ...(mount && { mount }),
        });
      }
      if (run === 'native') {
        const { cwd, argv, endpoint, watch } = workload;
        scopes.native.push({ id, cwd, executable: argv[0], endpoint, watch });
      }
      if (probe) scopes.probes.push({ id, probe });
    },
    listener: (listener) => scopes.listeners.push(listener),
    route: (route) => scopes.routes.push(route),
    job(job) {
      if (job.seed || !['inactive', 'skipped'].includes(job.status)) scopes.jobs.push(job);
    },
    check({ id, argv, url, authenticated, mutating }) {
      scopes.checks.push({ id, executable: argv?.[0]?.value, url, authenticated, mutating });
    },
  });
  if (scopes.containers.length) scopes.network = { kind: 'private', lifetime: 'run' };
  return scopes;
}

// `plugins` says where plug-ins come from: `{ store, pins, roots }`. A command passes its
// `--plugin-store` flag, and the trust preflight adds the versions the grant approved. Every
// plug-in the plan uses besides its reader is listed under `plugins`, so a grant can pin it.
export async function compilePlan({
  tree = process.cwd(), compose, config: requestedConfig, profile, draft = false, 'plugin-store': pluginStore,
  plugins = { store: pluginStore },
} = {}) {
  const workspace = await readTree(tree);
  plugins = { roots: [workspace.root], ...plugins };
  const used = new Map();
  const use = (...items) => items.forEach((plugin) => used.set(plugin.name, plugin));
  const config = await readOverlay(workspace.root, requestedConfig);
  const [inventory, origins] = await createInventory(workspace, config, compose, plugins);
  const defaults = config.data.defaults ?? (inventory.source.kind === 'compose' ? 'compose-local' : 'explicit');
  const { selected, profiles } = planProfiles(config, inventory, profile);
  const issues = [];
  const plans = new Map();
  const declaredVolumes = new Set(inventory.storage.map(({ id }) => id));
  const sources = new Map(inventory.workloads.map((workload) => [workload.id, workload]));
  for (const source of inventory.workloads) {
    const plan = await classifyWorkload(source, origins.get(source.id), config, defaults, workspace, declaredVolumes);
    const active = isSelected(source, selected) && plan.run !== 'exclude';
    Object.assign(plan, { active, references: [] });
    plans.set(source.id, plan);
    if (!plan.run) {
      issues.push({
        code: 'UNCOVERED_WORKLOAD', workload: source.id, active, location: source.location,
        message: 'Choose native, container, fake or exclude for this workload.',
      });
    }
    coverEnvFiles(source, config, active, issues);
  }
  const inputs = await compileInputs(config, workspace.root);
  const listeners = readListeners(config);
  const identities = Object.keys(config.data.identities ?? {}).sort();
  const values = valueCompiler(plans, inputs, listeners, new Set(identities), { generated: config.version === detectedVersion });
  const recipes = await loadRecipes(workspace.root, plugins);
  use(...recipes.plugins);
  classifyEnvironment(inventory, plans, config, makeEnvironmentRules(inventory, config), defaults, issues, values, recipes);
  if (issues.length && !draft) {
    const error = new DiscoveryError('UNCOVERED', 'Workload or environment classification is incomplete.', issues[0].location);
    error.issues = issues;
    throw error;
  }
  const workloads = [...plans.values()];
  if (draft && issues.length) return { inventory, defaults, issues };
  const warnings = await compileEngineOptions(plans, config);
  const sourced = workloads.filter(({ imageSource }) => imageSource);
  // Loaded only for a plan that names an image source, so every other plan compiles as before.
  if (sourced.length) await (await import('./images.js')).compileImageSources(sourced, config, workspace.root, plugins, use);
  await compileListeners(listeners, config, values, workspace.root);
  compileWorkloadValues(plans, values);
  compileOutputs(plans, values);
  const jobs = await compileJobs(config, plans, inputs, workspace, selected, sources, recipes, plugins, use);
  checkGraph(plans, inventory.workloads, profiles, selected, config);
  const routes = compileRoutes(config, plans, sources, listeners, profiles, selected);
  const checks = compileChecks(config, values);
  for (const check of checks) {
    // A check names its runner. Only the machine installs one, and only a tested one is used.
    if (check.runner) use((await selectPlugin('check', check.runner, { ...plugins, location: check.location })).plugin);
    for (const edge of check.references) {
      if (!plans.get(edge.target)?.active) fail('INVALID_REFERENCE', 'A check requires an endpoint available in the selected profile.', edge.location);
    }
  }
  const plan = {
    version: planVersion, valid: true, inventory, defaults, issues, overlay: config.file,
    ...(config.frontend && { frontend: config.frontend }),
    profile: { name: selected.name ?? null, sourceProfiles: selected.sourceProfiles, include: selected.include, omit: selected.omit },
    workloads: workloads.map(({ locations, ...workload }) => workload), inputs: Object.fromEntries(inputs), instance: {
      ttlSeconds: config.data.instance?.ttlSeconds,
      expireWhenTreeVanishes: config.data.instance?.expireWhenTreeVanishes,
      listeners: [...listeners.values()],
    },
    routes, checks, jobs, ...(identities.length && { identities }), ...(warnings.length && { warnings }),
    ...(used.size && { plugins: [...used.values()].sort((a, b) => a.name.localeCompare(b.name)) }),
  };
  return { ...plan, capabilities: capabilities(plan) };
}

export async function initOverlay(options, write) {
  const { inventory, defaults, issues } = await compilePlan({ ...options, draft: true });
  const { kind, path, reader } = inventory.source;
  const source = kind === 'compose' ? { kind, path } : kind === 'plugin' ? { kind, reader } : { kind: 'overlay' };
  const overlay = { apiVersion, source, defaults };
  if (write) {
    const location = { file: defaultConfig, line: 1, column: 1 };
    try {
      await writeFile(join(inventory.tree.root, defaultConfig), stringify(overlay), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      fail('CONFIG_EXISTS', 'The overlay already exists.', location);
    }
  }
  return { version: inventoryVersion, overlay, unresolved: issues, ...(write ? { written: defaultConfig } : {}) };
}
