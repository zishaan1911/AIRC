import crypto from 'node:crypto';

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let jwksCache = { keys: [], expiresAt: 0 };

function decodeB64Url(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

/** Fetch and cache Google's public JWKS keys for 1 hour. */
export async function fetchGoogleJwks(forceRefresh = false) {
  if (!forceRefresh && jwksCache.keys.length && Date.now() < jwksCache.expiresAt) {
    return jwksCache.keys;
  }
  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) throw new Error(`Failed to fetch Google JWKS: HTTP ${res.status}`);
  const data = await res.json();
  jwksCache = { keys: data.keys || [], expiresAt: Date.now() + 60 * 60_000 };
  return jwksCache.keys;
}

/** Verify a Google ID token (RS256 JWT) against clientId and allowedEmail. */
export async function verifyGoogleIdToken(idToken, { clientId, allowedEmail, getJwks = fetchGoogleJwks }) {
  if (!clientId || !allowedEmail) {
    throw new Error('Google Sign-In is not configured');
  }
  if (typeof idToken !== 'string') throw new Error('Missing credential');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');

  let header;
  let payload;
  try {
    header = JSON.parse(decodeB64Url(parts[0]));
    payload = JSON.parse(decodeB64Url(parts[1]));
  } catch {
    throw new Error('Invalid JWT encoding');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported JWT algorithm');
  }

  let keys = await getJwks(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk && getJwks === fetchGoogleJwks) {
    keys = await getJwks(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error('Unknown signing key');

  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const validSig = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
    key,
    Buffer.from(parts[2], 'base64url')
  );
  if (!validSig) throw new Error('Invalid token signature');

  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
    throw new Error('Invalid token issuer');
  }
  if (payload.aud !== clientId) {
    throw new Error('Token audience mismatch');
  }
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) {
    throw new Error('Token expired');
  }
  if (payload.email_verified !== true || typeof payload.email !== 'string') {
    throw new Error('Email not verified');
  }
  if (payload.email.toLowerCase() !== allowedEmail.toLowerCase()) {
    throw new Error('Unauthorized Google account');
  }

  return { email: payload.email, name: payload.name || payload.email };
}
