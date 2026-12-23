import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  exportFirestore,
  parseArgs as parseBackupArgs,
  writeBackupFile,
} from './firestore_backup.mjs';
import {
  getGoogleAccessToken,
} from './google_oauth.mjs';
import {
  loadBackupFile,
  parseArgs as parseRestoreArgs,
  restoreFirestore,
} from './firestore_restore.mjs';
import {
  checkCloudflareQuota,
  evaluateQuotas,
  parseThreshold,
} from './check_cloudflare_quota.mjs';

const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

test('service-account OAuth exchanges a signed assertion without exposing the token', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  let assertion;
  const token = await getGoogleAccessToken({
    client_email: 'service@example.test',
    private_key: privateKey,
  }, 'https://www.googleapis.com/auth/datastore', async (url, init) => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assertion = new URLSearchParams(init.body).get('assertion');
    return response({ access_token: 'test-access-token' });
  });
  assert.equal(token, 'test-access-token');
  const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
  assert.equal(claims.iss, 'service@example.test');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore');
});

test('backup export paginates, reads atomic collections together, and recurses into selected parents', async () => {
  const projectId = 'sample-project';
  const base = `projects/${projectId}/databases/(default)/documents`;
  const transactions = [];
  const fakeFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const parsed = new URL(url);
    if (method === 'POST' && parsed.pathname.endsWith('/documents:beginTransaction')) {
      return response({ transaction: 'billing-snapshot' });
    }
    if (method === 'GET') transactions.push([parsed.pathname, parsed.searchParams.get('transaction')]);
    if (method === 'GET' && parsed.pathname.endsWith('/documents/entitlements')) {
      return response({
        documents: [{
          name: `${base}/entitlements/u1`,
          fields: { products: { arrayValue: {} } },
          createTime: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && parsed.pathname.endsWith('/documents/purchases')) {
      return response({
        documents: [{
          name: `${base}/purchases/token-1`,
          fields: { state: { stringValue: 'valid' } },
          createTime: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && parsed.pathname.endsWith('/documents/billing_state')) {
      return response({
        documents: [{
          name: `${base}/billing_state/voided`,
          fields: { cursor: { integerValue: '1' } },
          createTime: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && parsed.pathname.endsWith('/documents/users')) {
      if (!parsed.searchParams.has('pageToken')) {
        return response({
          documents: [{
            name: `${base}/users/user-1`,
            fields: { version: { integerValue: '1' } },
            createTime: '2027-01-01T00:00:00Z',
          }],
          nextPageToken: 'next',
        });
      }
      return response({
        documents: [{
          name: `${base}/users/user-2`,
          fields: { version: { integerValue: '1' } },
          createTime: '2027-01-02T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && parsed.pathname.endsWith('/documents/boards')) {
      return response({ documents: [{ name: `${base}/boards/daily-1` }] });
    }
    if (method === 'POST' && parsed.pathname.endsWith('/boards/daily-1:listCollectionIds')) {
      return response({ collectionIds: ['entries'] });
    }
    if (method === 'GET' && parsed.pathname.endsWith('/boards/daily-1/entries')) {
      return response({
        documents: [{
          name: `${base}/boards/daily-1/entries/user-1`,
          fields: { score: { integerValue: '10' } },
          createTime: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'POST' && parsed.pathname.endsWith(':listCollectionIds')) {
      return response({});
    }
    return new Response('not found', { status: 404 });
  };

  const bundle = await exportFirestore({
    projectId,
    collections: ['users', 'entitlements', 'purchases', 'billing_state', 'boards'],
    atomicCollections: ['entitlements', 'purchases', 'billing_state'],
    subcollectionParents: ['boards'],
    accessToken: 'test-access-token',
    fetchImpl: fakeFetch,
    now: () => '2027-01-02T00:00:00.000Z',
  });

  assert.equal(bundle.documentCount, 6);
  assert.equal(
    transactions.find(([path]) => path.endsWith('/documents/entitlements'))?.[1],
    'billing-snapshot',
  );
  assert.equal(
    transactions.find(([path]) => path.endsWith('/documents/users'))?.[1],
    null,
  );
  assert.deepEqual(bundle.countsByCollection, {
    users: 2,
    entitlements: 1,
    purchases: 1,
    billing_state: 1,
    boards: 1,
  });

  const directory = mkdtempSync(join(tmpdir(), 'games-ops-test-'));
  try {
    const output = join(directory, 'backup.json.gz');
    assert.ok(writeBackupFile(output, bundle) > 0);
    assert.deepEqual(loadBackupFile(output), bundle);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('restore defaults to dry run and applies collection filtering and destination prefix', async () => {
  const bundle = {
    schemaVersion: 1,
    documents: [
      { path: 'users/user-1', fields: { value: { stringValue: 'fixture' } } },
      { path: 'boards/daily-1/entries/user-1', fields: { score: { integerValue: '10' } } },
    ],
  };
  const dryRun = await restoreFirestore({
    bundle,
    targetProjectId: 'sample-project',
    collections: ['boards'],
  });
  assert.deepEqual(dryRun, {
    dryRun: true,
    matchedDocuments: 1,
    restoredDocuments: 0,
    batches: 1,
    countsByCollection: { boards: 1 },
  });

  let writes;
  const applied = await restoreFirestore({
    bundle,
    targetProjectId: 'sample-project',
    collections: ['users'],
    collectionPrefix: 'drill_',
    dryRun: false,
    accessToken: 'test-access-token',
    fetchImpl: async (_url, init) => {
      writes = JSON.parse(init.body).writes;
      return response({});
    },
  });
  assert.equal(applied.restoredDocuments, 1);
  assert.equal(writes[0].update.name, 'projects/sample-project/databases/(default)/documents/drill_users/user-1');
  assert.deepEqual(parseRestoreArgs([
    '--in', 'backup.json.gz',
    '--project', 'sample-project',
    '--collections', 'users,boards',
    '--prefix', 'drill_',
  ]), {
    in: 'backup.json.gz',
    project: 'sample-project',
    collections: ['users', 'boards'],
    prefix: 'drill_',
    apply: false,
  });
  assert.deepEqual(parseBackupArgs([
    '--project', 'sample-project',
    '--collections', 'users,boards',
    '--subcollection-parents', 'boards',
    '--atomic-collections', 'billing_state',
    '--out', '/tmp/backup.json.gz',
  ]).collections, ['users', 'boards']);
});

test('quota evaluation checks the threshold across requests, CPU, and KV usage', async () => {
  assert.throws(() => parseThreshold('0'), /finite number/);
  const evaluation = evaluateQuotas({
    workerRequests: 80_000,
    workerCpuP99Ms: 8,
    kv: { read: 80_000, write: 801, delete: 0, list: 0 },
  });
  assert.equal(evaluation.breached, true);
  assert.equal(evaluation.metrics.find((metric) => metric.name === 'KV writes / day').breached, true);

  let calls = 0;
  const report = await checkCloudflareQuota({
    accountId: 'account',
    apiToken: 'test-token',
    workerName: 'sample-api',
    threshold: 0.8,
    now: new Date('2027-01-02T18:00:00Z'),
    fetchImpl: async (_url, init) => {
      calls += 1;
      const request = JSON.parse(init.body);
      assert.equal(request.variables.scriptName, 'sample-api');
      return response({
        data: {
          viewer: {
            accounts: [{
              workersInvocationsAdaptive: [{
                sum: { requests: 80_001 },
                quantiles: { cpuTimeP99: 1000 },
              }],
            }],
          },
        },
      });
    },
  });
  assert.equal(calls, 2);
  assert.equal(report.breached, true);
});

test('quota check alerts when Workers cross the shared request limit only together', async () => {
  const report = await checkCloudflareQuota({
    accountId: 'account',
    apiToken: 'test-token',
    workerName: 'sample-api',
    now: new Date('2027-01-02T18:00:00Z'),
    fetchImpl: async (_url, init) => {
      const { query } = JSON.parse(init.body);
      assert.match(query, /accountRequests: workersInvocationsAdaptive\(\s*limit: 100\s*filter: \{ datetime_geq/);
      return response({
        data: {
          viewer: {
            accounts: [{
              workersInvocationsAdaptive: [{ sum: { requests: 45_000 }, quantiles: { cpuTimeP99: 1000 } }],
              accountRequests: [{ sum: { requests: 90_000 } }],
            }],
          },
        },
      });
    },
  });
  assert.equal(report.breached, true);
  assert.deepEqual(report.metrics.filter((metric) => metric.breached).map((metric) => metric.name), [
    'Workers requests / day (all games)',
  ]);
});
