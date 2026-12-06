import { sourceChecks } from '../../src/conformance/source.js';
import { register } from './register.js';

/** Registers the source reader port's conformance tests with `node:test`. The checks live in src/conformance/source.js. */
export const sourceConformance = (name, options) => register(sourceChecks(name, options));
