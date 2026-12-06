import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, verify, X509Certificate } from 'node:crypto';
import {
  generateCredential, googleAccessToken, isGoogleServiceAccountEmail,
} from '../supabase/functions/alfort-direct/auth.ts';

const EMAIL = 'synthetic-writer@synthetic-project.iam.gserviceaccount.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const fixture = generateCredential();
const privateTrace = 'SYNTHETIC_PRIVATE_RESPONSE_TRACE';

test('generates a matching RSA-2048 PKCS#8 key and self-signed X.509 v3 certificate with a generic identity', async () => {
  const { private_key, certificate } = await fixture;
  assert.ok(private_key.startsWith('-----BEGIN PRIVATE KEY-----\n'));
  assert.ok(certificate.startsWith('-----BEGIN CERTIFICATE-----\n'));
  assert.doesNotMatch(certificate, /PRIVATE KEY/);
  const cert = new X509Certificate(certificate);
  const privateKey = createPrivateKey(private_key);
  assert.ok(cert.checkPrivateKey(privateKey));
  assert.ok(cert.verify(cert.publicKey));
  assert.equal(cert.publicKey.asymmetricKeyType, 'rsa');
  assert.equal(cert.publicKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(cert.subject, 'CN=unused');
  assert.equal(cert.issuer, 'CN=unused');
  assert.equal(cert.subjectAltName, undefined);
  assert.equal(cert.ca, false);
  assert.deepEqual(cert.raw.subarray(8, 13), Buffer.from([0xa0, 3, 2, 1, 2]));
  assert.ok(cert.validFromDate.getTime() <= Date.now());
  assert.equal(cert.validToDate.getTime() - cert.validFromDate.getTime(), 365 * 86_400_000);
});

test('posts a verifiable RS256 JWT with fixed Google audience and scopes', async () => {
  const { private_key, certificate } = await fixture;
  let requests = 0;
  const token = await googleAccessToken(EMAIL, private_key.replaceAll('\n', '\r\n'), async (url, init) => {
    requests += 1;
    assert.equal(url, TOKEN_URL);
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('content-type'), 'application/x-www-form-urlencoded');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.signal.aborted, false);
    assert.deepEqual([...init.body.keys()], ['grant_type', 'assertion']);
    assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = init.body.get('assertion');
    const [header, claims, signature] = assertion.split('.');
    assert.match(assertion, /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/);
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
    const data = JSON.parse(Buffer.from(claims, 'base64url'));
    assert.deepEqual(data, {
      iss: EMAIL, aud: TOKEN_URL, iat: data.iat, exp: data.iat + 300,
      scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.metadata.readonly',
    });
    assert.ok(Math.abs(Date.now() - data.iat * 1000) < 5000);
    assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`),
      new X509Certificate(certificate).publicKey, Buffer.from(signature, 'base64url')));
    return Response.json({ access_token: 'synthetic-token.ABC-123', token_type: 'Bearer' });
  });
  assert.equal(requests, 1);
  assert.equal(token, 'synthetic-token.ABC-123');
});

test('rejects invalid credentials before performing a network request', async () => {
  const { private_key, certificate } = await fixture;
  const unexpectedFetch = () => assert.fail('invalid credentials must not reach fetch');
  for (const email of [
    'user@example.invalid', EMAIL + '.example.invalid', EMAIL + '\n', ' ' + EMAIL, 'sa@notgserviceaccount.com',
    'sa@-project.iam.gserviceaccount.com', 'sa@project..iam.gserviceaccount.com', 'sa@iam.gserviceaccount.com/',
  ]) {
    assert.equal(isGoogleServiceAccountEmail(email), false);
    await assert.rejects(googleAccessToken(email, private_key, unexpectedFetch), /^Error: google_credential_invalid$/);
  }
  assert.equal(isGoogleServiceAccountEmail(EMAIL), true);
  for (const badKey of [certificate, privateTrace, '-----BEGIN PRIVATE KEY-----\nYXNkZg==\n-----END PRIVATE KEY-----']) {
    await assert.rejects(googleAccessToken(EMAIL, badKey, unexpectedFetch), /^Error: google_credential_invalid$/);
  }
});

test('sanitizes network failures, redirects, HTTP errors and malformed bearer responses', async () => {
  const { private_key } = await fixture;
  for (const fetchImpl of [
    () => { throw new Error(privateTrace); },
    () => Response.redirect('https://example.invalid/', 307),
    () => Response.json({ error_description: privateTrace }, { status: 401 }),
    () => new Response(privateTrace),
    () => Response.json({ access_token: privateTrace }),
    () => Response.json({ access_token: privateTrace + '\n', token_type: 'Bearer' }),
    () => Response.json({ access_token: privateTrace, token_type: 'Basic' }),
  ]) {
    await assert.rejects(googleAccessToken(EMAIL, private_key, fetchImpl), /^Error: google_token_unavailable$/);
  }
});

test('sets a deadline for the Google request and rejects on abort', async t => {
  const { private_key } = await fixture;
  const deadline = AbortSignal.timeout;
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline(5));
  const keepAlive = setInterval(() => {}, 30_000);
  try {
    await assert.rejects(googleAccessToken(EMAIL, private_key, async (_url, init) => {
      await new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error(privateTrace)), { once: true });
      });
    }), /^Error: google_token_unavailable$/);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[10_000]]);
  } finally {
    clearInterval(keepAlive);
  }
});
