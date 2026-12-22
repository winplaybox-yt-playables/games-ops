import { createSign } from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export async function getGoogleAccessToken(serviceAccountJson, scope, fetchImpl = fetch) {
  let serviceAccount;
  try {
    serviceAccount = typeof serviceAccountJson === 'string'
      ? JSON.parse(serviceAccountJson)
      : serviceAccountJson;
  } catch {
    throw new Error('Service account JSON is invalid.');
  }
  if (
    serviceAccount === null ||
    typeof serviceAccount !== 'object' ||
    typeof serviceAccount.client_email !== 'string' ||
    typeof serviceAccount.private_key !== 'string'
  ) {
    throw new Error('Service account JSON is missing required fields.');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = [
    base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
    base64Url(JSON.stringify({
      iss: serviceAccount.client_email,
      scope,
      aud: TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + 3600,
    })),
  ].join('.');
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const assertion = `${unsigned}.${base64Url(
    signer.sign(serviceAccount.private_key.replace(/\\n/g, '\n')),
  )}`;

  const response = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!response.ok) {
    throw new Error(`Google OAuth token exchange failed with HTTP ${response.status}.`);
  }
  const body = await response.json();
  if (typeof body?.access_token !== 'string' || body.access_token.length === 0) {
    throw new Error('Google OAuth token response did not include an access token.');
  }
  return body.access_token;
}
