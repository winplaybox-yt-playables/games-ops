#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { getGoogleAccessToken } from './google_oauth.mjs';

const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const MAX_COMMIT_BATCH = 400;

export function loadBackupFile(inputPath) {
  let raw;
  try {
    raw = readFileSync(inputPath);
    const text = inputPath.endsWith('.gz')
      ? gunzipSync(raw).toString('utf8')
      : raw.toString('utf8');
    const parsed = JSON.parse(text);
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed?.documents)) {
      throw new Error('Unsupported backup schema.');
    }
    return parsed;
  } catch {
    throw new Error('Backup file is unreadable or malformed.');
  }
}

function validDocumentPath(path) {
  if (typeof path !== 'string') return false;
  const parts = path.split('/');
  return parts.length >= 2 && parts.length % 2 === 0 && parts.every((part) => part.length > 0);
}

export function applyCollectionPrefix(documentPath, prefix) {
  if (!validDocumentPath(documentPath)) throw new Error('Backup contains an invalid document path.');
  if (prefix && !/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error('Collection prefix is invalid.');
  if (!prefix) return documentPath;
  const parts = documentPath.split('/');
  parts[0] = `${prefix}${parts[0]}`;
  return parts.join('/');
}

export async function restoreFirestore({
  bundle,
  targetProjectId,
  collections,
  collectionPrefix = '',
  dryRun = true,
  accessToken,
  fetchImpl = fetch,
}) {
  if (typeof targetProjectId !== 'string' || !/^[a-z][a-z0-9-]+$/.test(targetProjectId)) {
    throw new Error('A valid targetProjectId is required.');
  }
  if (!Array.isArray(bundle?.documents)) throw new Error('Backup bundle is invalid.');
  if (collectionPrefix && !/^[A-Za-z0-9_-]+$/.test(collectionPrefix)) {
    throw new Error('Collection prefix is invalid.');
  }
  if (collections !== undefined && !Array.isArray(collections)) {
    throw new Error('Collection filter must be an array.');
  }
  const allowed = collections?.length ? new Set(collections) : null;
  const selected = bundle.documents.filter((document) => {
    if (!validDocumentPath(document?.path)) return false;
    const topLevel = document.path.split('/')[0];
    return allowed === null || allowed.has(topLevel);
  });
  const countsByCollection = {};
  for (const document of selected) {
    const name = document.path.split('/')[0];
    countsByCollection[name] = (countsByCollection[name] ?? 0) + 1;
  }

  if (dryRun) {
    return {
      dryRun: true,
      matchedDocuments: selected.length,
      restoredDocuments: 0,
      batches: Math.ceil(selected.length / MAX_COMMIT_BATCH),
      countsByCollection,
    };
  }
  if (!accessToken) throw new Error('accessToken is required when dryRun is false.');

  const commitUrl =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(targetProjectId)}/databases/(default)/documents:commit`;
  const documentRoot = `projects/${targetProjectId}/databases/(default)/documents`;
  let restoredDocuments = 0;
  let batches = 0;
  for (let offset = 0; offset < selected.length; offset += MAX_COMMIT_BATCH) {
    const chunk = selected.slice(offset, offset + MAX_COMMIT_BATCH);
    const writes = chunk.map((document) => ({
      update: {
        name: `${documentRoot}/${applyCollectionPrefix(document.path, collectionPrefix)}`,
        fields: document.fields ?? {},
      },
    }));
    const response = await fetchImpl(commitUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ writes }),
    });
    if (!response.ok) {
      throw new Error(`Firestore restore commit failed with HTTP ${response.status}.`);
    }
    restoredDocuments += chunk.length;
    batches += 1;
  }
  return {
    dryRun: false,
    matchedDocuments: selected.length,
    restoredDocuments,
    batches,
    countsByCollection,
  };
}

function splitCollections(value) {
  const collections = value.split(',').map((name) => name.trim()).filter(Boolean);
  if (collections.length === 0) throw new Error('--collections requires at least one collection.');
  return collections;
}

export function parseArgs(argv) {
  const args = { in: '', project: '', collections: [], prefix: '', apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--apply') {
      args.apply = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (flag === '--in') args.in = value;
    else if (flag === '--project') args.project = value;
    else if (flag === '--collections') args.collections = splitCollections(value);
    else if (flag === '--prefix') args.prefix = value;
    else throw new Error(`Unknown argument: ${flag}`);
    index += 1;
  }
  if (!args.in || !args.project) throw new Error('--in and --project are required.');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bundle = loadBackupFile(args.in);
  let accessToken;
  if (args.apply) {
    const serviceAccountJson = process.env.FIRESTORE_SA_JSON;
    if (!serviceAccountJson) throw new Error('FIRESTORE_SA_JSON is required when --apply is set.');
    accessToken = await getGoogleAccessToken(serviceAccountJson, FIRESTORE_SCOPE);
  }
  const result = await restoreFirestore({
    bundle,
    targetProjectId: args.project,
    collections: args.collections,
    collectionPrefix: args.prefix,
    dryRun: !args.apply,
    accessToken,
  });
  console.log(JSON.stringify({ event: 'firestore_restore_result', ...result }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Firestore restore failed.');
    process.exitCode = 1;
  });
}
