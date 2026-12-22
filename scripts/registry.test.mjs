import assert from 'node:assert/strict';
import test from 'node:test';
import { selectGames } from './game_matrix.mjs';
import { validateGame } from './validate_games.mjs';

const game = {
  id: 'sample',
  repo: 'example/sample',
  ref: 'main',
  secretPrefix: 'SAMPLE',
  firebaseProjectId: 'sample-project',
  workerName: 'sample-api',
  toolchain: 'flutter',
  flutterVersion: '3.38.x',
  catalogue: { enabled: true, emitCommand: 'tool/ops/emit_catalogue.sh', collection: 'catalogue' },
  content: {
    enabled: true,
    buildCommand: 'tool/ops/build_content.sh',
    signScript: 'tool/sign_manifest.mjs',
    kvNamespaceId: 'e4da7791c4374d8ab985237c1137bee1',
  },
  backup: {
    enabled: true,
    collections: ['users', 'billing_state'],
    subcollectionParents: [],
    atomicCollections: ['billing_state'],
    retentionDays: 30,
  },
  quota: { enabled: false },
};

test('validates registry shape, filename identity, and secret prefixes', () => {
  assert.deepEqual(validateGame(game, 'sample.json'), []);
  assert.ok(validateGame(game, 'other.json').some((error) => error.includes('match filename')));
  assert.ok(validateGame({ ...game, secretPrefix: 'bad-prefix' }, 'sample.json')
    .some((error) => error.includes('secretPrefix')));
});

test('rejects atomic and subcollection collections outside the backup set', () => {
  const invalid = {
    ...game,
    backup: { ...game.backup, atomicCollections: ['missing'] },
  };
  assert.ok(validateGame(invalid, 'sample.json').some((error) => error.includes('atomicCollections')));
});

test('validates content configuration and rejects paths outside the game repository', () => {
  assert.ok(validateGame({ ...game, content: { enabled: true } }, 'sample.json')
    .some((error) => error.includes('buildCommand is required')));
  assert.ok(validateGame({
    ...game,
    content: { ...game.content, kvNamespaceId: 'not-a-namespace' },
  }, 'sample.json').some((error) => error.includes('kvNamespaceId has an invalid format')));
  assert.ok(validateGame({
    ...game,
    content: { ...game.content, signScript: 'tool/../sign.mjs' },
  }, 'sample.json').some((error) => error.includes('signScript must stay within')));
});

test('selects only enabled games and honors an optional game filter', () => {
  const other = {
    ...game,
    id: 'second',
    catalogue: { ...game.catalogue, enabled: false },
    content: { ...game.content, enabled: false },
    quota: { enabled: true },
  };
  assert.deepEqual(selectGames([game, other], 'catalogue'), [game]);
  assert.deepEqual(selectGames([game, other], 'quota', 'second'), [other]);
  assert.deepEqual(selectGames([game, other], 'content'), [game]);
  assert.deepEqual(selectGames([game], 'content', 'sample'), [game]);
  assert.throws(() => selectGames([game], 'backup', 'missing'), /Unknown game/);
  assert.throws(() => selectGames([game], 'quota', 'sample'), /not enabled/);
  assert.throws(() => selectGames([game, other], 'content', 'second'), /not enabled/);
});
