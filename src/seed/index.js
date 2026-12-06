import { createRegistry } from '../providers/registry.js';
import { postgresSeeder } from './postgres.js';
import { seedWith } from './steps.js';

// Extension point 4: seeders by database type. A recipe names its seeder, so the image a seed job
// targets decides which dialect runs. The core keeps the generator, limits and reporting.
export const seeders = createRegistry('seeder', ['connect', 'catalog', 'hasRows', 'keys', 'insert', 'readable', 'excluded']);

seeders.register(postgresSeeder);

export function seedDatabase(type, settings, report, execute, signal, timeoutMs) {
  return seedWith(seeders.get(type), settings, report, execute, signal, timeoutMs);
}
