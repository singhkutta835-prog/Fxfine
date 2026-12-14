// fxFine Entitlement & UTR Verification Edge API - Cloudflare Worker + KV
// Bind KV Namespace in Worker Settings: Variable name = FXFINE_STORE
// Optional Secret in Worker Settings: APP_SHARED_SECRET

const MASTER_ADMIN_EMAIL = 'singhkutta835@gmail.com';
const KV_KEYS = {
  REQUESTS_ALL: 'requests:all',
  ENTITLEMENTS_ALL: 'entitlements:all',
  userRequests: (email) => `user_requests:${email}`,
  entitlement: (email) => `entitlement:${email}`
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Email, X-App-Secret',
  'Access-Control-Max-Age': '86400'
};

const EMAIL_RE = new RegExp('^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$');
const UTR_RE = new RegExp('^[A-Za-z0-9\\-_/.]{4,48}$');
const REPEAT_CHAR_RE = new RegExp('^(.)\\1+$');
const WS_RE = new RegExp('\\s+', 'g');

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS }
  });
}

function normalizeEmail(raw) { return String(raw || '').trim().toLowerCase(); }
function isValidEmail(email) { return EMAIL_RE.test(email); }
function normalizeUtr(raw) { return String(raw || '').trim().replace(WS_RE, ''); }

function isValidUtr(utr) {
  return Boolean(utr && utr.length >= 4 && utr.length <= 48 && UTR_RE.test(utr) && !REPEAT_CHAR_RE.test(utr));
}

function trimTrailingSlashes(pathname) {
  let out = String(pathname || '/');
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out || '/';
}

function parseEpochMs(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  const str = String(val).trim();
  if (!str) return null;
  const num = Number(str);
  if (Number.isFinite(num)) {
    if (num <= 0) return null;
    return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function clampPlanDays(rawDays, fallback = 30) {
  const n = Number(rawDays);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(3650, Math.max(0.0001, n));
}

function checkSharedSecret(request, env) {
  const expected = String(env && env.APP_SHARED_SECRET ? env.APP_SHARED_SECRET : '').trim();
  if (!expected) return true;
  const provided = String(request.headers.get('X-App-Secret') || '').trim();
  if (provided && provided === expected) return true;
  const authHeader = String(request.headers.get('Authorization') || '').trim();
  return authHeader.startsWith('Bearer ') && authHeader.slice(7).trim() === expected;
}

function isAdminCaller(request, body = null) {
  if (normalizeEmail(request.headers.get('X-Admin-Email')) === MASTER_ADMIN_EMAIL) return true;
  return Boolean(body && normalizeEmail(body.adminEmail || body.reviewedBy) === MASTER_ADMIN_EMAIL);
}

async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function loadAllRequests(store) {
  const list = await store.get(KV_KEYS.REQUESTS_ALL, 'json');
  return Array.isArray(list) ? list : [];
}

async function saveAllRequests(store, list) {
  const sorted = [...list].sort((a, b) => Number(b.submittedAt || 0) - Number(a.submittedAt || 0));
  await store.put(KV_KEYS.REQUESTS_ALL, JSON.stringify(sorted));
  return sorted;
}

async function loadAllEntitlementsMap(store) {
  const map = await store.get(KV_KEYS.ENTITLEMENTS_ALL, 'json');
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

async function saveEntitlementEverywhere(store, email, record) {
  await store.put(KV_KEYS.entitlement(email), JSON.stringify(record));
  const map = await loadAllEntitlementsMap(store);
  map[email] = record;
  await store.put(KV_KEYS.ENTITLEMENTS_ALL, JSON.stringify(map));
  return record;
}

async function syncUserRequestsIndex(store, email, allRequests) {
  const userList = allRequests
    .filter((r) => r && normalizeEmail(r.email || r.userEmail || r.accountKey) === email)
    .sort((a, b) => Number(b.submittedAt || 0) - Number(a.submittedAt || 0));
  await store.put(KV_KEYS.userRequests(email), JSON.stringify(userList));
  return userList;
}

function evaluateEntitlement(entitlement, nowMs = Date.now()) {
  if (!entitlement || typeof entitlement !== 'object') {
    return {
      isActive: false,
      isExpired: true,
      status: 'none',
      lifetime: false,
      planDurationDays: null,
      approvedAt: null,
      premiumExpiresAt: null,
      expiresAt: null,
      approvedBy: null,
      utrNumber: '',
      requestId: ''
    };
  }
  const lifetime = Boolean(entitlement.lifetime);
  const expMs = lifetime
    ? null
    : (parseEpochMs(entitlement.premiumExpiresAt) ?? parseEpochMs(entitlement.expiresAt));
  const revoked = entitlement.status === 'revoked' || (entitlement.isPremium === false && entitlement.status !== 'expired');
  const isExpired = !lifetime && (expMs === null || !Number.isFinite(expMs) || expMs <= nowMs);
  const isActive = !revoked && Boolean(entitlement.isPremium) && (lifetime || !isExpired);
  const status = revoked ? 'revoked' : (isActive ? 'active' : 'expired');
  const normalizedIso = (!lifetime && expMs !== null && Number.isFinite(expMs)) ? new Date(expMs).toISOString() : null;
  const durRaw = Number(entitlement.planDurationDays ?? entitlement.planDays);

  return {
    isActive,
    isExpired: !lifetime && !revoked && isExpired,
    status,
    lifetime,
    planDurationDays: lifetime ? null : (Number.isFinite(durRaw) && durRaw > 0 ? durRaw : 30),
    approvedAt: entitlement.approvedAt || null,
    premiumExpiresAt: normalizedIso,
    expiresAt: lifetime ? null : (revoked ? 0 : expMs),
    approvedBy: entitlement.approvedBy || entitlement.grantedBy || null,
    utrNumber: String(entitlement.utrNumber || entitlement.utr || ''),
    requestId: String(entitlement.requestId || entitlement.approvedRequestId || '')
  };
}

function materializeEvaluatedEntitlement(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const ev = evaluateEntitlement(raw, nowMs);
  return {
    ...raw,
    isPremium: ev.isActive,
    isActivePremium: ev.isActive,
    isExpired: ev.isExpired,
    status: ev.status,
    lifetime: ev.lifetime,
    planDurationDays: ev.planDurationDays,
    premiumExpiresAt: ev.premiumExpiresAt,
    expiresAt: ev.expiresAt,
    serverNowMs: nowMs
  };
}

async function handleUtrSubmit(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);

  const email = normalizeEmail(body.email || body.userEmail || body.accountKey);
  const utrNumber = normalizeUtr(body.utrNumber || body.utr);
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Valid email address is required.' }, 400);
  if (!isValidUtr(utrNumber)) return jsonResponse({ ok: false, error: 'Valid UTR / reference number is required.' }, 400);

  const nowMs = Date.now();
  const submittedAt = Number.isFinite(Number(body.submittedAt)) && Number(body.submittedAt) > 0 ? Number(body.submittedAt) : nowMs;
  const planDays = clampPlanDays(body.planDays, 30);
  const requestId = String(body.requestId || '').trim() || `utr_${submittedAt}_${crypto.randomUUID().slice(0, 8)}`;
  const deviceId = String(body.deviceId || (body.deviceInfo && body.deviceInfo.deviceId) || '').trim().slice(0, 128);
  const deviceInfo = body.deviceInfo && typeof body.deviceInfo === 'object'
    ? {
        deviceId: String(body.deviceInfo.deviceId || deviceId).slice(0, 128),
        platform: String(body.deviceInfo.platform || 'mobile').slice(0, 48),
        screen: String(body.deviceInfo.screen || '0x0').slice(0, 32)
      }
    : (deviceId ? { deviceId, platform: 'mobile', screen: '0x0' } : null);

  const store = env.FXFINE_STORE;
  const allRequests = await loadAllRequests(store);

  const existingById = allRequests.find((r) => r && r.requestId === requestId);
  if (existingById) return jsonResponse({ ok: true, deduplicated: true, serverNowMs: nowMs, request: existingById }, 200);

  const duplicateUtr = allRequests.find((r) => r && String(r.utrNumber || '').toLowerCase() === utrNumber.toLowerCase() && r.status !== 'denied');
  if (duplicateUtr) return jsonResponse({ ok: false, error: 'This UTR/reference number has already been submitted.' }, 409);

  const record = {
    requestId, email, userEmail: email, accountKey: email, utrNumber,
    planDays, planDurationDays: planDays, status: 'pending',
    submittedAt, submittedAtIso: new Date(submittedAt).toISOString(),
    deviceId, deviceInfo, reviewedAt: null, reviewedBy: null, premiumExpiresAt: null
  };

  allRequests.unshift(record);
  const updatedAll = await saveAllRequests(store, allRequests);
  await syncUserRequestsIndex(store, email, updatedAll);
  return jsonResponse({ ok: true, serverNowMs: nowMs, request: record }, 200);
}

async function handleAdminRequests(request, env) {
  if (!isAdminCaller(request)) return jsonResponse({ ok: false, error: 'Admin privileges required.' }, 403);
  const nowMs = Date.now();
  const store = env.FXFINE_STORE;
  const [requests, rawEntitlements] = await Promise.all([loadAllRequests(store), loadAllEntitlementsMap(store)]);

  let pendingCount = 0, approvedCount = 0, deniedCount = 0;
  for (const req of requests) {
    if (!req) continue;
    if (req.status === 'approved') approvedCount++;
    else if (req.status === 'denied') deniedCount++;
    else pendingCount++;
  }

  const entitlements = {};
  for (const [k, rawEnt] of Object.entries(rawEntitlements || {})) {
    const emailKey = normalizeEmail(k);
    if (!emailKey || !rawEnt || typeof rawEnt !== 'object') continue;
    entitlements[emailKey] = materializeEvaluatedEntitlement(rawEnt, nowMs);
  }

  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    requests,
    total: requests.length,
    pendingCount,
    approvedCount,
    deniedCount,
    entitlements
  }, 200);
}

async function handleAdminReview(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);
  if (!isAdminCaller(request, body)) return jsonResponse({ ok: false, error: 'Admin privileges required.' }, 403);

  const requestId = String(body.requestId || '').trim();
  const action = String(body.action || '').trim().toLowerCase();
  if (!requestId || (action !== 'approve' && action !== 'deny')) {
    return jsonResponse({ ok: false, error: 'Valid requestId and action ("approve" | "deny") are required.' }, 400);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const store = env.FXFINE_STORE;
  const allRequests = await loadAllRequests(store);
  const idx = allRequests.findIndex((r) => r && r.requestId === requestId);
  if (idx === -1) return jsonResponse({ ok: false, error: 'UTR request not found.' }, 404);

  const req = allRequests[idx];
  const email = normalizeEmail(req.email || req.userEmail || req.accountKey);
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Request does not have a valid user email.' }, 400);

  if (req.status === 'approved' && action === 'approve') {
    const existingEnt = await store.get(KV_KEYS.entitlement(email), 'json');
    return jsonResponse({
      ok: true,
      idempotent: true,
      serverNowMs: nowMs,
      request: req,
      entitlement: materializeEvaluatedEntitlement(existingEnt, nowMs)
    }, 200);
  }
  if (req.status === 'denied' && action === 'deny') {
    return jsonResponse({ ok: true, idempotent: true, serverNowMs: nowMs, request: req, entitlement: null }, 200);
  }

  const reviewMs = Math.max(nowMs, Number(req.submittedAt || 0) + 1);
  const reviewIso = new Date(reviewMs).toISOString();

  if (action === 'approve') {
    const planDays = clampPlanDays(body.planDays || req.planDays || req.planDurationDays, 30);
    const existingEnt = await store.get(KV_KEYS.entitlement(email), 'json');
    const existingEval = evaluateEntitlement(existingEnt, nowMs);
    const baseMs = (existingEval.isActive && !existingEval.lifetime && existingEval.expiresAt && existingEval.expiresAt > nowMs)
      ? existingEval.expiresAt
      : nowMs;
    const expiresMs = baseMs + Math.round(planDays * 86400000);
    const premiumExpiresAt = new Date(expiresMs).toISOString();

    const updatedReq = {
      ...req, email, userEmail: email, accountKey: email, status: 'approved',
      reviewedAt: reviewMs, reviewedAtIso: reviewIso, reviewedBy: MASTER_ADMIN_EMAIL,
      planDays, planDurationDays: planDays, premiumExpiresAt
    };
    allRequests[idx] = updatedReq;

    const entitlementRecord = {
      email, accountKey: email, isPremium: true, isActivePremium: true, isExpired: false,
      status: 'active', lifetime: false, plan: 'monthly_upi_99', planDurationDays: planDays,
      approvedAt: nowIso, premiumExpiresAt, grantedAt: nowMs, expiresAt: expiresMs,
      approvedBy: MASTER_ADMIN_EMAIL, grantedBy: MASTER_ADMIN_EMAIL,
      requestId: updatedReq.requestId, utrNumber: String(updatedReq.utrNumber || ''), utr: String(updatedReq.utrNumber || '')
    };

    const updatedAll = await saveAllRequests(store, allRequests);
    await Promise.all([syncUserRequestsIndex(store, email, updatedAll), saveEntitlementEverywhere(store, email, entitlementRecord)]);
    return jsonResponse({
      ok: true,
      serverNowMs: nowMs,
      request: updatedReq,
      entitlement: materializeEvaluatedEntitlement(entitlementRecord, nowMs)
    }, 200);
  }

  const deniedReq = {
    ...req, email, userEmail: email, accountKey: email, status: 'denied',
    reviewedAt: reviewMs, reviewedAtIso: reviewIso, reviewedBy: MASTER_ADMIN_EMAIL
  };
  allRequests[idx] = deniedReq;
  const updatedAll = await saveAllRequests(store, allRequests);
  await syncUserRequestsIndex(store, email, updatedAll);

  const existingEnt = await store.get(KV_KEYS.entitlement(email), 'json');
  let revokedEnt = null;
  if (existingEnt && (existingEnt.requestId === deniedReq.requestId || existingEnt.utrNumber === deniedReq.utrNumber)) {
    revokedEnt = {
      ...existingEnt, isPremium: false, isActivePremium: false, isExpired: false,
      status: 'revoked', lifetime: false,
      premiumExpiresAt: null, expiresAt: 0, approvedAt: nowIso, grantedAt: nowMs,
      approvedBy: MASTER_ADMIN_EMAIL, grantedBy: MASTER_ADMIN_EMAIL
    };
    await saveEntitlementEverywhere(store, email, revokedEnt);
  }
  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    request: deniedReq,
    entitlement: materializeEvaluatedEntitlement(revokedEnt, nowMs)
  }, 200);
}

async function handleAdminGrant(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);
  if (!isAdminCaller(request, body)) return jsonResponse({ ok: false, error: 'Admin privileges required.' }, 403);

  const email = normalizeEmail(body.email || body.accountKey);
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Valid email address is required.' }, 400);

  const store = env.FXFINE_STORE;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const action = String(body.action || (body.status === 'revoked' || body.isPremium === false ? 'revoke' : 'grant')).toLowerCase();

  if (action === 'revoke') {
    if (email === MASTER_ADMIN_EMAIL) return jsonResponse({ ok: false, error: 'Cannot revoke Master Super-Admin.' }, 400);
    const prev = await store.get(KV_KEYS.entitlement(email), 'json');
    const revokedRecord = {
      ...(prev || {}), email, accountKey: email, isPremium: false, isActivePremium: false, isExpired: false,
      status: 'revoked', lifetime: false, planDurationDays: null, approvedAt: nowIso,
      premiumExpiresAt: null, grantedAt: nowMs, expiresAt: 0,
      approvedBy: MASTER_ADMIN_EMAIL, grantedBy: MASTER_ADMIN_EMAIL,
      utrNumber: String((prev && prev.utrNumber) || body.utrNumber || ''),
      requestId: String((prev && prev.requestId) || body.requestId || '')
    };
    await saveEntitlementEverywhere(store, email, revokedRecord);
    return jsonResponse({
      ok: true,
      serverNowMs: nowMs,
      entitlement: materializeEvaluatedEntitlement(revokedRecord, nowMs)
    }, 200);
  }

  const lifetime = Boolean(body.lifetime) || email === MASTER_ADMIN_EMAIL;
  const durationMinutes = Number(body.durationMinutes);
  const rawDays = (Number.isFinite(durationMinutes) && durationMinutes > 0)
    ? (durationMinutes / 1440)
    : (body.planDurationDays ?? body.planDays);
  const planDays = lifetime ? null : clampPlanDays(rawDays, 30);

  let expiresMs = null;
  if (!lifetime) {
    const requestedExpMs = parseEpochMs(body.premiumExpiresAt) ?? parseEpochMs(body.expiresAt);
    if (requestedExpMs !== null) {
      expiresMs = requestedExpMs;
    } else if (Number.isFinite(durationMinutes) && durationMinutes > 0) {
      expiresMs = nowMs + Math.round(durationMinutes * 60000);
    } else {
      expiresMs = nowMs + Math.round(planDays * 86400000);
    }
  }

  const isAlreadyExpired = !lifetime && (expiresMs === null || expiresMs <= nowMs);
  const entitlementRecord = {
    email, accountKey: email,
    isPremium: lifetime || !isAlreadyExpired,
    isActivePremium: lifetime || !isAlreadyExpired,
    isExpired: isAlreadyExpired,
    status: (lifetime || !isAlreadyExpired) ? 'active' : 'expired',
    lifetime,
    plan: String(body.plan || (lifetime ? 'admin_lifetime' : 'admin_custom')),
    planDurationDays: planDays,
    approvedAt: nowIso,
    premiumExpiresAt: lifetime ? null : new Date(expiresMs).toISOString(),
    grantedAt: nowMs,
    expiresAt: lifetime ? null : expiresMs,
    approvedBy: MASTER_ADMIN_EMAIL,
    grantedBy: MASTER_ADMIN_EMAIL,
    utrNumber: String(body.utrNumber || body.utr || 'ADMIN-GRANT'),
    utr: String(body.utrNumber || body.utr || 'ADMIN-GRANT'),
    requestId: String(body.requestId || `adm_${nowMs}`)
  };

  await saveEntitlementEverywhere(store, email, entitlementRecord);
  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    entitlement: materializeEvaluatedEntitlement(entitlementRecord, nowMs)
  }, 200);
}

async function handleGetEntitlement(request, env, url) {
  const email = normalizeEmail(url.searchParams.get('email') || '');
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Valid email query parameter is required.' }, 400);

  const nowMs = Date.now();
  if (email === MASTER_ADMIN_EMAIL) {
    return jsonResponse({
      ok: true,
      serverNowMs: nowMs,
      email,
      isPremium: true,
      isActivePremium: true,
      isExpired: false,
      status: 'active',
      lifetime: true,
      planDurationDays: null,
      approvedAt: null,
      premiumExpiresAt: null,
      expiresAt: null,
      approvedBy: 'system',
      latestRequestStatus: null,
      latestRequest: null
    }, 200);
  }

  const store = env.FXFINE_STORE;
  const [entitlement, userRequests] = await Promise.all([
    store.get(KV_KEYS.entitlement(email), 'json'),
    store.get(KV_KEYS.userRequests(email), 'json')
  ]);

  const evalRes = evaluateEntitlement(entitlement, nowMs);
  const reqList = Array.isArray(userRequests) ? userRequests : [];
  const latestRequest = reqList.length ? reqList[0] : null;

  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    email,
    isPremium: evalRes.isActive,
    isActivePremium: evalRes.isActive,
    isExpired: evalRes.isExpired,
    status: evalRes.status,
    lifetime: evalRes.lifetime,
    planDurationDays: evalRes.planDurationDays,
    approvedAt: evalRes.approvedAt,
    premiumExpiresAt: evalRes.premiumExpiresAt,
    expiresAt: evalRes.expiresAt,
    approvedBy: evalRes.approvedBy,
    utrNumber: evalRes.utrNumber,
    requestId: evalRes.requestId,
    latestRequestStatus: latestRequest ? latestRequest.status : null,
    latestRequest,
    entitlement: materializeEvaluatedEntitlement(entitlement, nowMs)
  }, 200);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (!env || !env.FXFINE_STORE) {
      return jsonResponse({ ok: false, error: 'Server KV store FXFINE_STORE is not bound.' }, 500);
    }
    if (!checkSharedSecret(request, env)) {
      return jsonResponse({ ok: false, error: 'Unauthorized client secret.' }, 401);
    }

    const url = new URL(request.url);
    const path = trimTrailingSlashes(url.pathname);

    try {
      if (request.method === 'GET' && path === '/api/health') {
        return jsonResponse({ ok: true, service: 'fxFine-entitlement-edge', serverNowMs: Date.now(), timestamp: new Date().toISOString() }, 200);
      }
      if (request.method === 'POST' && path === '/api/utr/submit') {
        return await handleUtrSubmit(request, env);
      }
      if (request.method === 'GET' && path === '/api/admin/requests') {
        return await handleAdminRequests(request, env);
      }
      if (request.method === 'POST' && path === '/api/admin/review') {
        return await handleAdminReview(request, env);
      }
      if (request.method === 'POST' && path === '/api/admin/grant') {
        return await handleAdminGrant(request, env);
      }
      if (request.method === 'GET' && path === '/api/entitlement') {
        return await handleGetEntitlement(request, env, url);
      }
      return jsonResponse({ ok: false, error: 'Endpoint not found.' }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: err && err.message ? String(err.message) : 'Unexpected edge worker error.' }, 500);
    }
  }
};
// === END OF FXFINE WORKER ===
