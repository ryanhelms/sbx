// Three Redis containers from one function. `sbx config render --tree jsonnet` prints the JSON.
local cache(memory='64m') = {
  run: 'container',
  workload: { image: 'redis:7' },
  endpoint: { port: 6379 },
  probe: { kind: 'argv', argv: ['redis-cli', 'ping'] },
  engineOptions: { docker: { memory: memory } },
};
{
  apiVersion: 'sandbox/v1alpha1',
  source: { kind: 'overlay' },
  services: {
    sessions: cache(),
    queue: cache('256m'),
    limits: cache(),
  },
}
