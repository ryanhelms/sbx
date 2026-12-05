import { join, resolve } from 'node:path';
import { isWithin } from '../files.js';
import { validateContainer } from './containers.js';
import { validateProbe } from './probes.js';
import { references, unsupported } from './values.js';

export const edgesOf = (workload) => [...workload.dependencies, ...workload.references];
export const targetOf = (edge) => edge.effectiveTarget ?? edge.target;
const managedEnv = new Set(['HOME', 'TMPDIR', 'TMP', 'TEMP', 'SBX_RUN_ID', 'SBX_HOST', 'SBX_PORT',
  'SBX_WORKLOAD_TOKEN', 'SBX_BUILD_STAGE']);

// Publishing and restoring replace each output as a whole, so an output must not hold anything the run reads.
function protectSources(plan, root, workloads, builds) {
  const sources = [
    plan.overlay, plan.inventory.source.path,
    ...workloads.flatMap(({ watch, environmentFiles }) => [...watch ?? [], ...(environmentFiles ?? []).map(({ path }) => path)]),
    ...builds.flatMap(({ id, inputs }) => [...inputs, workloads.find((workload) => workload.id === id).cwd]),
  ].filter(Boolean).map((path) => resolve(root, path));
  for (const { id, outputs } of builds) {
    if (outputs.some((output) => sources.some((source) => isWithin(output, source)))) {
      unsupported('A build output cannot contain a build input or directory, a watched path, or a file the plan reads.',
        workloads.find((workload) => workload.id === id).location);
    }
  }
}

export function prepareRuntime(plan, executables, engine) {
  const workloads = new Map(plan.workloads.filter(({ active, run }) => active && ['native', 'container'].includes(run))
    .map((workload) => [workload.id, workload]));
  const jobs = new Map(plan.jobs.filter(({ status }) => status !== 'inactive').map((job) => [job.id, job]));
  const paths = new Map(executables.map(({ id, phase, path }) => [phase + ':' + id, path]));
  const root = plan.inventory.tree.root;
  const skipped = (id) => jobs.get(id)?.status === 'skipped';
  const scheduled = [...workloads.values()].filter(({ id }) => !skipped(id));
  const completed = new Set();
  for (const workload of scheduled) {
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (edge.condition === 'completedSuccessfully' && target?.run === 'container') completed.add(target.id);
    }
    if (workload.role === 'job' && workload.run === 'container') completed.add(workload.id);
  }

  if (plan.instance.listeners.length) unsupported('Listeners require the gateway supervisor.', plan.instance.listeners[0].location);
  if (scheduled.some(({ run }) => run === 'native') && !['darwin', 'linux'].includes(process.platform)) {
    unsupported('Native process groups require macOS or Linux.');
  }
  const outputs = [];
  const builds = [];
  for (const workload of scheduled) {
    const { id, location, endpoint, probe } = workload;
    const job = jobs.get(id);
    if (job?.status === 'conditional') unsupported('Set a default for the conditional job input.', location);
    if (workload.role === 'job' && endpoint) unsupported('A one-shot native job cannot publish an endpoint.', location);
    if (workload.run === 'container') {
      if (!engine) unsupported('Provide an explicitly accepted Docker socket for container workloads.', location);
      validateContainer(workload);
      if ((completed.has(id) || probe?.kind === 'argv' || probe && !probe.kind && !probe.disabled &&
          probe.test?.[0] !== 'NONE') && !engine.state) unsupported('This engine cannot report workload state.', location);
      if (completed.has(id) && workload.ports.length) unsupported('A one-shot container cannot publish an endpoint.', location);
    } else {
      if (endpoint && (endpoint.bind !== '127.0.0.1' || endpoint.port !== 'auto' || endpoint.protocol !== 'tcp')) {
        unsupported('Native endpoints require automatically assigned TCP ports on 127.0.0.1.', location);
      }
      if (!paths.has('native:' + id) || probe?.kind === 'argv' && !paths.has('probe:' + id)) {
        unsupported('Resolve every host executable through the grant.', location);
      }
      if (workload.environment.some(({ key, action }) => action !== 'drop' && managedEnv.has(key))) {
        unsupported('Use the runtime-managed environment variables without declaring replacement values for them.', location);
      }
    }
    validateProbe(workload);
    const data = [
      ...workload.argvData ?? [], ...probe?.argv?.filter((arg) => typeof arg === 'object') ?? [], probe?.url,
      ...workload.environment.map(({ value }) => value),
      ...Object.values(workload.outputValues).map(({ value }) => value),
    ];
    for (const part of data.flatMap(references)) {
      if (['listener', 'fixture'].includes(part.phase)) unsupported('This value requires the gateway and fixture supervisor.', location);
      if (part.phase === 'input' && plan.inputs[part.field].default === undefined) {
        unsupported('Provide a default for each input the run uses.', location);
      }
      if (workload.run === 'container' && part.phase === 'input' && plan.inputs[part.field].type === 'file') {
        unsupported('A host file input cannot be passed into a container without an approved mount.', location);
      }
      if (part.target && (skipped(part.target) || completed.has(part.target))) {
        unsupported('A one-shot or skipped workload cannot supply a live runtime value.', location);
      }
    }
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (edge.condition === 'healthy' && target && !skipped(target.id) &&
          (!target.probe || target.probe.disabled || target.probe.test?.[0] === 'NONE' || completed.has(target.id))) {
        unsupported('A healthy dependency requires a configured readiness probe.', edge.location);
      }
    }
    if (job?.stage === 'build') {
      const local = (key) => (job[key] ?? []).map((path) => join(root, path));
      const build = { ...job, inputs: local('inputs'), exclude: local('exclude'), outputs: local('outputs') };
      for (const output of build.outputs) {
        if (output === root || outputs.some((other) => isWithin(output, other) || isWithin(other, output))) {
          unsupported('Build outputs must be distinct, nonoverlapping paths below the checkout root.', location);
        }
        outputs.push(output);
      }
      builds.push(build);
    }
  }
  protectSources(plan, root, [...workloads.values()], builds);
  const order = [];
  const visited = new Set();
  function visit(workload) {
    if (skipped(workload.id) || visited.has(workload.id)) return;
    visited.add(workload.id);
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (target) visit(target);
    }
    order.push(workload);
  }
  scheduled.forEach(visit);

  const watched = new Set(order.filter(({ watch, role }) => watch?.length && role !== 'job').map(({ id }) => id));
  const reloadRoots = new Set([...watched, ...builds.flatMap(({ consumers }) => consumers)]);
  function reloadClosure(ids) {
    const selected = new Set(ids);
    for (const workload of order) {
      if (edgesOf(workload).some((edge) => selected.has(targetOf(edge)) &&
          (edge.restart || workload.references.includes(edge)))) selected.add(workload.id);
    }
    return order.filter(({ id }) => selected.has(id));
  }
  for (const workload of reloadClosure(reloadRoots)) {
    if (workload.run !== 'native' || workload.role === 'job') {
      unsupported('Reload consumers and restart dependents must be long-running native workloads.', workload.location);
    }
  }
  return {
    root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure,
    builds: order.flatMap(({ id }) => builds.filter((build) => build.id === id)),
  };
}
