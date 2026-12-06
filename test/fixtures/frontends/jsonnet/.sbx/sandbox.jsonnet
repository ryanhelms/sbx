local service = import '../lib/service.libsonnet';
{
  apiVersion: 'sandbox/v1alpha1',
  source: { kind: 'overlay' },
  inputs: { greeting: { type: 'string', default: 'hello' } },
  services: {
    press: service('press'),
    scale: service('scale') { needs: ['press'] },
  },
}
