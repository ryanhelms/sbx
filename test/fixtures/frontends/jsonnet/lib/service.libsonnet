// One native service. The name fills the run-time references.
function(name) {
  run: 'native',
  argv: ['node', 'serve.js', '${services.%s.hostPort}' % name, '${inputs.greeting}'],
  cwd: '.',
  endpoint: { port: 'auto' },
  probe: { kind: 'http', url: '${services.%s.origin}/ready' % name },
  workload: {},
}
