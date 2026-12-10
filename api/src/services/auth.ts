import crypto from 'node:crypto';
import type express from 'express';
import type pg from 'pg';
import type { AppConfig } from '../config.js';

export interface ShopSessionClaims {
  shop_id: string;
  shop_code: string;
  shop_name: string;
  iat: number;
  exp: number;
}

export interface ShopRecord {
  id: string;
  code: string;
  name: string;
  pin_hash: string;
  timezone: string;
  is_demo: boolean;
}

export const SESSION_COOKIE_NAME = 'kk_session';
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function timingSafeEqualStr(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function hashShopPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyShopPinHash(pin: string, storedHash: string): boolean {
  if (!pin || !storedHash) return false;
  if (!storedHash.startsWith('scrypt:')) {
    return timingSafeEqualStr(pin, storedHash);
  }
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derivedHex = crypto.scryptSync(pin, salt, 32).toString('hex');
  return timingSafeEqualStr(derivedHex, expectedHex);
}

export function verifyShopPasscode(provided: string, expected: string): boolean {
  if (!expected) return false;
  if (typeof provided !== 'string' || !provided) return false;
  return timingSafeEqualStr(provided, expected);
}

export function issueShopSessionToken(
  config: Pick<AppConfig, 'shopId' | 'shopName' | 'sessionSecret'> & { shopCode?: string }
): {
  token: string;
  claims: ShopSessionClaims;
} {
  const now = Date.now();
  const claims: ShopSessionClaims = {
    shop_id: config.shopId,
    shop_code: config.shopCode || config.shopId,
    shop_name: config.shopName,
    iat: now,
    exp: now + TOKEN_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payloadB64, 'utf8')
    .digest('base64url');
  return {
    token: `${payloadB64}.${sigB64}`,
    claims,
  };
}

export function verifyShopSessionToken(
  token: string | undefined | null,
  config: Pick<AppConfig, 'shopId' | 'sessionSecret'>,
  opts: { allowAnyShop?: boolean } = {}
): ShopSessionClaims | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payloadB64, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualStr(sigB64, expectedSig)) {
    return null;
  }

  try {
    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as ShopSessionClaims;
    if (
      !claims ||
      typeof claims.shop_id !== 'string' ||
      !claims.shop_id.trim() ||
      typeof claims.exp !== 'number' ||
      Date.now() > claims.exp
    ) {
      return null;
    }
    if (!opts.allowAnyShop && claims.shop_id !== config.shopId) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export function extractBearerToken(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function parseCookieHeader(cookieHeader: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader || '';
  const map: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        map[key] = decodeURIComponent(val);
      } catch {
        map[key] = val;
      }
    }
  }
  return map;
}

export function extractSessionTokenFromRequest(headers: {
  authorization?: string | string[];
  cookie?: string | string[];
}): { token: string | null; source: 'bearer' | 'cookie' | null } {
  const bearer = extractBearerToken(headers.authorization);
  if (bearer) return { token: bearer, source: 'bearer' };
  const cookies = parseCookieHeader(headers.cookie);
  const cookieTok = cookies[SESSION_COOKIE_NAME];
  if (cookieTok) return { token: cookieTok, source: 'cookie' };
  return { token: null, source: null };
}

export function isSecureRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const proto = req.header('x-forwarded-proto');
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

export function setSessionCookie(req: express.Request, res: express.Response, token: string): void {
  const secure = isSecureRequest(req);
  const maxAgeSec = Math.floor(TOKEN_TTL_MS / 1000);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    attrs.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(req: express.Request, res: express.Response): void {
  const secure = isSecureRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    attrs.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export async function ensureShopRecord(
  pool: pg.Pool,
  params: {
    id: string;
    code?: string;
    name: string;
    pin?: string;
    timezone?: string;
    isDemo?: boolean;
  }
): Promise<ShopRecord> {
  const code = (params.code || params.id).trim();
  const pinHash = params.pin ? hashShopPin(params.pin) : '';
  const tz = params.timezone || 'Asia/Kolkata';
  const isDemo = Boolean(params.isDemo);

  const res = await pool.query<ShopRecord>(
    `INSERT INTO shops (id, code, name, pin_hash, timezone, is_demo)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           pin_hash = CASE WHEN EXCLUDED.pin_hash <> '' THEN EXCLUDED.pin_hash ELSE shops.pin_hash END
     RETURNING id, code, name, pin_hash, timezone, is_demo`,
    [params.id, code, params.name, pinHash, tz, isDemo]
  );
  return res.rows[0] ?? {
    id: params.id,
    code,
    name: params.name,
    pin_hash: pinHash,
    timezone: tz,
    is_demo: isDemo,
  };
}

export async function findShopByCode(pool: pg.Pool, shopCode: string): Promise<ShopRecord | null> {
  const clean = shopCode.trim().toLowerCase();
  if (!clean) return null;
  const res = await pool.query<ShopRecord>(
    `SELECT id, code, name, pin_hash, timezone, is_demo
     FROM shops
     WHERE LOWER(code) = $1 OR LOWER(id) = $1`,
    [clean]
  );
  return res.rows[0] ?? null;
}
