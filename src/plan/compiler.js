import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DiscoveryError } from '../errors.js';
import { inventoryVersion } from '../inventory.js';
import { loadRecipes } from '../recipes/index.js';
import { readTree } from '../tree.js';
import { apiVersion, defaultConfig, fail, readOverlay } from './config.js';
import { classifyEnvironment, coverEnvFiles, makeEnvironmentRules } from './environment.js';
import { checkGraph, runnable } from './graph.js';
import {
  compileChecks, compileJobs, compileListeners, compileOutputs, compileRoutes, compileWorkloadValues, readListeners,
} from './runtime.js';
import { compileInputs, valueCompiler } from './values.js';
import { classifyWorkload, createInventory, isSelected, planProfiles } from './workloads.js';

export const planVersion = 1;

function capabilities(workloads, listeners, routes, checks, jobs) {
  const active = workloads.filter((workload) => workload.active && runnable(workload));
  const containers = active.filter(({ run }) => run === 'container');
  return {
    network: containers.length ? { kind: 'private', lifetime: 'run' } : null,
    containers: containers.map(({ id, image, build, ports, storage, networkAliases }) => ({ id, image, build, ports, storage, networkAliases })),
    native: active.filter(({ run }) => run === 'native').map(({ id, cwd, argv, endpoint, watch }) => ({
      id, cwd, executable: argv[0], endpoint, watch,
    })),
    listeners, routes,
    jobs: jobs.filter(({ seed, status }) => seed || !['inactive', 'skipped'].includes(status)),
    probes: active.filter(({ probe }) => probe).map(({ id, probe }) => ({ id, probe })),
    checks: checks.map(({ id, argv, url, authenticated, mutating }) => ({ id, executable: argv?.[0]?.value, url, authenticated, mutating })),
  };
}

export async function compilePlan({ tree = process.cwd(), compose, config: requestedConfig, profile, draft = false } = {}) {
  const workspace = await readTree(tree);
  const config = await readOverlay(workspace.root, requestedConfig);
  const [inventory, origins] = await createInventory(workspace, config, compose);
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
  const values = valueCompiler(plans, inputs, listeners, new Set(identities));
  classifyEnvironment(inventory, plans, config, makeEnvironmentRules(inventory, config), defaults, issues, values,
    await loadRecipes(workspace.root));
  if (issues.length && !draft) {
    const error = new DiscoveryError('UNCOVERED', 'Workload or environment classification is incomplete.', issues[0].location);
    error.issues = issues;
    throw error;
  }
  const workloads = [...plans.values()];
  if (draft && issues.length) return { inventory, defaults, issues };
  await compileListeners(listeners, config, values, workspace.root);
  compileWorkloadValues(plans, values);
  compileOutputs(plans, values);
  const jobs = await compileJobs(config, plans, inputs, workspace, selected, sources);
  checkGraph(plans, inventory.workloads, profiles, selected, config);
  const routes = compileRoutes(config, plans, sources, listeners, profiles, selected);
  const checks = compileChecks(config, values);
  for (const check of checks) {
    for (const edge of check.references) {
      if (!plans.get(edge.target)?.active) fail('INVALID_REFERENCE', 'A check requires an endpoint available in the selected profile.', edge.location);
    }
  }
  return {
    version: planVersion, valid: true, inventory, defaults, issues, overlay: config.file,
    profile: { name: selected.name ?? null, sourceProfiles: selected.sourceProfiles, include: selected.include, omit: selected.omit },
    workloads: workloads.map(({ locations, ...workload }) => workload), inputs: Object.fromEntries(inputs), instance: {
      ttlSeconds: config.data.instance?.ttlSeconds,
      expireWhenTreeVanishes: config.data.instance?.expireWhenTreeVanishes,
      listeners: [...listeners.values()],
    },
    routes, checks, jobs, ...(identities.length && { identities }),
    capabilities: capabilities(workloads, [...listeners.values()], routes, checks, jobs),
  };
}

export async function initOverlay(options, write) {
  const { inventory, defaults, issues } = await compilePlan({ ...options, draft: true });
  const source = inventory.source.kind === 'compose' ? { kind: 'compose', path: inventory.source.path } : { kind: 'overlay' };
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
