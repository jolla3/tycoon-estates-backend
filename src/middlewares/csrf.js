// src/middlewares/csrf.js
//
// Cookie session auth across different frontend/API hosts cannot rely only
// on double-submit via document.cookie — the browser will not expose the
// API-domain csrf-token cookie to SPA JavaScript on another origin.
//
// Protection model (strict double-submit):
//   1. Cross-origin browser requests always send Origin. When an Origin is
//      present it must be in FRONTEND_URL (env). Attackers cannot forge Origin.
//   2. EVERY state-changing request must carry BOTH the readable csrf-token
//      cookie AND a matching X-CSRF-Token header. A valid Origin alone is NOT
//      sufficient (a sibling subdomain / same-site attacker can still send
//      credentialed requests without being able to read the cookie value).
//   3. Login/signup remain exempt (no session yet to forge).
//   4. Webhooks never hit this middleware (mounted separately).

import crypto from 'crypto';
import { isProduction, isCrossSiteFrontend } from '../config/environment.js';
import { isAllowedOrigin } from '../config/security.js';
import { apiResponse } from '../utils/apiResponse.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CSRF_EXEMPT_PATHS = new Set(['/auth/signup', '/auth/login']);

function ensureCsrfToken(req, res) {
  let token = req.cookies?.['csrf-token'];
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    const crossSite = isCrossSiteFrontend();
    res.cookie('csrf-token', token, {
      httpOnly: false,
      secure: crossSite || isProduction,
      sameSite: crossSite || isProduction ? 'none' : 'lax',
      path: '/',
    });
  }
  // Always expose so a cross-origin SPA can store and echo the value.
  res.setHeader('X-CSRF-Token', token);
  return token;
}

export function issueCsrfCookie(req, res, next) {
  // Public probes must not Set-Cookie — Chrome Tracking Prevention can
  // block third-party fetches whose responses try to set cookies (blocked:other).
  const p = req.path || '';
  if (p === '/health' || p === '/ready' || p.endsWith('/health') || p.endsWith('/ready')) {
    return next();
  }
  ensureCsrfToken(req, res);
  next();
}

export function csrfProtection(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();
  if (CSRF_EXEMPT_PATHS.has(req.path)) return next();

  const cookieToken = req.cookies?.['csrf-token'];
  const headerToken = req.headers['x-csrf-token'];
  const origin = req.headers.origin;

  // When the browser supplies an Origin it must be allow-listed. This is an
  // additional check — never a substitute for the double-submit pair.
  if (origin && !isAllowedOrigin(origin)) {
    return apiResponse.error(res, 'FORBIDDEN', 'Origin not allowed', 403);
  }

  if (!cookieToken || !headerToken) {
    // Prime the cookie for a legitimate next attempt if it was absent.
    if (!cookieToken) ensureCsrfToken(req, res);
    return apiResponse.error(res, 'FORBIDDEN', 'CSRF token missing or invalid', 403);
  }

  if (cookieToken !== headerToken) {
    return apiResponse.error(res, 'FORBIDDEN', 'CSRF token missing or invalid', 403);
  }
  next();
}