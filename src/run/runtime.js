import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { matchRecipe } from '../recipes/index.js';
import { seedDatabase } from '../seed/index.js';
import { withApprovedPlan } from '../trust/index.js';
import { fingerprint, outputTransaction, withBuildLock } from './builds.js';
import { httpAssertion, openCheckControl } from './checks.js';
import { containerLauncher } from './containers.js';
import { RunError } from './errors.js';
import { fixtureFields, listenerTLS, loadFixture, privateOutput } from './exports.js';
import { redactLogStream } from './logs.js';
import { startGateway } from './gateway.js';
import { listenerVerifier, ownershipCode } from './ownership.js';
import { edgesOf, prepareRuntime, targetOf } from './preflight.js';
import { runtimeProviders } from './providers.js';
import { automaticPort, dockerHealth, probeEndpoint, problem, untilReady } from './probes.js';
import { openRunStore, runVersion, scopedTree } from './store.js';
import { superviseRun } from './supervisor.js';
import { references, runtimeValues } from './values.js';

const evidenceLifetime = 4_000;
// How old a successful ownership observation may be. Supervision renews it well inside the time a
// forwarded request accepts, so requests seldom wait for a lookup.
const supervisionAge = 1_000;
const forwardAge = 2_000;
const timeout = (value, fallback) => Math.min(value ?? fallback, 2 ** 31 - 1);
const toObject = (map) => Object.fromEntries(map);
const checkTimeout = (value) => Math.min(value ?? 5_000, 30_000);

function publicRun(record, now) {
  const { id, generation, revision, status, tree, createdAt, expiresAt, summary } = record;
  const result = { id, generation, revision, tree, createdAt, expiresAt, ...summary, status };
  if (['ready', 'degraded'].includes(status) &&
      (!summary?.evidence || now >= summary.evidence.validUntil || expiresAt !== null && now >= expiresAt)) {
    result.status = 'unknown';
    result.reason = 'EVIDENCE_STALE';
  }
  return result;
}

export async function listRuns({ store: path, tree: input, clock = Date.now, all = false }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: all ? [] : [tree] });
  const runs = [];
  for (const id of await store.ids()) {
    const record = await store.read(id);
    if (all || record.tree === tree) runs.push(publicRun(record, clock()));
  }
  runs.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  // A run whose cleanup could not finish stays stopping until down or gc completes it.
  return { version: runVersion, runs, pending: runs.filter(({ status }) => status === 'stopping').map(({ id }) => id) };
}

export function runWorkloads(options, authority, runtime) {
  const processes = runtimeProviders.get('native').open();
  const verifyListener = listenerVerifier(runtime.verifyListener);
  return superviseRun(options, authority, {
    ...runtime, managed: true, processes, preflight: (plan, executables) => prepareRuntime(plan, executables, runtime.engine),
  }, (checked) => execute(checked, options, authority, runtime, processes, verifyListener));
}

function comparable(plan) {
  const { workloads, inputs, jobs, identities, instance, routes, checks, overlay } = plan;
  return JSON.stringify({ workloads, inputs, jobs, identities, instance, routes, checks, overlay, source: plan.inventory.source });
}

async function execute({ plan, executables, run, prepared, log }, options, authority, runtime, processes, verifyListener) {
  const { root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, builds, routeTargets } = prepared;
  const { engine, clock = Date.now, onReady, pollMs = 250 } = runtime;
  const endpoints = new Map();
  const live = new Map();
  const fixtures = new Map();
  const listeners = new Map();
  const seeds = new Map();
  const jobStates = new Map([...jobs].map(([id, { status }]) => [id, { status }]));
  const values = runtimeValues(plan, workloads, endpoints, listeners, fixtures);
  const passwords = Object.values(values.identities).map(({ password }) => password);
  const redact = (value) => passwords.reduce((text, password) => text.replaceAll(password, '[redacted]'), value);
  const containers = containerLauncher(run, engine, values);
  const cancel = new AbortController();
  const signal = runtime.signal ? AbortSignal.any([cancel.signal, runtime.signal]) : cancel.signal;
  const home = join(run.workPath, 'home');
  const tmp = join(run.workPath, 'tmp');
  const configuration = comparable(plan);
  const pins = JSON.stringify(executables);
  let buildGeneration = 0;
  let buildFailure;
  let reloadFailure;
  let lastSummary;
  let lastBuild = new Map();
  let lastWatch = new Map();
  const failedBuilds = new Set();
  let pendingBuild;
  const pendingRestarts = new Set();
  const logCursors = new Map();
  let loggedAt = 0;
  let stopChecks;

  function carriesSensitive(data, workload) {
    return references(data).some(({ phase, field, target }) => {
      if (phase === 'identity') return field === 'password';
      if (phase === 'environment') {
        return carriesSensitive(workload.environment.find(({ key }) => key === field)?.value, workload);
      }
      if (phase !== 'output') return false;
      const provider = workloads.get(target);
      const output = provider.outputValues[field];
      return output.sensitive || carriesSensitive(output.value, provider);
    });
  }
  const privateLogs = new Set(order.filter((workload) =>
    Object.values(workload.outputValues).some(({ sensitive }) => sensitive) ||
    [...workload.environment.map(({ value }) => value), ...workload.argvData ?? [],
      ...workload.probe?.argv ?? []].some((data) => carriesSensitive(data, workload))).map(({ id }) => id));

  function publish(status, reason = null, step) {
    const observedAt = clock();
    lastSummary = {
      endpoints: [...endpoints.values()].flat(),
      listeners: [...listeners.values()].map(({ id, host, port, origin }) => ({ id, host, port, origin })),
      log: run.logPath, buildGeneration, jobs: toObject(jobStates),
      ...(seeds.size && { seeds: toObject(seeds) }),
      workloads: toObject(new Map([...live].map(([id, current]) =>
        [id, { generation: current.generation, ...(current.child ? { pid: current.child.pid } : { id: current.id }) }]))),
      evidence: { at: observedAt, validUntil: observedAt + evidenceLifetime, generation: run.generation, reason, step },
    };
    return run.update(status, lastSummary);
  }

  let controlFailure;
  const control = (async () => {
    while (!signal.aborted) {
      if (await run.stopRequested() || run.expiresAt !== null && clock() >= run.expiresAt) {
        cancel.abort();
        return;
      }
      if (plan.instance.expireWhenTreeVanishes) {
        try {
          await stat(root);
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          cancel.abort();
          return;
        }
      }
      await delay(100, undefined, { signal });
    }
  })().catch((error) => {
    if (!signal.aborted) {
      controlFailure = error;
      cancel.abort();
    }
  });

  async function configurationStillApproved() {
    await withApprovedPlan(options, authority, ({ plan: current, executables: currentPins }) => {
      if (comparable(current) !== configuration || JSON.stringify(currentPins) !== pins) {
        throw new RunError('PLAN_CHANGED', 'The checked plan changed. Start a new run to apply it.');
      }
    });
  }

  async function captureContainerLogs(force = false) {
    if (!engine?.logs || log.full || !force && clock() - loggedAt < 2_000) return;
    loggedAt = clock();
    for (const { kind, id, logical } of run.resources()) {
      if (kind !== 'container' || log.full || privateLogs.has(logical)) continue;
      try {
        const raw = await run.inspectResource(kind, id, (expected) => engine.logs(id, expected));
        if (!raw) continue;
        const output = redact(raw);
        const last = logCursors.get(id);
        const overlap = last ? output.lastIndexOf(last) : -1;
        const added = overlap === -1 ? output : output.slice(overlap + last.length);
        log.append(Buffer.from(added));
        const lastLine = output.lastIndexOf('\n', output.length - (output.endsWith('\n') ? 2 : 1));
        logCursors.set(id, output.slice(lastLine + 1));
      } catch {
        // Diagnostics can be unavailable when the engine or logging driver is unavailable.
      }
    }
  }

  async function startProcess(workload, phase, args, settings, optionSignal) {
    const cwd = join(root, workload.cwd);
    const path = paths.get(phase + ':' + workload.id);
    if (await realpath(cwd) !== cwd || await realpath(path) !== path) {
      throw new RunError('PROCESS_PATH_CHANGED', 'The approved executable or working directory changed.', { step: workload.id });
    }
    const env = {
      ...values.environment(workload), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
      SBX_RUN_ID: run.id, ...settings,
    };
    const capture = phase === 'certificateProvider' || phase === 'check' || privateLogs.has(workload.id) ? () => {} : log.append;
    return processes.start(run, { executable: path, args: args.slice(1), cwd, env }, capture, optionSignal,
      capture === log.append && passwords.length ? (append) => redactLogStream(append, passwords) : undefined);
  }

  async function retire(handle) {
    await processes.stop(handle);
    await run.retireProcess(handle.identity);
    await processes.forget(handle, run.workPath);
  }

  async function waitCommand(handle, duration, optionSignal) {
    const deadline = AbortSignal.timeout(duration);
    const stop = AbortSignal.any([optionSignal, deadline]);
    const interrupted = Promise.withResolvers();
    const abort = () => interrupted.resolve(null);
    stop.addEventListener('abort', abort, { once: true });
    if (stop.aborted) abort();
    try {
      const result = await Promise.race([handle.exit, interrupted.promise]);
      optionSignal.throwIfAborted();
      return result;
    } finally {
      stop.removeEventListener('abort', abort);
      await retire(handle);
    }
  }

  async function runJob(workload, current, settings = {}) {
    const job = jobs.get(workload.id);
    const event = job?.seed ? 'seed' : 'job';
    let result;
    let failure;
    run.emit(event, { job: workload.id, phase: 'start' });
    if (job?.seed) {
      const report = { seed: options.seed ?? job.seed.seed, tables: [] };
      seeds.set(workload.id, report);
      try {
        const database = live.get(job.seed.database);
        if (!database?.id) throw problem('RESOURCE_MISSING', workload.id);
        // The database image's recipe names its seeder. PostgreSQL is the default.
        const target = plan.workloads.find(({ id }) => id === job.seed.database);
        const seeder = matchRecipe(target?.image)?.seeder ?? 'postgres';
        await seedDatabase(seeder, job.seed, report, async (argv, command) => {
          // Only the ownership check takes a turn in the journal's queue. The command runs outside it,
          // so a long statement does not hold up requests that also need the queue.
          const owned = await run.inspectResource('container', database.id, (expected, observed) => {
            if (!observed.running) throw problem('WORKLOAD_EXITED', job.seed.database);
            return expected;
          });
          if (!owned) throw problem('RESOURCE_MISSING', job.seed.database);
          return engine.exec(database.id, owned, argv, command);
        }, signal, job.timeoutMs);
        result = { code: 0 };
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof RunError)) throw error;
        failure = error;
      } finally {
        for (const table of report.tables) {
          table.schema = redact(table.schema);
          table.table = redact(table.table);
          if (table.constraint) table.constraint = redact(table.constraint);
        }
      }
    } else if (workload.run === 'container') {
      result = await waitContainer(workload, current);
    } else {
      const child = await startProcess(workload, 'native', values.argv(workload.argvData, workload), settings, signal);
      result = await waitCommand(child, timeout(job?.timeoutMs, 30_000), signal);
    }
    const code = failure?.code ?? (result?.code === 0 ? null : result ? 'JOB_FAILED' : 'JOB_TIMEOUT');
    jobStates.set(workload.id, {
      status: !code ? 'succeeded' : job?.onFailure === 'warn' ? 'warned' : 'failed',
      exitCode: result?.code, at: clock(), ...(code && { reason: code }),
    });
    // A seed event counts tables by outcome. Names and rows stay in the run summary.
    run.emit(event, { job: workload.id, phase: 'finish', status: jobStates.get(workload.id).status, exitCode: result?.code, code,
      ...(job?.seed && { tables: Object.fromEntries([...Map.groupBy(seeds.get(workload.id).tables, ({ status }) => status)]
        .map(([status, tables]) => [status, tables.length])) }) });
    if (code && job?.onFailure !== 'warn') throw failure ?? problem(code, workload.id, result?.code);
    return !code;
  }

  async function waitContainer(workload, current) {
    const deadline = Date.now() + 30_000;
    do {
      signal.throwIfAborted();
      const state = await run.inspectResource('container', current.id, (expected) => engine.state(current.id, expected));
      if (!state) throw problem('RESOURCE_MISSING', workload.id);
      if (!state.running) return { code: state.exitCode };
      await delay(100, undefined, { signal });
    } while (Date.now() < deadline);
    return null;
  }

  function makeEndpoint(workload, binding) {
    const { protocol, port, host, target } = binding;
    const scheme = workload.endpoint?.scheme ??
      workload.ports.find((item) => item.target === target && item.protocol === protocol)?.appProtocol;
    return {
      workload: workload.id, protocol, host, port, target,
      ...(['http', 'https'].includes(scheme) && { origin: scheme + '://' + host + ':' + port }),
    };
  }

  async function start(workload, previousPort) {
    try {
      await startWorkload(workload, previousPort);
    } catch (error) {
      if (error instanceof RunError) error.step ??= workload.id;
      throw error;
    }
  }

  async function startWorkload(workload, previousPort) {
    signal.throwIfAborted();
    const { id } = workload;
    const current = { generation: randomUUID() };
    if (workload.run === 'container') {
      const launched = await containers.start(workload, dockerHealth(workload, values));
      current.id = launched.id;
      const mapped = launched.publications.map((binding) => makeEndpoint(workload, binding));
      endpoints.set(id, mapped);
      current.endpoint = workload.probe?.kind === 'tcp'
        ? mapped.find(({ protocol }) => protocol === 'tcp') : mapped.find(({ origin }) => origin);
      if (completed.has(id)) {
        await runJob(workload, current);
        return;
      }
    } else if (workload.role === 'job') {
      await runJob(workload);
      return;
    } else {
      current.previousPort = previousPort;
      current.triedPorts = new Set();
      await startNative(workload, current);
    }
    live.set(id, current);
  }

  async function startNative(workload, current) {
    const { id, endpoint } = workload;
    if (endpoint) {
      const port = await automaticPort(new Set([current.previousPort, ...current.triedPorts]));
      current.triedPorts.add(port);
      current.endpoint = makeEndpoint(workload, { port, host: '127.0.0.1', protocol: 'tcp' });
      endpoints.set(id, [current.endpoint]);
    }
    const settings = endpoint ? {
      SBX_HOST: '127.0.0.1', SBX_PORT: String(current.endpoint.port),
    } : {};
    if (fixtureFields(workload).length) {
      current.exports = await privateOutput(tmp, 'fixture');
      settings.SBX_FIXTURE_EXPORTS = current.exports.file;
    }
    current.child = await startProcess(workload, 'native', values.argv(workload.argvData, workload), settings, signal);
    current.settings = settings;
    await delay(45, undefined, { signal });
  }

  async function awaitReadiness(workload, current) {
    if (current.readyAt !== undefined && clock() - current.readyAt < evidenceLifetime && !current.child?.result &&
        !await nativeOwnershipFailure(workload.id, current, supervisionAge)) return;
    while (true) {
      try {
        await untilReady((probeSignal) => inspect(workload, current, probeSignal), workload.id, signal,
          timeout(workload.probe?.timeoutMs, 5_000));
        if (current.exports && !fixtures.has(workload.id)) {
          fixtures.set(workload.id, await loadFixture(current.exports, workload, signal,
            AbortSignal.any([signal, AbortSignal.timeout(timeout(workload.probe?.timeoutMs, 5_000))])));
        }
        if (current.readyAt === undefined) run.emit('probe', { step: workload.id, outcome: 'ready' });
        current.readyAt = clock();
        return;
      } catch (error) {
        // Exit 98 requests a fresh port only before an endpoint has been verified.
        if (!current.triedPorts?.size || current.triedPorts.size >= 3 || current.readyAt !== undefined ||
            error.code !== 'WORKLOAD_EXITED' || error.exitCode !== 98) {
          if (!signal.aborted) run.emit('probe', { step: workload.id, outcome: 'failed', code: error.code });
          throw error;
        }
        await retire(current.child);
        if (current.exports) await rm(current.exports.directory, { recursive: true, force: true });
        await startNative(workload, current);
      }
    }
  }

  function inspectPublication(id, current, health) {
    return run.inspectResource('container', current.id, (expected, summary) => {
      const currentPorts = (summary.ports ?? []).filter(({ PublicPort }) => PublicPort !== undefined);
      const published = endpoints.get(id) ?? [];
      if (summary.running && (currentPorts.length !== published.length || published.some((binding) =>
        !currentPorts.some((port) => binding.port === port.PublicPort && binding.host === port.IP &&
          binding.target === port.PrivatePort && binding.protocol === port.Type)))) {
        return { changedPublication: true };
      }
      return health && summary.running ? engine.state(current.id, expected) : summary;
    });
  }

  async function inspect(workload, current, attempt) {
    const { id, probe } = workload;
    if (current.child?.result) {
      return problem('WORKLOAD_EXITED', id, current.child.result.code);
    }
    if (current.id) {
      const health = probe?.kind === 'argv' || probe && !probe.kind && !probe.disabled && probe.test?.[0] !== 'NONE';
      const visible = await inspectPublication(id, current, health);
      if (!visible || visible.changedPublication) return problem('RESOURCE_MISSING', id);
      if (!visible.running) return problem('WORKLOAD_EXITED', id, visible.exitCode);
      if (health && visible.health !== 'healthy') return problem('PROBE_FAILED', id);
    }
    const ownership = await nativeOwnershipFailure(id, current,
      current.readyAt === undefined ? 0 : supervisionAge);
    if (ownership) return ownership;
    if (current.child || ['http', 'tcp'].includes(probe?.kind)) {
      const failure = await probeEndpoint(workload, current, values, attempt);
      if (failure) return problem(failure, id);
    }
    if (probe?.kind === 'argv' && current.child) {
      let result;
      try {
        const child = await startProcess(workload, 'probe', values.argv(probe.argv, workload), current.settings, attempt);
        result = await waitCommand(child, timeout(probe.timeoutMs, 1_000), attempt);
      } catch {
        signal.throwIfAborted();
      }
      if (result?.code !== 0) return problem('PROBE_FAILED', id);
    }
    if (current.child?.result) return problem('WORKLOAD_EXITED', id, current.child.result.code);
    return null;
  }

  async function nativeOwnershipFailure(id, current, maxAge = 0) {
    if (!current.child || !current.endpoint) return;
    try {
      if (await verifyListener(current.child, current.endpoint.port, signal, maxAge)) {
        current.ownershipFailure = undefined;
        return;
      }
      current.ownershipFailure = problem(ownershipCode, id);
    } catch {
      current.ownershipFailure = Object.assign(problem(ownershipCode, id), { unavailable: true });
    }
    return current.ownershipFailure;
  }

  async function endpointFor(id, maxAge = forwardAge) {
    const current = live.get(id);
    const endpoint = endpoints.get(id)?.find(({ protocol }) => protocol === 'tcp');
    if (!current || !endpoint || current.readyAt === undefined || current.child?.result) return undefined;
    const stillCurrent = () => !signal.aborted && live.get(id) === current && !current.child?.result &&
      !current.ownershipFailure;
    const ownership = await nativeOwnershipFailure(id, current, maxAge);
    if (ownership) throw ownership;
    if (!stillCurrent()) return undefined;
    if (current.id) {
      // Concurrent requests can share an in-flight Docker identity inspection.
      current.publicationCheck ??= inspectPublication(id, current, false).finally(() => {
        current.publicationCheck = undefined;
      });
      const visible = await current.publicationCheck;
      if (!visible?.running || !stillCurrent()) return undefined;
    }
    return { ...endpoint, current: stillCurrent, failure: () => current.ownershipFailure?.code };
  }

  async function launchListeners() {
    for (const listener of plan.instance.listeners) {
      signal.throwIfAborted();
      const { id, tls, location } = listener;
      let output;
      if (tls.provider) {
        output = await privateOutput(tmp, 'tls');
        const provider = { id, location, cwd: '.', environment: [] };
        const handle = await startProcess(provider, 'certificateProvider', values.argv(tls.provider.argv, provider),
          { SBX_TLS_DIR: output.directory, SBX_TLS_OUTPUT: output.file }, signal);
        const result = await waitCommand(handle, 15_000, signal);
        if (result?.code !== 0) throw new RunError('TLS_PROVIDER', 'The certificate provider did not complete successfully.',
          { step: id, location, exitCode: result?.code });
      }
      const material = await listenerTLS(listener, root, output);
      listeners.set(id, await startGateway(listener, plan.routes, run, material,
        (target) => endpointFor(routeTargets.get(target)), signal));
    }
  }

  async function executeChecks(batchSignal) {
    try {
      await configurationStillApproved();
    } catch {
      throw new RunError('CHECK_APPROVAL', 'The run plan or grant changed.');
    }
    // Checks judge the run as it is now, including what they reach through a listener.
    for (const [id, current] of live) {
      if (current.readyAt !== undefined && !current.child?.result) await nativeOwnershipFailure(id, current);
    }
    const checks = [];
    for (const check of plan.checks) {
      batchSignal.throwIfAborted();
      const deadline = AbortSignal.timeout(checkTimeout(check.timeoutMs));
      const attempt = AbortSignal.any([batchSignal, deadline]);
      let result;
      try {
        if (check.argv) {
          const direct = new Set([...check.argv, ...Object.values(check.environment)].flatMap(references)
            .filter(({ phase, target }) => phase === 'hostEndpoint' && workloads.get(target)?.run === 'native')
            .map(({ target }) => target));
          for (const id of direct) {
            // No endpoint means the workload is gone or not ready; a lost one throws its own code.
            if (!await endpointFor(id, 0)) throw problem('CHECK_UNAVAILABLE', id);
          }
          const workload = { id: check.id, location: check.location, cwd: '.',
            environment: Object.entries(check.environment).map(([key, value]) => ({ key, value, location: check.location })) };
          const child = await startProcess(workload, 'check', values.argv(check.argv, workload), {}, attempt);
          const exit = await waitCommand(child, checkTimeout(check.timeoutMs), attempt);
          result = exit?.code === 0 ? { exitCode: 0 }
            : exit ? { code: 'CHECK_EXIT', exitCode: exit.code } : { code: 'CHECK_TIMEOUT' };
        } else {
          result = await httpAssertion(check, values, ({ phase, target }) =>
            phase === 'listener' ? listeners.get(target) : endpointFor(target, 0), attempt, run);
        }
      } catch (error) {
        batchSignal.throwIfAborted();
        result = { code: [ownershipCode, 'CHECK_BODY_LIMIT'].includes(error.code) ? error.code :
          deadline.aborted ? 'CHECK_TIMEOUT' : 'CHECK_UNAVAILABLE' };
      }
      checks.push({ id: check.id, kind: check.argv ? 'argv' : 'http', status: result.code ? 'failed' : 'passed',
        ...result, ...(result.code && { location: check.location }) });
    }
    run.emit('check', { checks: checks.map(({ id, status, code }) => ({ id, status, code })) });
    return checks;
  }

  async function health() {
    try {
      if (buildGeneration) {
        for (const path of outputs) {
          const info = await lstat(path).catch((error) => {
            if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          });
          if (!info || !info.isFile() && !info.isDirectory() || await realpath(path) !== path) {
            return problem('RESOURCE_MISSING', 'build-output');
          }
        }
      }
      for (const { kind, id } of run.resources()) {
        if (kind === 'container') continue;
        if (!await run.inspectResource(kind, id)) return problem('RESOURCE_MISSING', kind);
      }
      const failures = await Promise.all([...live].map(([id, current]) => inspect(workloads.get(id), current,
        AbortSignal.any([signal, AbortSignal.timeout(timeout(workloads.get(id).probe?.timeoutMs, 1_000))]))));
      return failures.find(Boolean);
    } catch (error) {
      if (signal.aborted) return null;
      return problem('RESOURCE_UNKNOWN', error.step);
    }
  }

  async function checkDependencies(workload) {
    for (const edge of edgesOf(workload)) {
      const id = targetOf(edge);
      const job = jobStates.get(id);
      if (job) {
        if (!['succeeded', 'skipped'].includes(job.status)) throw problem('DEPENDENCY_FAILED', workload.id);
        continue;
      }
      const provider = live.get(id);
      if (!provider) throw problem('RESOURCE_MISSING', workload.id);
      if (edge.condition === 'healthy' || workload.references.includes(edge)) {
        await awaitReadiness(workloads.get(id), provider);
      }
    }
  }

  async function signatures() {
    const buildsNow = new Map();
    const watchesNow = new Map();
    for (const build of builds) {
      buildsNow.set(build.id, await fingerprint(root, build.inputs, [...outputs, ...build.exclude]));
    }
    for (const id of watched) {
      watchesNow.set(id, await fingerprint(root, workloads.get(id).watch.map((path) => join(root, path)), outputs));
    }
    return { buildsNow, watchesNow };
  }

  function buildSelection(ids) {
    return builds.filter((build) => {
      if (edgesOf(workloads.get(build.id)).some((edge) => ids.has(targetOf(edge)))) ids.add(build.id);
      return ids.has(build.id);
    });
  }

  async function buildBatch(ids, known, initial) {
    if (!ids.size) return;
    const selected = buildSelection(ids);
    const built = selected.map(({ id }) => id);
    run.emit('build', { phase: 'start', builds: built, initial });
    if (!initial) await publish('degraded', 'BUILD_PENDING');
    try {
      await withBuildLock(root, async () => {
        let before = known;
        while (true) {
          signal.throwIfAborted();
          const after = new Map();
          let success = true;
          const release = await outputTransaction(root, selected.flatMap((build) => build.outputs), join(tmp, 'build-backup'),
            async (stage) => {
              for (const { id } of selected) {
                const workload = workloads.get(id);
                await checkDependencies(workload);
                if (!await runJob(workload, undefined, { SBX_BUILD_STAGE: stage })) { success = false; break; }
              }
              for (const build of selected) {
                after.set(build.id, await fingerprint(root, build.inputs, [...outputs, ...build.exclude]));
              }
              return success && selected.every(({ id }) => before.get(id) === after.get(id));
            });
          if (release) {
            buildGeneration++;
            for (const build of selected) {
              failedBuilds.delete(build.id);
              lastBuild.set(build.id, after.get(build.id));
              if (!initial) for (const id of build.consumers) pendingRestarts.add(id);
            }
            buildFailure = undefined;
            run.emit('build', { phase: 'finish', builds: built, outcome: 'succeeded', buildGeneration });
            return;
          }
          if (!success) throw new RunError('BUILD_FAILED', 'A build completed unsuccessfully.');
          before = after;
          await delay(120, undefined, { signal });
        }
      });
    } catch (error) {
      buildFailure = error;
      run.emit('build', { phase: 'finish', builds: built, outcome: signal.aborted ? 'cancelled' : 'failed', code: error.code });
      if (initial && error.code !== 'BUILD_FAILED') throw error;
      for (const { id } of selected) {
        failedBuilds.add(id);
        if (error.code !== 'BUILD_BUSY') lastBuild.set(id, known.get(id));
      }
      if (initial && selected.some(({ id, consumers }) => jobStates.get(id).status !== 'succeeded' && consumers.length)) {
        throw problem('DEPENDENCY_FAILED', selected.find(({ id }) => jobStates.get(id).status !== 'succeeded').consumers[0]);
      }
    }
  }

  async function restartPending() {
    const restarting = reloadClosure(pendingRestarts);
    const previousPorts = new Map();
    for (const { id } of restarting.toReversed()) {
      const current = live.get(id);
      if (current) {
        previousPorts.set(id, current.endpoint?.port);
        live.delete(id);
        endpoints.delete(id);
        fixtures.delete(id);
        await retire(current.child);
        if (current.exports) await rm(current.exports.directory, { recursive: true, force: true });
      }
    }
    for (const workload of restarting) {
      await checkDependencies(workload);
      await start(workload, previousPorts.get(workload.id));
    }
    for (const workload of restarting) await awaitReadiness(workload, live.get(workload.id));
    pendingRestarts.clear();
  }

  async function reload() {
    const { buildsNow, watchesNow } = await signatures();
    const changed = [...buildsNow].filter(([id, value]) => lastBuild.get(id) !== value).map(([id]) => id);
    const changedWatches = [...watchesNow].filter(([id, value]) => lastWatch.get(id) !== value).map(([id]) => id);
    if (!changed.length && !changedWatches.length) {
      pendingBuild = undefined;
      return;
    }
    const key = JSON.stringify([toObject(buildsNow), toObject(watchesNow)]);
    if (pendingBuild?.key !== key) {
      pendingBuild = { key, at: clock() };
      return;
    }
    if (clock() - pendingBuild.at < 120) return;
    await configurationStillApproved();
    lastWatch = watchesNow;
    for (const id of changedWatches) pendingRestarts.add(id);
    if (changed.length) await buildBatch(new Set([...changed, ...failedBuilds]), buildsNow, false);
    if (!buildFailure && pendingRestarts.size) await restartPending();
    reloadFailure = undefined;
  }

  try {
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(tmp, { mode: 0o700 })]);
    if (plan.identities?.length) await run.saveIdentities(values.identities);
    await launchListeners();
    await containers.prepare(order.filter(({ run }) => run === 'container'));
    const first = await signatures();
    lastWatch = first.watchesNow;
    await buildBatch(new Set(builds.map(({ id }) => id)), first.buildsNow, true);
    for (const workload of order) {
      if (workload.stage === 'build' || workload.stage === 'afterReady') continue;
      await checkDependencies(workload);
      await start(workload);
    }
    for (const [id, current] of live) await awaitReadiness(workloads.get(id), current);
    const failure = await health();
    if (failure) throw failure;
    const afterReady = order.filter(({ stage }) => stage === 'afterReady');
    for (const workload of afterReady) {
      await checkDependencies(workload);
      await start(workload);
    }
    if (afterReady.length) {
      const current = await health();
      if (current) throw current;
    }
    signal.throwIfAborted();
    const status = buildFailure ? 'degraded' : 'ready';
    stopChecks = await openCheckControl(run, signal, executeChecks);
    signal.throwIfAborted();
    await publish(status, buildFailure ? 'BUILD_FAILED' : null);
    await onReady?.({
      version: runVersion, id: run.id, generation: run.generation, status,
      revision: plan.inventory.tree.git?.revision ?? null, ...lastSummary,
    });
    await captureContainerLogs();
    let probed = '';
    while (!signal.aborted) {
      await delay(pollMs, undefined, { signal });
      try {
        await reload();
      } catch (error) {
        if (signal.aborted) break;
        reloadFailure = error;
      }
      const evidence = await health();
      const observed = evidence ? evidence.code + ' ' + evidence.step : '';
      if (observed !== probed && !signal.aborted) {
        probed = observed;
        run.emit('probe', { step: evidence?.step, outcome: evidence ? 'failed' : 'ready', code: evidence?.code });
      }
      const buildReason = buildFailure?.code === 'BUILD_RESTORE_PENDING' ? buildFailure.code : buildFailure && 'BUILD_FAILED';
      const reason = buildReason ?? reloadFailure?.code ?? evidence?.code;
      await publish(reason === 'RESOURCE_UNKNOWN' || reason === ownershipCode && evidence?.unavailable
        ? 'unknown' : reason ? 'degraded' : 'ready', reason, evidence?.step);
      await captureContainerLogs();
    }
  } catch (error) {
    if (!signal.aborted) {
      await publish('failed', error.code ?? 'RUN_START_FAILED', error.step).catch(() => {});
      throw error;
    }
    if (seeds.size && !lastSummary) await publish('starting', 'RUN_CANCELLED');
  } finally {
    cancel.abort();
    await Promise.all([stopChecks?.(), ...[...listeners.values()].map(({ close }) => close())]);
    await control;
    await captureContainerLogs(true);
  }
  if (controlFailure) throw controlFailure;
}
