import { NextRequest, NextResponse } from 'next/server';

// Only authentication, registration and invite-code lookup are public.
// Every business API requires a signed JWT and is additionally checked by its handler.
const PUBLIC_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/send-verify-code',
  '/api/auth/forgot-password/send-code',
  '/api/auth/forgot-password/reset',
  '/api/invite-codes/available',
]);

const SKIP_PREFIXES = ['/_next', '/favicon.ico', '/public'];

type JwtPayload = {
  userId?: string;
  username?: string;
  role?: string;
  exp?: number;
  nbf?: number;
};

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return new Uint8Array(
    Uint8Array.from(binary, (char) => char.charCodeAt(0)),
  );
}

async function verifyJwt(token: string, secret: string): Promise<JwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  try {
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)));
    if (header.alg !== 'HS256') return null;

    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      decodeBase64Url(encodedSignature),
      new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!valid) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(decodeBase64Url(encodedPayload)),
    ) as JwtPayload;
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp <= now) return null;
    if (payload.nbf && payload.nbf > now) return null;
    if (!payload.userId || !payload.role) return null;
    return payload;
  } catch {
    return null;
  }
}

function roleCanAccess(pathname: string, role: string): boolean {
  if (pathname.startsWith('/api/fix/')) return false;
  if (pathname.startsWith('/api/admin/')) return role === 'admin';
  if (pathname.startsWith('/api/branch/')) {
    return role === 'admin' || role === 'branch';
  }
  if (pathname.startsWith('/api/provider/')) {
    return role === 'admin' || role === 'provider';
  }
  return true;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (SKIP_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return NextResponse.next();
  }
  if (!pathname.startsWith('/api/')) {
    return NextResponse.next();
  }
  if (PUBLIC_PATHS.has(pathname)) {
    return NextResponse.next();
  }

  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return NextResponse.json({ error: '未登录，请先认证' }, { status: 401 });
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return NextResponse.json({ error: '服务端认证配置缺失' }, { status: 500 });
  }

  const payload = await verifyJwt(authHeader.slice(7), secret);
  if (!payload) {
    return NextResponse.json({ error: '登录凭证无效或已过期' }, { status: 401 });
  }
  if (!roleCanAccess(pathname, payload.role || '')) {
    return NextResponse.json({ error: '无权访问该功能' }, { status: 403 });
  }

  const headers = new Headers(request.headers);
  headers.set('x-authenticated-user-id', payload.userId || '');
  headers.set('x-authenticated-user-role', payload.role || '');
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ['/api/:path*'],
};
