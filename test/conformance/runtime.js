export { capabilityMethods } from '../../src/conformance/runtime.js';
import { runtimeChecks } from '../../src/conformance/runtime.js';
import { register } from './register.js';

/** Registers the runtime port's conformance tests with `node:test`. The checks live in src/conformance/runtime.js. */
export const runtimeConformance = (name, options) => register(runtimeChecks(name, options));
