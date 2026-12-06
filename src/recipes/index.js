import Ajv from 'ajv';
import schema from '../../schema/recipe-v1alpha1.json' with { type: 'json' };
import { DiscoveryError } from '../errors.js';
import { createRegistry } from '../providers/registry.js';
import postgres from './builtin/postgres.json' with { type: 'json' };
import redis from './builtin/redis.json' with { type: 'json' };

// Extension point 2: recipes are data. A recipe provider is only a place to load them from.
// Adding an image is a new JSON file, checked against schema/recipe-v1alpha1.json, not a code change.
export const recipeProviders = createRegistry('recipe', ['recipes']);

const validate = new Ajv({ allErrors: true, ownProperties: true, strict: true }).compile(schema);

export function checkRecipe(recipe, origin) {
  if (!validate(recipe)) {
    throw new DiscoveryError('RECIPE_INVALID', `The ${origin} recipe does not match the recipe/v1alpha1 schema.`);
  }
  return recipe;
}

recipeProviders.register({ type: 'builtin', recipes: () => [redis, postgres] });

// Later sources (a repo, a pack) slot in ahead of `builtin` once their trust rules exist.
const order = ['builtin'];
let loaded;

export function recipeList() {
  if (loaded) return loaded;
  const seen = new Map();
  const result = [];
  for (const type of order) {
    for (const recipe of recipeProviders.get(type).recipes()) {
      checkRecipe(recipe, type);
      const previous = seen.get(recipe.image);
      if (previous === type) {
        throw new DiscoveryError('RECIPE_CONFLICT', `Two ${type} recipes match the image "${recipe.image}".`);
      }
      if (previous) continue; // An earlier source wins.
      seen.set(recipe.image, type);
      result.push(Object.freeze({ ...recipe, source: type }));
    }
  }
  loaded = Object.freeze(result);
  return loaded;
}

// Matches an official image with or without docker.io/library/, a tag or a digest.
export function isOfficial(image, name) {
  if (!image) return false;
  const normalized = image.replace(/^(?:docker\.io\/)?library\//, '');
  return normalized === name || normalized.startsWith(`${name}:`) || normalized.startsWith(`${name}@`);
}

export function matchRecipe(image) {
  return recipeList().find((recipe) => isOfficial(image, recipe.image));
}

export function listRecipes() {
  return {
    version: 1,
    sources: [...order],
    recipes: recipeList().map(({ image, generated, seeder, source }) => ({
      image, source, generated: generated.map(({ key }) => key), ...(seeder && { seeder }),
    })),
  };
}
