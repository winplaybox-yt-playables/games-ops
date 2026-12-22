#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { loadGames } from './validate_games.mjs';

const FEATURES = ['catalogue', 'backup', 'quota', 'content'];

export function selectGames(games, feature, selectedGame = '') {
  if (!FEATURES.includes(feature)) throw new Error(`Unknown feature: ${feature}`);
  const enabled = games.filter((game) => game[feature]?.enabled === true);
  if (!selectedGame) return enabled;
  const game = games.find((entry) => entry.id === selectedGame);
  if (!game) throw new Error(`Unknown game: ${selectedGame}`);
  if (game[feature]?.enabled !== true) {
    throw new Error(`Feature "${feature}" is not enabled for game "${selectedGame}".`);
  }
  return [game];
}

function parseArgs(argv) {
  const args = { feature: '', game: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1];
    if (argv[index] === '--feature' && value) {
      args.feature = value;
      index += 1;
    } else if (argv[index] === '--game' && value) {
      args.game = value;
      index += 1;
    } else {
      throw new Error(`Invalid argument: ${argv[index]}`);
    }
  }
  if (!args.feature) throw new Error('--feature is required.');
  return args;
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const games = selectGames(loadGames(), args.feature, args.game);
    console.log(JSON.stringify({ include: games.map((game) => ({ game })) }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
