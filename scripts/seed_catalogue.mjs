#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { getGoogleAccessToken } from './google_oauth.mjs';

const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
export const MAX_BATCH_SIZE = 200;

function parseServiceAccount(serviceAccountJson) {
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(serviceAccountJson);
  } catch {
    throw new Error('FIRESTORE_SA_JSON must contain valid service-account JSON.');
  }
  if (
    serviceAccount === null ||
    typeof serviceAccount !== 'object' ||
    typeof serviceAccount.project_id !== 'string' ||
    typeof serviceAccount.client_email !== 'string' ||
    typeof serviceAccount.private_key !== 'string'
  ) {
    throw new Error('FIRESTORE_SA_JSON is missing required service-account fields.');
  }
  return serviceAccount;
}

export function parseDocuments(input) {
  const documents = input
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line, index) => {
      let document;
      try {
        document = JSON.parse(line);
      } catch {
        throw new Error(`Invalid catalogue JSON on line ${index + 1}.`);
      }
      if (
        document === null ||
        typeof document !== 'object' ||
        typeof document.id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,150}$/.test(document.id) ||
        document.fields === null ||
        typeof document.fields !== 'object' ||
        Array.isArray(document.fields)
      ) {
        throw new Error(`Invalid catalogue document on line ${index + 1}.`);
      }
      return { id: document.id, fields: document.fields };
    });
  const ids = new Set();
  for (const document of documents) {
    if (ids.has(document.id)) throw new Error('Catalogue input contains duplicate document IDs.');
    ids.add(document.id);
  }
  return documents;
}

function validateTarget(projectId, collection) {
  if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]+$/.test(projectId)) {
    throw new Error('A valid project ID is required.');
  }
  if (typeof collection !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(collection)) {
    throw new Error('A valid catalogue collection is required.');
  }
}

export async function seedDocuments(
  documents,
  {
    projectId,
    collection,
    serviceAccountJson,
    fetcher = fetch,
    batchSize = MAX_BATCH_SIZE,
  } = {},
) {
  validateTarget(projectId, collection);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new Error(`Batch size must be between 1 and ${MAX_BATCH_SIZE}.`);
  }
  const serviceAccount = parseServiceAccount(serviceAccountJson);
  if (serviceAccount.project_id !== projectId) {
    throw new Error('Service-account project does not match the configured project.');
  }
  if (!Array.isArray(documents)) throw new Error('Catalogue input must be an array.');
  const accessToken = await getGoogleAccessToken(serviceAccountJson, FIRESTORE_SCOPE, fetcher);
  const endpoint =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:batchWrite`;
  let created = 0;
  let skipped = 0;

  for (let offset = 0; offset < documents.length; offset += batchSize) {
    const batch = documents.slice(offset, offset + batchSize);
    const writes = batch.map(({ id, fields }) => ({
      update: {
        name: `projects/${projectId}/databases/(default)/documents/${collection}/${id}`,
        fields,
      },
      currentDocument: { exists: false },
    }));
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ writes }),
    });
    if (!response.ok) throw new Error(`Firestore catalogue batch failed (${response.status}).`);
    const result = await response.json();
    const statuses = result.status ?? writes.map(() => ({ code: 0 }));
    if (!Array.isArray(statuses) || statuses.length !== writes.length) {
      throw new Error('Firestore catalogue batch returned an invalid status list.');
    }
    for (const status of statuses) {
      const code = Number(status?.code ?? 0);
      if (code === 0) created += 1;
      else if (code === 6 || code === 9) skipped += 1;
      else throw new Error(`Firestore catalogue write failed with status ${code}.`);
    }
  }
  return { created, skipped };
}

export function parseArgs(argv) {
  const args = { project: '', collection: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (flag === '--project') args.project = value;
    else if (flag === '--collection') args.collection = value;
    else throw new Error(`Unknown argument: ${flag}`);
    index += 1;
  }
  validateTarget(args.project, args.collection);
  return args;
}

async function readStdin() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serviceAccountJson = process.env.FIRESTORE_SA_JSON;
  if (!serviceAccountJson) throw new Error('FIRESTORE_SA_JSON is required.');
  const documents = parseDocuments(await readStdin());
  const result = await seedDocuments(documents, {
    projectId: args.project,
    collection: args.collection,
    serviceAccountJson,
  });
  process.stderr.write(
    `Catalogue seed complete: ${result.created} created, ${result.skipped} existing.\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Catalogue seed failed.');
    process.exitCode = 1;
  });
}
