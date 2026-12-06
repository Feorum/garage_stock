const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
].join(' ');
const TOKEN_TIMEOUT_MS = 10_000;
const RSA_SIGNING = 'RSASSA-PKCS1-v1_5';
const encoder = new TextEncoder();

export function isGoogleServiceAccountEmail(email: unknown): email is string {
  return typeof email === 'string'
    && email.length <= 254
    && email.endsWith('.gserviceaccount.com')
    && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+gserviceaccount\.com$/.test(email);
}

function concatenate(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function der(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concatenate(...parts);
  if (body.length < 128) {
    return concatenate(Uint8Array.of(tag, body.length), body);
  }
  const lengthBytes = [];
  for (let remaining = body.length; remaining > 0; remaining >>>= 8) {
    lengthBytes.unshift(remaining & 0xff);
  }
  return concatenate(Uint8Array.of(tag, 0x80 | lengthBytes.length, ...lengthBytes), body);
}

function certificateTime(date: Date): Uint8Array<ArrayBuffer> {
  const utcTime = date.getUTCFullYear() < 2050;
  const timestamp = date.toISOString().slice(utcTime ? 2 : 0, 19).replace(/[-T:]/g, '') + 'Z';
  return der(utcTime ? 0x17 : 0x18, encoder.encode(timestamp));
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function base64url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pem(label: string, bytes: Uint8Array): string {
  const body = base64(bytes).match(/.{1,64}/g)?.join('\n');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function decodePrivateKey(privateKey: string): Uint8Array<ArrayBuffer> {
  const match = /^-----BEGIN PRIVATE KEY-----\r?\n([a-zA-Z0-9+/=\r\n]+)\r?\n-----END PRIVATE KEY-----$/
    .exec(privateKey.trimEnd());
  if (!match) throw new Error('google_credential_invalid');
  return Uint8Array.from(atob(match[1].replace(/[\r\n]/g, '')), character => character.charCodeAt(0));
}

export async function generateCredential(): Promise<{ private_key: string; certificate: string }> {
  try {
    const keyPair = await crypto.subtle.generateKey({
      name: RSA_SIGNING,
      hash: 'SHA-256',
      modulusLength: 2048,
      publicExponent: Uint8Array.of(0x01, 0x00, 0x01),
    }, true, ['sign', 'verify']);
    const publicKeyInfo = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));

    // RFC 5280 TBSCertificate. The generic CN and lack of optional fields keep the public certificate free of account details.
    const version3 = der(0xa0, der(0x02, Uint8Array.of(2)));
    const serial = crypto.getRandomValues(new Uint8Array(16));
    serial[0] = (serial[0] & 0x3f) | 0x40; // Keep a positive, minimally encoded DER integer.
    const sha256WithRsa = der(0x30,
      der(0x06, Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b)),
      der(0x05),
    );
    const name = der(0x30, der(0x31, der(0x30,
      der(0x06, Uint8Array.of(0x55, 0x04, 0x03)), // commonName
      der(0x0c, encoder.encode('unused')),
    )));
    const starts = Date.now() - 60_000;
    const ends = starts + 365 * 24 * 60 * 60 * 1000;
    const validity = der(0x30, certificateTime(new Date(starts)), certificateTime(new Date(ends)));
    const certificateBody = der(0x30, version3, der(0x02, serial), sha256WithRsa, name, validity, name, publicKeyInfo);
    const signature = new Uint8Array(await crypto.subtle.sign(RSA_SIGNING, keyPair.privateKey, certificateBody));
    const certificate = der(0x30, certificateBody, sha256WithRsa, der(0x03, Uint8Array.of(0), signature));

    const privateKeyDer = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
    try {
      return { private_key: pem('PRIVATE KEY', privateKeyDer), certificate: pem('CERTIFICATE', certificate) };
    } finally {
      privateKeyDer.fill(0);
    }
  } catch {
    throw new Error('google_credential_generation_failed');
  }
}

async function signAssertion(email: string, privateKey: string): Promise<string> {
  const privateKeyDer = decodePrivateKey(privateKey);
  try {
    const signingKey = await crypto.subtle.importKey(
      'pkcs8', privateKeyDer, { name: RSA_SIGNING, hash: 'SHA-256' }, false, ['sign'],
    );
    const issued = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = { iss: email, scope: GOOGLE_SCOPES, aud: GOOGLE_TOKEN_URL, iat: issued, exp: issued + 300 };
    const signingInput = [header, claims].map(value => base64url(encoder.encode(JSON.stringify(value)))).join('.');
    const signature = await crypto.subtle.sign(RSA_SIGNING, signingKey, encoder.encode(signingInput));
    return `${signingInput}.${base64url(new Uint8Array(signature))}`;
  } finally {
    privateKeyDer.fill(0);
  }
}

export async function googleAccessToken(email: string, privateKey: string, fetchImpl = fetch): Promise<string> {
  let assertion: string;
  try {
    if (!isGoogleServiceAccountEmail(email)) throw new Error('google_credential_invalid');
    assertion = await signAssertion(email, privateKey);
  } catch {
    throw new Error('google_credential_invalid');
  }

  try {
    const response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    if (!response.ok) throw new Error('google_token_unavailable');
    const data = await response.json();
    if (typeof data?.access_token !== 'string'
      || !/^[a-zA-Z0-9._~+/-]+=*$/.test(data.access_token)
      || data.access_token !== data.access_token.trim()
      || typeof data.token_type !== 'string'
      || data.token_type.toLowerCase() !== 'bearer') {
      throw new Error('google_token_unavailable');
    }
    return data.access_token;
  } catch {
    throw new Error('google_token_unavailable');
  }
}
