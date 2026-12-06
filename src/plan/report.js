import { entries } from './config.js';

const redacted = '[redacted]';

function redactValue(value) {
  if (!value) return undefined;
  if (value.kind === 'literal') return { kind: 'literal', type: value.type, value: redacted };
  if (value.kind === 'template') {
    return { ...value, parts: value.parts.map((part) => typeof part === 'string' ? redacted : part) };
  }
  return value;
}

function redactArgv(argv) {
  return argv?.map((value) => typeof value === 'string' ? redacted : redactValue(value));
}

function redactCommand(command) {
  return Array.isArray(command) ? redactArgv(command) : typeof command === 'string' ? redacted : command;
}

function redactProbe(probe) {
  if (!probe) return undefined;
  const { test, argv, url, ...fields } = probe;
  return { ...fields, test: redactCommand(test), argv: redactArgv(argv), url: redactValue(url) };
}

function redactEndpoint(endpoint) {
  if (!endpoint) return undefined;
  return { ...endpoint, port: endpoint.port === 'auto' ? 'auto' : redactValue(endpoint.port) };
}

function redactListener(listener) {
  const provider = listener.tls?.provider;
  return {
    ...redactEndpoint(listener),
    tls: provider ? { provider: { ...provider, argv: redactArgv(provider.argv) } } : listener.tls,
  };
}

function inventoryReport(inventory) {
  return {
    ...inventory,
    workloads: inventory.workloads.map(({ environment, command, entrypoint, health, ...source }) => ({
      ...source, command: redactCommand(command), entrypoint: redactCommand(entrypoint), health: redactProbe(health),
      environment: environment.map(({ value, ...row }) => value === undefined ? row : { ...row, value: redacted }),
    })),
  };
}

function reportJobs(jobs) {
  return jobs.map((job) => job.seed ? { ...job, seed: { ...job.seed,
    tables: Object.fromEntries(entries(job.seed.tables).map(([name, rule]) =>
      [name, rule.skip === undefined ? rule : { skip: redacted }])),
  } } : job);
}

export function planReport(plan, explain) {
  const { inventory, workloads, inputs, instance, checks, capabilities, issues, ...fields } = plan;
  return {
    ...fields,
    jobs: reportJobs(fields.jobs),
    ...(explain ? { inventory: inventoryReport(inventory) } : {}),
    workloads: workloads.map(({
      origin, argv, argvData, entrypoint, probe, endpoint, outputs, outputValues, environment, ...workload
    }) => ({
      ...workload, argv: redactCommand(argvData ?? argv), entrypoint: redactCommand(entrypoint),
      endpoint: redactEndpoint(endpoint), probe: redactProbe(probe),
      outputs: Object.fromEntries(entries(outputValues).map(([key, output]) => [key, { ...output, value: redactValue(output.value) }])),
      environment: environment.map(({ value, ...row }) => ({ ...row, value: redactValue(value) })),
    })),
    inputs: Object.fromEntries(entries(inputs).map(([key, spec]) => [key, {
      type: spec.type, location: spec.location, sensitive: spec.sensitive ?? false,
      ...(spec.default !== undefined ? { default: redacted } : {}),
      ...(spec.values.length ? { values: spec.values.map(() => redacted) } : {}),
    }])),
    instance: { ...instance, listeners: instance.listeners.map(redactListener) },
    checks: checks.map(({ argv, url, bodyIncludes, environment, ...check }) => ({
      ...check, argv: redactArgv(argv), url: redactValue(url), bodyIncludes: bodyIncludes === undefined ? undefined : redacted,
      environment: Object.fromEntries(entries(environment).map(([key, value]) => [key, redactValue(value)])),
    })),
    capabilities: {
      ...capabilities,
      jobs: reportJobs(capabilities.jobs),
      native: capabilities.native.map((scope) => ({ ...scope, executable: redacted, endpoint: redactEndpoint(scope.endpoint) })),
      listeners: capabilities.listeners.map(redactListener),
      probes: capabilities.probes.map(({ id, probe }) => ({ id, probe: redactProbe(probe) })),
      checks: capabilities.checks.map(({ executable, url, ...scope }) => ({
        ...scope, ...(executable === undefined ? {} : { executable: redacted }), url: redactValue(url),
      })),
    },
  };
}
