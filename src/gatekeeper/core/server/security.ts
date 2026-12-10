import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Local session protection for the QA workspace server.
 * - Host header must be the loopback address the server listens on (DNS-rebinding protection).
 * - The browser obtains an HttpOnly, SameSite=Strict session cookie only through the one-time startup
 *   link printed on the console (/auth?token=...). Other local pages and processes cannot read it.
 * - Every state-changing request needs that cookie, an Origin equal to the server origin and the CSRF
 *   header (readable only by same-origin JavaScript through /api/session; no CORS headers are sent).
 */
export interface SessionSecrets {
  token: string;
  csrf: string;
}

export const COOKIE = 'sm1_session';
export const CSRF_HEADER = 'x-sm1-csrf';

export function createSecrets(): SessionSecrets {
  return { token: randomBytes(32).toString('base64url'), csrf: randomBytes(32).toString('base64url') };
}

export function safeEqual(a: string | undefined | null, b: string): boolean {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const LOGIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Gatekeeper Workspace</title></head>
<body style="font-family:Segoe UI,Arial,sans-serif;margin:3rem;color:#1f2933">
<h1 style="font-size:1.2rem">Gatekeeper Workspace</h1>
<p style="color:#52606d">Project: SM1</p>
<p>This local workspace is protected. Open the link that <code>gatekeeper workspace</code> (or <code>npm run sm1:ui</code>) printed in its console.</p>
</body></html>`;

export function securityHeaders(dev: boolean) {
  const csp = dev
    // Vite development mode injects module scripts and an inline React refresh preamble.
    ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    : "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

export function sessionGuard(secrets: SessionSecrets, allowedHosts: () => string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const host = String(req.headers.host ?? '').toLowerCase();
    if (!allowedHosts().includes(host)) {
      res.status(421).type('text/plain').send('Misdirected request: this server only answers on its loopback address.');
      return;
    }
    if (req.path === '/auth') {
      if (req.method === 'GET' && safeEqual(typeof req.query.token === 'string' ? req.query.token : null, secrets.token)) {
        res.setHeader('Set-Cookie', `${COOKIE}=${secrets.token}; HttpOnly; SameSite=Strict; Path=/`);
        res.redirect(303, '/');
        return;
      }
      res.status(403).type('text/plain').send('Invalid or missing session token.');
      return;
    }
    if (!safeEqual(cookie(req, COOKIE), secrets.token)) {
      if (req.path.startsWith('/api/')) res.status(401).json({ error: 'Not authenticated. Open the link printed by gatekeeper workspace (or npm run sm1:ui).' });
      else res.status(401).type('html').send(LOGIN_PAGE);
      return;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = String(req.headers.origin ?? '');
      if (!allowedHosts().some((h) => origin === `http://${h}`)) {
        res.status(403).json({ error: 'Cross-origin or missing Origin header: request refused.' });
        return;
      }
      if (!safeEqual(req.get(CSRF_HEADER) ?? null, secrets.csrf)) {
        res.status(403).json({ error: 'Missing or invalid CSRF token.' });
        return;
      }
    }
    if (req.method === 'OPTIONS') { res.status(405).end(); return; }
    next();
  };
}
