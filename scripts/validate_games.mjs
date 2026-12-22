#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(readFileSync(join(root, 'schema/game.schema.json'), 'utf8'));

function typeMatches(value, type) {
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  return false;
}

function matchesSchema(value, candidate) {
  return validateValue(value, candidate, '$', []).length === 0;
}

function validateValue(value, currentSchema, path, errors) {
  if (currentSchema.type && !typeMatches(value, currentSchema.type)) {
    errors.push(`${path} must be ${currentSchema.type}`);
    return errors;
  }
  if (currentSchema.enum && !currentSchema.enum.includes(value)) {
    errors.push(`${path} must be one of ${currentSchema.enum.join(', ')}`);
  }
  if ('const' in currentSchema && value !== currentSchema.const) {
    errors.push(`${path} must equal ${JSON.stringify(currentSchema.const)}`);
  }
  if (typeof value === 'string') {
    if (currentSchema.minLength && value.length < currentSchema.minLength) {
      errors.push(`${path} must not be empty`);
    }
    if (currentSchema.pattern && !new RegExp(currentSchema.pattern).test(value)) {
      errors.push(`${path} has an invalid format`);
    }
  }
  if (Number.isInteger(value) && currentSchema.minimum !== undefined && value < currentSchema.minimum) {
    errors.push(`${path} must be at least ${currentSchema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (currentSchema.minItems && value.length < currentSchema.minItems) {
      errors.push(`${path} must contain at least ${currentSchema.minItems} item(s)`);
    }
    if (currentSchema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      errors.push(`${path} must not contain duplicate items`);
    }
    if (currentSchema.items) {
      value.forEach((item, index) => validateValue(item, currentSchema.items, `${path}[${index}]`, errors));
    }
  }
  if (typeMatches(value, 'object')) {
    for (const required of currentSchema.required ?? []) {
      if (!(required in value)) errors.push(`${path}.${required} is required`);
    }
    for (const key of Object.keys(value)) {
      if (!(key in (currentSchema.properties ?? {}))) {
        if (currentSchema.additionalProperties === false) errors.push(`${path}.${key} is not allowed`);
        continue;
      }
      validateValue(value[key], currentSchema.properties[key], `${path}.${key}`, errors);
    }
  }
  for (const alternative of currentSchema.allOf ?? []) {
    if (!alternative.if || matchesSchema(value, alternative.if)) {
      if (alternative.then) validateValue(value, alternative.then, path, errors);
    }
  }
  return errors;
}

export function validateGame(game, filename, currentSchema = schema) {
  const errors = validateValue(game, currentSchema, '$', []);
  const expectedId = filename.replace(/\.json$/i, '');
  if (game?.id !== expectedId) errors.push(`$.id must match filename "${expectedId}"`);
  if (typeof game?.secretPrefix !== 'string' || !/^[A-Z0-9_]+$/.test(game.secretPrefix)) {
    errors.push('$.secretPrefix must match ^[A-Z0-9_]+$');
  }
  if (game?.toolchain === 'flutter' && typeof game.flutterVersion !== 'string') {
    errors.push('$.flutterVersion is required for the Flutter toolchain');
  }
  if (game?.catalogue?.enabled) {
    const parts = String(game.catalogue.emitCommand ?? '').split('/');
    if (parts.includes('..') || parts.includes('.')) {
      errors.push('$.catalogue.emitCommand must stay within the game repository');
    }
  }
  if (game?.content) {
    for (const [field, value] of [
      ['buildCommand', game.content.buildCommand],
      ['signScript', game.content.signScript],
    ]) {
      const parts = typeof value === 'string' ? value.split('/') : [];
      if (parts.includes('..') || parts.includes('.')) {
        errors.push(`$.content.${field} must stay within the game repository`);
      }
    }
  }
  const collections = new Set(game?.backup?.collections ?? []);
  for (const collection of game?.backup?.atomicCollections ?? []) {
    if (!collections.has(collection)) {
      errors.push(`$.backup.atomicCollections must be included in collections`);
      break;
    }
  }
  for (const parent of game?.backup?.subcollectionParents ?? []) {
    if (!collections.has(parent)) {
      errors.push('$.backup.subcollectionParents must be included in collections');
      break;
    }
  }
  return errors;
}

export function loadGames(gamesDir = join(root, 'games')) {
  const files = readdirSync(gamesDir).filter((name) => name.endsWith('.json')).sort();
  if (files.length === 0) throw new Error('No game registry entries found.');
  const games = [];
  const errors = [];
  for (const filename of files) {
    let game;
    try {
      game = JSON.parse(readFileSync(join(gamesDir, filename), 'utf8'));
    } catch {
      errors.push(`${filename}: invalid JSON`);
      continue;
    }
    const gameErrors = validateGame(game, filename);
    if (gameErrors.length > 0) {
      errors.push(...gameErrors.map((message) => `${filename}: ${message}`));
    } else {
      games.push(game);
    }
  }
  if (errors.length > 0) throw new Error(errors.join('\n'));
  return games;
}

function main() {
  try {
    const games = loadGames();
    console.log(`Validated ${games.length} game configuration(s).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
