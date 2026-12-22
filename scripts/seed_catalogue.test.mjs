import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  MAX_BATCH_SIZE,
  parseDocuments,
  seedDocuments,
} from './seed_catalogue.mjs';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const serviceAccount = {
  project_id: 'sample-project',
  client_email: 'service@example.test',
  private_key: privateKey,
};
const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

test('parses catalogue NDJSON without including invalid input in errors', () => {
  assert.deepEqual(
    parseDocuments('{"id":"level-1","fields":{"json":{"stringValue":"{}"}}}\n'),
    [{ id: 'level-1', fields: { json: { stringValue: '{}' } } }],
  );
  assert.throws(() => parseDocuments('not-json'), /Invalid catalogue JSON on line 1/);
  assert.throws(() => parseDocuments('{"id":"level-1","fields":{}}\n{"id":"level-1","fields":{}}'), /duplicate/);
});

test('writes create-only batches of at most 200 to the configured project and collection', async () => {
  const calls = [];
  const batches = [];
  const fetcher = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return response({ access_token: 'test-access-token' });
    }
    const writes = JSON.parse(options.body).writes;
    batches.push(writes);
    return response({
      status: batches.length === 1
        ? Array.from({ length: writes.length }, (_unused, index) => ({ code: index === 199 ? 9 : 0 }))
        : writes.map(() => ({ code: 0 })),
    });
  };
  const documents = Array.from({ length: 201 }, (_unused, index) => ({
    id: `item-${index}`,
    fields: { index: { integerValue: String(index) } },
  }));

  const result = await seedDocuments(documents, {
    projectId: 'sample-project',
    collection: 'catalogue_items',
    serviceAccountJson: JSON.stringify(serviceAccount),
    fetcher,
  });

  assert.deepEqual(result, { created: 200, skipped: 1 });
  assert.deepEqual(batches.map((batch) => batch.length), [MAX_BATCH_SIZE, 1]);
  assert.ok(batches.flat().every((write) => write.currentDocument.exists === false));
  assert.ok(batches.flat().every((write) =>
    write.update.name.startsWith('projects/sample-project/databases/(default)/documents/catalogue_items/')));
  assert.ok(calls.slice(1).every(({ options }) =>
    options.headers.authorization === 'Bearer test-access-token'));
  const assertion = new URLSearchParams(calls[0].options.body).get('assertion');
  const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
  assert.equal(claims.iss, serviceAccount.client_email);
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore');
});

test('rejects invalid batch size and mismatched service-account project', async () => {
  await assert.rejects(seedDocuments([], {
    projectId: 'sample-project',
    collection: 'catalogue',
    serviceAccountJson: JSON.stringify(serviceAccount),
    batchSize: 201,
  }), /between 1 and 200/);
  await assert.rejects(seedDocuments([], {
    projectId: 'other-project',
    collection: 'catalogue',
    serviceAccountJson: JSON.stringify(serviceAccount),
  }), /does not match/);
});
