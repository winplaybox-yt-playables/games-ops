#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { getGoogleAccessToken } from './google_oauth.mjs';

const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const PAGE_SIZE = 300;

function documentRoot(projectId) {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
}

function relativeDocumentPath(fullName, projectId) {
  const prefix = `projects/${projectId}/databases/(default)/documents/`;
  if (!fullName.startsWith(prefix)) throw new Error('Firestore returned an unexpected document.');
  return fullName.slice(prefix.length);
}

async function beginReadOnlyTransaction(rootUrl, accessToken, fetchImpl) {
  const response = await fetchImpl(`${rootUrl}:beginTransaction`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ options: { readOnly: {} } }),
  });
  if (!response.ok) throw new Error(`Firestore beginTransaction failed (${response.status}).`);
  const body = await response.json();
  if (typeof body?.transaction !== 'string' || body.transaction.length === 0) {
    throw new Error('Firestore beginTransaction response was invalid.');
  }
  return body.transaction;
}

async function listCollectionDocuments(
  rootUrl,
  parentPath,
  collectionId,
  accessToken,
  transaction,
  fetchImpl,
) {
  const documents = [];
  let pageToken = '';
  const encodedCollection = collectionId.split('/').map(encodeURIComponent).join('/');
  const basePath = parentPath
    ? `${rootUrl}/${parentPath.split('/').map(encodeURIComponent).join('/')}/${encodedCollection}`
    : `${rootUrl}/${encodedCollection}`;

  while (true) {
    const params = new URLSearchParams({ pageSize: String(PAGE_SIZE), showMissing: 'true' });
    if (transaction) params.set('transaction', transaction);
    if (pageToken) params.set('pageToken', pageToken);
    const response = await fetchImpl(`${basePath}?${params}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (response.status === 404) break;
    if (!response.ok) throw new Error(`Firestore listDocuments failed (${response.status}).`);
    const body = await response.json();
    if (Array.isArray(body.documents)) documents.push(...body.documents);
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return documents;
}

async function listSubcollectionIds(rootUrl, documentPath, accessToken, fetchImpl) {
  const ids = [];
  let pageToken = '';
  const encodedDocument = documentPath.split('/').map(encodeURIComponent).join('/');
  const url = `${rootUrl}/${encodedDocument}:listCollectionIds`;
  while (true) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        pageSize: PAGE_SIZE,
        ...(pageToken ? { pageToken } : {}),
      }),
    });
    if (response.status === 404) break;
    if (!response.ok) throw new Error(`Firestore listCollectionIds failed (${response.status}).`);
    const body = await response.json();
    if (Array.isArray(body.collectionIds)) ids.push(...body.collectionIds);
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return ids;
}

function requireNames(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must contain at least one collection.`);
  }
  if (value.some((name) => typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(name))) {
    throw new Error(`${label} contains an invalid collection name.`);
  }
  if (new Set(value).size !== value.length) {
    throw new Error(`${label} must not contain duplicate collections.`);
  }
  return value;
}

function requireOptionalNames(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  if (value.some((name) => typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(name))) {
    throw new Error(`${label} contains an invalid collection name.`);
  }
  if (new Set(value).size !== value.length) {
    throw new Error(`${label} must not contain duplicate collections.`);
  }
  return value;
}

export async function exportFirestore({
  projectId,
  collections,
  subcollectionParents = [],
  atomicCollections = [],
  accessToken,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
}) {
  if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]+$/.test(projectId)) {
    throw new Error('A valid projectId is required.');
  }
  requireNames(collections, 'collections');
  requireOptionalNames(subcollectionParents, 'subcollectionParents');
  requireOptionalNames(atomicCollections, 'atomicCollections');
  const collectionSet = new Set(collections);
  if (atomicCollections.some((name) => !collectionSet.has(name))) {
    throw new Error('Atomic collections must be included in collections.');
  }
  if (subcollectionParents.some((name) => !collectionSet.has(name))) {
    throw new Error('Subcollection parents must be included in collections.');
  }
  if (!accessToken) throw new Error('accessToken is required.');

  const rootUrl = documentRoot(projectId);
  const documents = [];
  const countsByCollection = Object.fromEntries(collections.map((name) => [name, 0]));
  const atomicSet = new Set(atomicCollections);
  const parentSet = new Set(subcollectionParents);

  async function walkCollection(parentPath, collectionId, transaction, checkSubcollections) {
    const rows = await listCollectionDocuments(
      rootUrl,
      parentPath,
      collectionId,
      accessToken,
      transaction,
      fetchImpl,
    );
    for (const row of rows) {
      if (typeof row?.name !== 'string') continue;
      const path = relativeDocumentPath(row.name, projectId);
      const isDocument = row.createTime !== undefined || row.fields !== undefined;
      if (isDocument) {
        documents.push({
          path,
          fields: row.fields ?? {},
          createTime: row.createTime ?? null,
          updateTime: row.updateTime ?? null,
        });
        const topLevelCollection = path.split('/')[0];
        countsByCollection[topLevelCollection] = (countsByCollection[topLevelCollection] ?? 0) + 1;
      }
      if (checkSubcollections) {
        const subcollections = await listSubcollectionIds(rootUrl, path, accessToken, fetchImpl);
        for (const subcollection of subcollections) {
          await walkCollection(path, subcollection, transaction, false);
        }
      }
    }
  }

  const atomic = collections.filter((name) => atomicSet.has(name));
  if (atomic.length > 0) {
    const transaction = await beginReadOnlyTransaction(rootUrl, accessToken, fetchImpl);
    for (const collectionId of atomic) {
      await walkCollection('', collectionId, transaction, parentSet.has(collectionId));
    }
  }
  for (const collectionId of collections.filter((name) => !atomicSet.has(name))) {
    await walkCollection('', collectionId, '', parentSet.has(collectionId));
  }

  documents.sort((left, right) => left.path.localeCompare(right.path));
  return {
    schemaVersion: 1,
    exportedAt: now(),
    projectId,
    collections: [...collections],
    documentCount: documents.length,
    countsByCollection,
    documents,
  };
}

export function writeBackupFile(outputPath, bundle) {
  mkdirSync(dirname(outputPath), { recursive: true });
  const json = Buffer.from(JSON.stringify(bundle), 'utf8');
  const contents = outputPath.endsWith('.gz') ? gzipSync(json, { level: 9 }) : json;
  writeFileSync(outputPath, contents);
  return contents.length;
}

function parseList(value) {
  return value.split(',').map((name) => name.trim()).filter(Boolean);
}

export function parseArgs(argv) {
  const args = {
    project: '',
    collections: [],
    subcollectionParents: [],
    atomicCollections: [],
    out: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (flag === '--project') args.project = value;
    else if (flag === '--collections') args.collections = parseList(value);
    else if (flag === '--subcollection-parents') args.subcollectionParents = parseList(value);
    else if (flag === '--atomic-collections') args.atomicCollections = parseList(value);
    else if (flag === '--out') args.out = value;
    else throw new Error(`Unknown argument: ${flag}`);
    index += 1;
  }
  if (!args.project || args.collections.length === 0 || !args.out) {
    throw new Error('--project, --collections, and --out are required.');
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serviceAccountJson = process.env.FIRESTORE_SA_JSON;
  if (!serviceAccountJson) throw new Error('FIRESTORE_SA_JSON is required.');
  const accessToken = await getGoogleAccessToken(serviceAccountJson, FIRESTORE_SCOPE);
  const bundle = await exportFirestore({
    projectId: args.project,
    collections: args.collections,
    subcollectionParents: args.subcollectionParents,
    atomicCollections: args.atomicCollections,
    accessToken,
  });
  const bytes = writeBackupFile(args.out, bundle);
  console.log(JSON.stringify({
    event: 'firestore_backup_complete',
    documentCount: bundle.documentCount,
    countsByCollection: bundle.countsByCollection,
    bytes,
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Firestore backup failed.');
    process.exitCode = 1;
  });
}
