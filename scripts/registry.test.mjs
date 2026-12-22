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

test('selects only enabled games and honors an optional game filter', () => {
  const other = {
    ...game,
    id: 'second',
    catalogue: { ...game.catalogue, enabled: false },
    quota: { enabled: true },
  };
  assert.deepEqual(selectGames([game, other], 'catalogue'), [game]);
  assert.deepEqual(selectGames([game, other], 'quota', 'second'), [other]);
  assert.throws(() => selectGames([game], 'backup', 'missing'), /Unknown game/);
  assert.throws(() => selectGames([game], 'quota', 'sample'), /not enabled/);
});
