import { compilePlan } from '../plan/compiler.js';
import { RunError } from './errors.js';
import { missingCapabilities, runtimeProviders } from './providers.js';

export async function doctor(options) {
  const plan = await compilePlan(options);
  const prerequisites = [{
    id: 'node', version: process.version, required: '24.x',
    ...(process.versions.node.startsWith('24.') ? { status: 'ready' } : { status: 'missing', code: 'NODE_UNSUPPORTED' }),
  }];
  const usesNative = plan.capabilities.native.length || plan.checks.some(({ argv }) => argv) ||
    plan.instance.listeners.some(({ tls }) => tls.provider) ||
    plan.capabilities.probes.some(({ probe }) => probe.argv);
  if (usesNative) {
    prerequisites.push({
      id: 'native', platform: process.platform,
      ...(['darwin', 'linux'].includes(process.platform)
        ? { status: 'ready' } : { status: 'missing', code: 'NATIVE_PLATFORM_UNSUPPORTED' }),
    });
  }
  if (plan.capabilities.containers.length) {
    const socket = options['docker-socket'];
    if (socket === undefined) {
      prerequisites.push({ id: 'docker', status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' });
    } else {
      const engine = runtimeProviders.get('docker').open({ socket });
      try {
        await engine.identify();
        const missing = missingCapabilities(plan, engine);
        prerequisites.push(missing.length
          ? { id: 'docker', status: 'missing', code: 'PROVIDER_CAPABILITY', missing }
          : { id: 'docker', status: 'ready' });
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        prerequisites.push({ id: 'docker', status: 'missing', code: error.code, message: error.message });
      } finally {
        engine.close();
      }
    }
  }
  return { version: 1, tree: plan.inventory.tree, profile: plan.profile, prerequisites };
}
