// fxFine Auth, Trial, Workspace & Entitlement Edge API - Cloudflare Worker + KV
// Bind KV Namespace in Worker Settings: Variable name = FXFINE_STORE
// Optional Secrets in Worker Settings: APP_SHARED_SECRET, SMS_WEBHOOK_URL, SMS_WEBHOOK_TOKEN, EMAIL_WEBHOOK_URL, EMAIL_WEBHOOK_TOKEN, RESEND_API_KEY, EMAIL_FROM

const MASTER_ADMIN_EMAIL = 'singhkutta835@gmail.com';
const TRIAL_DURATION_MS = 72 * 60 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_TTL_SEC = 360;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RATE_WINDOW_MS = 10 * 60 * 1000;
const OTP_RATE_MAX = 8;

const KV_KEYS = {
  REQUESTS_ALL: 'requests:all',
  ENTITLEMENTS_ALL: 'entitlements:all',
  userRequests: (email) => `user_requests:${email}`,
  entitlement: (email) => `entitlement:${email}`,
  user: (email) => `user:${email}`,
  phone: (e164) => `phone:${e164}`,
  otp: (challengeId) => `otp:${challengeId}`,
  otpRate: (scope) => `otprate:${scope}`,
  workspace: (email) => `workspace:${email}`
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Email, X-App-Secret, X-Session-Token',
  'Access-Control-Max-Age': '86400'
};

const EMAIL_RE = new RegExp('^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$');
const PHONE_E164_RE = new RegExp('^\\+[1-9][0-9]{6,14}$');
const OTP_CODE_RE = new RegExp('^[0-9]{6}$');
const UTR_RE = new RegExp('^[A-Za-z0-9\\-_/.]{4,48}$');
const REPEAT_CHAR_RE = new RegExp('^(.)\\1+$');
const WS_RE = new RegExp('\\s+', 'g');
const NON_DIGIT_RE = new RegExp('[^0-9]', 'g');
const DIAL_CLEAN_RE = new RegExp('[^0-9+]', 'g');
const ISO_CLEAN_RE = new RegExp('[^A-Za-z]', 'g');

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return EMAIL_RE.test(email);
}

function normalizeUtr(raw) {
  return String(raw || '').trim().replace(WS_RE, '');
}

function isValidUtr(utr) {
  return Boolean(utr && utr.length >= 4 && utr.length <= 48 && UTR_RE.test(utr) && !REPEAT_CHAR_RE.test(utr));
}

function normalizeCountryCode(raw) {
  const cleaned = String(raw || '').trim().replace(DIAL_CLEAN_RE, '');
  const digits = cleaned.replace(NON_DIGIT_RE, '');
  if (!digits || digits.length > 4) return '+91';
  return '+' + digits;
}

function normalizePhoneE164(rawPhone, rawCountryCode) {
  const rawStr = String(rawPhone || '').trim();
  if (!rawStr) return '';
  if (rawStr.startsWith('+')) {
    const plusDigits = '+' + rawStr.replace(NON_DIGIT_RE, '');
    return PHONE_E164_RE.test(plusDigits) ? plusDigits : '';
  }
  let national = rawStr.replace(NON_DIGIT_RE, '');
  if (!national) return '';
  const cc = normalizeCountryCode(rawCountryCode || '+91');
  const ccDigits = cc.slice(1);
  if (national.startsWith('00')) {
    const intl = '+' + national.slice(2);
    return PHONE_E164_RE.test(intl) ? intl : '';
  }
  while (national.startsWith('0') && national.length > 7) {
    national = national.slice(1);
  }
  if (national.startsWith(ccDigits) && national.length >= ccDigits.length + 7 && national.length <= 15) {
    const candidate = '+' + national;
    return PHONE_E164_RE.test(candidate) ? candidate : '';
  }
  const combined = cc + national;
  return PHONE_E164_RE.test(combined) ? combined : '';
}

function maskPhone(e164) {
  const s = String(e164 || '');
  if (s.length <= 6) return s;
  return s.slice(0, 4) + '****' + s.slice(-4);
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

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function randomHex(byteCount = 16) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function randomSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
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
      hasRecord: false,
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
    hasRecord: true,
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

function evaluateTrialState(email, userRecord, phoneRecord, nowMs = Date.now()) {
  if (email === MASTER_ADMIN_EMAIL) {
    return {
      active: false,
      consumed: false,
      blockedByPhone: false,
      startedAtMs: null,
      startedAt: null,
      expiresAtMs: null,
      expiresAt: null,
      grantedToEmail: null,
      eligible: false
    };
  }
  const phoneConsumed = Boolean(phoneRecord && phoneRecord.trialConsumed);
  const userConsumed = Boolean(userRecord && userRecord.trialConsumed);
  const consumed = phoneConsumed || userConsumed;
  const grantedToEmail = normalizeEmail(
    (phoneRecord && (phoneRecord.trialGrantedToEmail || phoneRecord.primaryEmail))
    || (userRecord && userRecord.trialOriginEmail)
    || ''
  );
  const startedAtMs = parseEpochMs((phoneRecord && phoneRecord.trialStartedAt) || (userRecord && userRecord.trialStartedAt));
  const expiresAtMs = parseEpochMs((phoneRecord && phoneRecord.trialExpiresAt) || (userRecord && userRecord.trialExpiresAt));
  const blockedByPhone = Boolean(phoneConsumed && grantedToEmail && grantedToEmail !== email);
  const belongsToUser = !grantedToEmail || grantedToEmail === email;
  const active = Boolean(consumed && belongsToUser && !blockedByPhone && expiresAtMs !== null && expiresAtMs > nowMs);

  return {
    active,
    consumed,
    blockedByPhone,
    startedAtMs,
    startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
    expiresAtMs,
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    grantedToEmail: grantedToEmail || null,
    eligible: !consumed
  };
}

function buildUnifiedAccessPayload(email, entitlement, userRecord, phoneRecord, latestRequest, nowMs = Date.now()) {
  if (email === MASTER_ADMIN_EMAIL) {
    return {
      ok: true,
      serverNowMs: nowMs,
      email,
      isPremium: true,
      isActivePremium: true,
      isPaidPremium: true,
      isExpired: false,
      status: 'active',
      accessSource: 'admin',
      lifetime: true,
      planDurationDays: null,
      approvedAt: null,
      premiumExpiresAt: null,
      expiresAt: null,
      approvedBy: 'system',
      latestRequestStatus: null,
      latestRequest: null,
      entitlement: null,
      trial: evaluateTrialState(email, userRecord, phoneRecord, nowMs)
    };
  }

  const paidEval = evaluateEntitlement(entitlement, nowMs);
  const trialEval = evaluateTrialState(email, userRecord, phoneRecord, nowMs);
  const matEnt = materializeEvaluatedEntitlement(entitlement, nowMs);

  if (paidEval.isActive) {
    return {
      ok: true,
      serverNowMs: nowMs,
      email,
      isPremium: true,
      isActivePremium: true,
      isPaidPremium: true,
      isExpired: false,
      status: 'active',
      accessSource: 'paid',
      lifetime: paidEval.lifetime,
      planDurationDays: paidEval.planDurationDays,
      approvedAt: paidEval.approvedAt,
      premiumExpiresAt: paidEval.premiumExpiresAt,
      expiresAt: paidEval.expiresAt,
      approvedBy: paidEval.approvedBy,
      utrNumber: paidEval.utrNumber,
      requestId: paidEval.requestId,
      latestRequestStatus: latestRequest ? latestRequest.status : null,
      latestRequest: latestRequest || null,
      entitlement: matEnt,
      trial: trialEval
    };
  }

  if (trialEval.active) {
    return {
      ok: true,
      serverNowMs: nowMs,
      email,
      isPremium: true,
      isActivePremium: true,
      isPaidPremium: false,
      isExpired: false,
      status: 'trial_active',
      accessSource: 'trial',
      lifetime: false,
      plan: 'trial_72h',
      planDurationDays: 3,
      approvedAt: trialEval.startedAt,
      premiumExpiresAt: trialEval.expiresAt,
      expiresAt: trialEval.expiresAtMs,
      approvedBy: 'fxfine_cloud_trial',
      utrNumber: 'TRIAL-72H',
      requestId: '',
      latestRequestStatus: latestRequest ? latestRequest.status : null,
      latestRequest: latestRequest || null,
      entitlement: matEnt,
      trial: trialEval
    };
  }

  let status = 'none';
  if (paidEval.status === 'revoked') status = 'revoked';
  else if (paidEval.hasRecord && paidEval.isExpired) status = 'expired';
  else if (trialEval.consumed) status = 'trial_expired';

  return {
    ok: true,
    serverNowMs: nowMs,
    email,
    isPremium: false,
    isActivePremium: false,
    isPaidPremium: false,
    isExpired: status === 'expired' || status === 'trial_expired',
    status,
    accessSource: 'none',
    lifetime: false,
    planDurationDays: paidEval.hasRecord ? paidEval.planDurationDays : null,
    approvedAt: paidEval.approvedAt || trialEval.startedAt || null,
    premiumExpiresAt: paidEval.premiumExpiresAt || trialEval.expiresAt || null,
    expiresAt: paidEval.hasRecord ? paidEval.expiresAt : (trialEval.expiresAtMs || null),
    approvedBy: paidEval.approvedBy || null,
    utrNumber: paidEval.utrNumber || '',
    requestId: paidEval.requestId || '',
    latestRequestStatus: latestRequest ? latestRequest.status : null,
    latestRequest: latestRequest || null,
    entitlement: matEnt,
    trial: trialEval
  };
}

function sanitizeProfileInput(rawProfile, fallback = null) {
  const prev = fallback && typeof fallback === 'object' ? fallback : {};
  const src = rawProfile && typeof rawProfile === 'object' ? rawProfile : {};
  const name = String(src.name !== undefined ? src.name : (prev.name || '')).trim().slice(0, 80);
  const ageNum = Number(src.age !== undefined ? src.age : prev.age);
  const age = (Number.isInteger(ageNum) && ageNum >= 13 && ageNum <= 99) ? ageNum : null;
  const createdAt = parseEpochMs(src.createdAt || prev.createdAt) || Date.now();
  return { name, age, createdAt };
}

function sanitizeWorkspaceInput(rawWs, email, nowMs) {
  if (!rawWs || typeof rawWs !== 'object') return null;
  const savedAt = parseEpochMs(rawWs.savedAt) || nowMs;
  const drawings = Array.isArray(rawWs.drawings) ? rawWs.drawings.slice(0, 1500) : [];
  const tradingSrc = rawWs.trading && typeof rawWs.trading === 'object' ? rawWs.trading : {};
  const trading = {
    initialBalance: Number.isFinite(Number(tradingSrc.initialBalance)) ? Number(tradingSrc.initialBalance) : 10000,
    balance: Number.isFinite(Number(tradingSrc.balance)) ? Number(tradingSrc.balance) : 10000,
    leverage: Number.isFinite(Number(tradingSrc.leverage)) ? Number(tradingSrc.leverage) : 100,
    openPositions: Array.isArray(tradingSrc.openPositions) ? tradingSrc.openPositions.slice(0, 250) : [],
    history: Array.isArray(tradingSrc.history) ? tradingSrc.history.slice(0, 1500) : [],
    nextPosSeq: Number.isFinite(Number(tradingSrc.nextPosSeq)) ? Number(tradingSrc.nextPosSeq) : 1,
    activeDrawerTab: String(tradingSrc.activeDrawerTab || 'trade').slice(0, 24),
    ticket: (tradingSrc.ticket && typeof tradingSrc.ticket === 'object') ? tradingSrc.ticket : {}
  };

  return {
    version: Number(rawWs.version) || 2,
    email,
    savedAt,
    updatedAt: nowMs,
    symbol: String(rawWs.symbol || 'XAUUSD').slice(0, 32),
    fileName: String(rawWs.fileName || '').slice(0, 160),
    activeTf: String(rawWs.activeTf || '1m').slice(0, 12),
    mt5QuickTradeActive: Boolean(rawWs.mt5QuickTradeActive),
    pricePrecision: Number.isFinite(Number(rawWs.pricePrecision)) ? Number(rawWs.pricePrecision) : 2,
    sourceIntervalSec: Number.isFinite(Number(rawWs.sourceIntervalSec)) ? Number(rawWs.sourceIntervalSec) : 60,
    rightBarIndex: Number.isFinite(Number(rawWs.rightBarIndex)) ? Number(rawWs.rightBarIndex) : 0,
    viewRightTime: Number.isFinite(Number(rawWs.viewRightTime)) ? Number(rawWs.viewRightTime) : null,
    barSpacing: Number.isFinite(Number(rawWs.barSpacing)) ? Number(rawWs.barSpacing) : 9,
    autoScale: rawWs.autoScale !== false,
    manualScrollActive: Boolean(rawWs.manualScrollActive),
    lockToLatest: rawWs.lockToLatest !== false,
    priceMin: Number.isFinite(Number(rawWs.priceMin)) ? Number(rawWs.priceMin) : 0,
    priceMax: Number.isFinite(Number(rawWs.priceMax)) ? Number(rawWs.priceMax) : 100,
    drawings,
    nextDrawingSeq: Number.isFinite(Number(rawWs.nextDrawingSeq)) ? Number(rawWs.nextDrawingSeq) : 1,
    toolDefaults: (rawWs.toolDefaults && typeof rawWs.toolDefaults === 'object') ? rawWs.toolDefaults : {},
    settings: (rawWs.settings && typeof rawWs.settings === 'object') ? rawWs.settings : {},
    replay: (rawWs.replay && typeof rawWs.replay === 'object') ? rawWs.replay : {},
    trading,
    specialTools: (rawWs.specialTools && typeof rawWs.specialTools === 'object') ? rawWs.specialTools : {}
  };
}

async function checkAndIncrementOtpRateLimit(store, scopeKey, nowMs) {
  const key = KV_KEYS.otpRate(scopeKey);
  const existing = await store.get(key, 'json');
  if (existing && typeof existing === 'object' && (nowMs - Number(existing.windowStart || 0)) < OTP_RATE_WINDOW_MS) {
    if (Number(existing.count || 0) >= OTP_RATE_MAX) {
      return false;
    }
    await store.put(key, JSON.stringify({
      windowStart: Number(existing.windowStart),
      count: Number(existing.count || 0) + 1
    }), { expirationTtl: 600 });
    return true;
  }
  await store.put(key, JSON.stringify({ windowStart: nowMs, count: 1 }), { expirationTtl: 600 });
  return true;
}

async function tryDispatchExternalOtp(env, channel, email, phone, code) {
  if (channel === 'phone' && env.SMS_WEBHOOK_URL) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (env.SMS_WEBHOOK_TOKEN) headers['Authorization'] = `Bearer ${env.SMS_WEBHOOK_TOKEN}`;
      const res = await fetch(String(env.SMS_WEBHOOK_URL), {
        method: 'POST',
        headers,
        body: JSON.stringify({ to: phone, phone, email, code, app: 'fxFine', expiresMinutes: 5 })
      });
      if (res && res.ok) return 'sms';
    } catch (_) {}
  }

  if (channel === 'email' && env.EMAIL_WEBHOOK_URL) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (env.EMAIL_WEBHOOK_TOKEN) headers['Authorization'] = `Bearer ${env.EMAIL_WEBHOOK_TOKEN}`;
      const res = await fetch(String(env.EMAIL_WEBHOOK_URL), {
        method: 'POST',
        headers,
        body: JSON.stringify({ to: email, email, phone, code, subject: 'fxFine Verification Code', expiresMinutes: 5 })
      });
      if (res && res.ok) return 'email';
    } catch (_) {}
  }

  if (channel === 'email' && env.RESEND_API_KEY) {
    try {
      const fromAddr = String(env.EMAIL_FROM || 'fxFine <onboarding@resend.dev>');
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${env.RESEND_API_KEY}`
        },
        body: JSON.stringify({
          from: fromAddr,
          to: [email],
          subject: `fxFine verification code: ${code}`,
          text: `Your fxFine verification code is ${code}. It expires in 5 minutes.`
        })
      });
      if (res && res.ok) return 'email';
    } catch (_) {}
  }

  return 'cloud_otp_box';
}

async function handleAuthSendOtp(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);

  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) {
    return jsonResponse({ ok: false, error: 'A valid Gmail address is required.' }, 400);
  }

  const countryCode = normalizeCountryCode(body.countryCode || '+91');
  const countryIso = String(body.countryIso || 'IN').toUpperCase().replace(ISO_CLEAN_RE, '').slice(0, 2) || 'IN';
  const phone = normalizePhoneE164(body.phone, countryCode);
  if (!phone) {
    return jsonResponse({ ok: false, error: 'Enter a valid mobile number with country code.' }, 400);
  }

  const channel = String(body.channel || 'phone').toLowerCase() === 'email' ? 'email' : 'phone';
  const store = env.FXFINE_STORE;
  const nowMs = Date.now();
  const rateScope = channel === 'email' ? `email:${email}` : `phone:${phone}`;
  const allowed = await checkAndIncrementOtpRateLimit(store, rateScope, nowMs);
  if (!allowed) {
    return jsonResponse({ ok: false, error: 'Too many OTP requests. Please wait a few minutes and try again.' }, 429);
  }

  const challengeId = `otp_${nowMs}_${randomHex(8)}`;
  const code = randomSixDigitCode();
  const salt = randomHex(8);
  const otpHash = await sha256Hex(`${salt}:${code}:${challengeId}`);
  const expiresAt = nowMs + OTP_TTL_MS;

  const challenge = {
    challengeId,
    channel,
    email,
    phone,
    countryCode,
    countryIso,
    salt,
    otpHash,
    attemptsLeft: OTP_MAX_ATTEMPTS,
    createdAt: nowMs,
    expiresAt,
    verified: false
  };

  await store.put(KV_KEYS.otp(challengeId), JSON.stringify(challenge), { expirationTtl: OTP_TTL_SEC });
  const deliveryMode = await tryDispatchExternalOtp(env, channel, email, phone, code);

  const [userRecord, phoneRecord] = await Promise.all([
    store.get(KV_KEYS.user(email), 'json'),
    store.get(KV_KEYS.phone(phone), 'json')
  ]);
  const trialPreview = evaluateTrialState(email, userRecord, phoneRecord, nowMs);

  const resp = {
    ok: true,
    serverNowMs: nowMs,
    challengeId,
    channel,
    email,
    phone,
    maskedPhone: maskPhone(phone),
    deliveryMode,
    expiresInSec: Math.round(OTP_TTL_MS / 1000),
    expiresAt,
    trialPreview
  };
  if (deliveryMode === 'cloud_otp_box') {
    resp.cloudOtpCode = code;
  }
  return jsonResponse(resp, 200);
}

async function handleAuthVerifyOtp(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);

  const challengeId = String(body.challengeId || '').trim();
  const email = normalizeEmail(body.email);
  const countryCode = normalizeCountryCode(body.countryCode || '+91');
  const phone = normalizePhoneE164(body.phone, countryCode);
  const code = String(body.code || '').trim().replace(NON_DIGIT_RE, '');

  if (!challengeId || !isValidEmail(email) || !phone) {
    return jsonResponse({ ok: false, error: 'Missing OTP challenge, email, or mobile number.' }, 400);
  }
  if (!OTP_CODE_RE.test(code)) {
    return jsonResponse({ ok: false, error: 'Enter the 6-digit verification code.' }, 400);
  }

  const store = env.FXFINE_STORE;
  const nowMs = Date.now();
  const challenge = await store.get(KV_KEYS.otp(challengeId), 'json');
  if (!challenge || typeof challenge !== 'object') {
    return jsonResponse({ ok: false, error: 'OTP session expired or not found. Request a new code.' }, 404);
  }
  if (challenge.verified) {
    return jsonResponse({ ok: false, error: 'This OTP code has already been used. Request a new code.' }, 409);
  }
  if (challenge.email !== email || challenge.phone !== phone) {
    return jsonResponse({ ok: false, error: 'Verification challenge does not match this account.' }, 403);
  }
  if (nowMs >= Number(challenge.expiresAt || 0)) {
    await store.delete(KV_KEYS.otp(challengeId));
    return jsonResponse({ ok: false, error: 'OTP code expired. Please request a fresh code.' }, 410);
  }
  if (Number(challenge.attemptsLeft || 0) <= 0) {
    await store.delete(KV_KEYS.otp(challengeId));
    return jsonResponse({ ok: false, error: 'Too many incorrect attempts. Please request a new code.' }, 429);
  }

  const candidateHash = await sha256Hex(`${challenge.salt}:${code}:${challengeId}`);
  if (candidateHash !== challenge.otpHash) {
    const remaining = Math.max(0, Number(challenge.attemptsLeft || 1) - 1);
    if (remaining <= 0) {
      await store.delete(KV_KEYS.otp(challengeId));
      return jsonResponse({ ok: false, error: 'Incorrect OTP. Maximum attempts reached; request a new code.', attemptsLeft: 0 }, 400);
    }
    challenge.attemptsLeft = remaining;
    await store.put(KV_KEYS.otp(challengeId), JSON.stringify(challenge), { expirationTtl: OTP_TTL_SEC });
    return jsonResponse({ ok: false, error: `Incorrect OTP code. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`, attemptsLeft: remaining }, 400);
  }

  await store.delete(KV_KEYS.otp(challengeId));

  const [existingUser, existingPhone, existingEnt, userRequests, existingWorkspace] = await Promise.all([
    store.get(KV_KEYS.user(email), 'json'),
    store.get(KV_KEYS.phone(phone), 'json'),
    store.get(KV_KEYS.entitlement(email), 'json'),
    store.get(KV_KEYS.userRequests(email), 'json'),
    store.get(KV_KEYS.workspace(email), 'json')
  ]);

  const phoneRec = (existingPhone && typeof existingPhone === 'object') ? { ...existingPhone } : {
    phone,
    countryCode: challenge.countryCode || countryCode,
    countryIso: challenge.countryIso || 'IN',
    linkedEmails: [],
    primaryEmail: email,
    trialConsumed: false,
    trialGrantedToEmail: null,
    trialStartedAt: null,
    trialExpiresAt: null,
    firstVerifiedAt: nowMs,
    lastVerifiedAt: nowMs
  };

  const userRec = (existingUser && typeof existingUser === 'object') ? { ...existingUser } : {
    email,
    phone,
    countryCode: challenge.countryCode || countryCode,
    countryIso: challenge.countryIso || 'IN',
    authMethod: challenge.channel === 'email' ? 'email_otp' : 'phone_otp',
    trialConsumed: false,
    trialOriginEmail: null,
    trialStartedAt: null,
    trialExpiresAt: null,
    profile: { name: '', age: null, createdAt: nowMs },
    createdAt: nowMs,
    updatedAt: nowMs
  };

  let trialNewlyGranted = false;
  let trialBlockedReason = '';

  if (email !== MASTER_ADMIN_EMAIL) {
    if (!phoneRec.trialConsumed && !userRec.trialConsumed) {
      const trialEndMs = nowMs + TRIAL_DURATION_MS;
      phoneRec.trialConsumed = true;
      phoneRec.trialGrantedToEmail = email;
      phoneRec.trialStartedAt = nowMs;
      phoneRec.trialExpiresAt = trialEndMs;

      userRec.trialConsumed = true;
      userRec.trialOriginEmail = email;
      userRec.trialStartedAt = nowMs;
      userRec.trialExpiresAt = trialEndMs;
      trialNewlyGranted = true;
    } else if (phoneRec.trialConsumed && phoneRec.trialGrantedToEmail && phoneRec.trialGrantedToEmail !== email) {
      userRec.trialConsumed = true;
      userRec.trialOriginEmail = phoneRec.trialGrantedToEmail;
      userRec.trialStartedAt = phoneRec.trialStartedAt || userRec.trialStartedAt;
      userRec.trialExpiresAt = phoneRec.trialExpiresAt || userRec.trialExpiresAt;
      trialBlockedReason = 'mobile_trial_already_consumed';
    } else if (userRec.trialConsumed && !phoneRec.trialConsumed) {
      phoneRec.trialConsumed = true;
      phoneRec.trialGrantedToEmail = userRec.trialOriginEmail || email;
      phoneRec.trialStartedAt = userRec.trialStartedAt || nowMs;
      phoneRec.trialExpiresAt = userRec.trialExpiresAt || nowMs;
      trialBlockedReason = 'account_trial_already_consumed';
    } else if (phoneRec.trialExpiresAt && nowMs >= Number(phoneRec.trialExpiresAt)) {
      trialBlockedReason = 'trial_expired';
    }
  }

  const linkedSet = new Set(Array.isArray(phoneRec.linkedEmails) ? phoneRec.linkedEmails.map(normalizeEmail).filter(Boolean) : []);
  linkedSet.add(email);
  phoneRec.linkedEmails = Array.from(linkedSet);
  phoneRec.countryCode = challenge.countryCode || countryCode;
  phoneRec.countryIso = challenge.countryIso || phoneRec.countryIso || 'IN';
  phoneRec.lastVerifiedAt = nowMs;

  const sessionToken = randomHex(24);
  const sessionTokenHash = await sha256Hex(sessionToken);

  userRec.email = email;
  userRec.phone = phone;
  userRec.countryCode = challenge.countryCode || countryCode;
  userRec.countryIso = challenge.countryIso || userRec.countryIso || 'IN';
  userRec.phoneVerifiedAt = nowMs;
  userRec.authMethod = challenge.channel === 'email' ? 'email_otp' : 'phone_otp';
  userRec.sessionTokenHash = sessionTokenHash;
  userRec.sessionIssuedAt = nowMs;
  userRec.updatedAt = nowMs;

  await Promise.all([
    store.put(KV_KEYS.phone(phone), JSON.stringify(phoneRec)),
    store.put(KV_KEYS.user(email), JSON.stringify(userRec))
  ]);

  const reqList = Array.isArray(userRequests) ? userRequests : [];
  const latestRequest = reqList.length ? reqList[0] : null;
  const access = buildUnifiedAccessPayload(email, existingEnt, userRec, phoneRec, latestRequest, nowMs);

  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    sessionToken,
    trialNewlyGranted,
    trialBlockedReason,
    user: {
      email: userRec.email,
      phone: userRec.phone,
      countryCode: userRec.countryCode,
      countryIso: userRec.countryIso,
      authMethod: userRec.authMethod,
      phoneVerifiedAt: userRec.phoneVerifiedAt,
      profile: userRec.profile || null,
      createdAt: userRec.createdAt,
      updatedAt: userRec.updatedAt
    },
    mobileIdentity: {
      phone: phoneRec.phone,
      trialConsumed: Boolean(phoneRec.trialConsumed),
      trialGrantedToEmail: phoneRec.trialGrantedToEmail || null,
      trialStartedAt: phoneRec.trialStartedAt || null,
      trialExpiresAt: phoneRec.trialExpiresAt || null,
      linkedAccountsCount: phoneRec.linkedEmails.length
    },
    access,
    workspace: existingWorkspace || null
  }, 200);
}

async function authorizeUserStateCall(request, store, email) {
  const userRec = await store.get(KV_KEYS.user(email), 'json');
  const providedToken = String(request.headers.get('X-Session-Token') || '').trim();
  if (!userRec || !userRec.sessionTokenHash) {
    return { authorized: false, status: 401, error: 'Account session requires OTP verification.', userRec: null };
  }
  if (!providedToken) {
    return { authorized: false, status: 401, error: 'Missing X-Session-Token header.', userRec };
  }
  const providedHash = await sha256Hex(providedToken);
  if (providedHash !== userRec.sessionTokenHash) {
    return { authorized: false, status: 401, error: 'Invalid or expired session token. Please sign in again.', userRec };
  }
  return { authorized: true, status: 200, error: '', userRec };
}

async function handleGetUserState(request, env, url) {
  const email = normalizeEmail(url.searchParams.get('email') || '');
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Valid email query parameter is required.' }, 400);

  const store = env.FXFINE_STORE;
  const authRes = await authorizeUserStateCall(request, store, email);
  if (!authRes.authorized) {
    return jsonResponse({ ok: false, error: authRes.error }, authRes.status);
  }

  const nowMs = Date.now();
  const userRec = authRes.userRec;
  const [phoneRec, entRec, userRequests, workspaceRec] = await Promise.all([
    userRec.phone ? store.get(KV_KEYS.phone(userRec.phone), 'json') : Promise.resolve(null),
    store.get(KV_KEYS.entitlement(email), 'json'),
    store.get(KV_KEYS.userRequests(email), 'json'),
    store.get(KV_KEYS.workspace(email), 'json')
  ]);

  const reqList = Array.isArray(userRequests) ? userRequests : [];
  const access = buildUnifiedAccessPayload(email, entRec, userRec, phoneRec, reqList[0] || null, nowMs);

  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    user: {
      email: userRec.email,
      phone: userRec.phone || '',
      countryCode: userRec.countryCode || '+91',
      countryIso: userRec.countryIso || 'IN',
      profile: userRec.profile || null,
      updatedAt: userRec.updatedAt || nowMs
    },
    access,
    workspace: workspaceRec || null
  }, 200);
}

async function handleSaveUserState(request, env) {
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);

  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) return jsonResponse({ ok: false, error: 'Valid email address is required.' }, 400);

  const store = env.FXFINE_STORE;
  const authRes = await authorizeUserStateCall(request, store, email);
  if (!authRes.authorized) {
    return jsonResponse({ ok: false, error: authRes.error }, authRes.status);
  }

  const nowMs = Date.now();
  const userRec = { ...authRes.userRec };
  if (body.profile && typeof body.profile === 'object') {
    userRec.profile = sanitizeProfileInput(body.profile, userRec.profile);
    userRec.updatedAt = nowMs;
    await store.put(KV_KEYS.user(email), JSON.stringify(userRec));
  }

  let savedWorkspace = null;
  if (body.workspace && typeof body.workspace === 'object') {
    const cleanWs = sanitizeWorkspaceInput(body.workspace, email, nowMs);
    if (cleanWs) {
      const existingWs = await store.get(KV_KEYS.workspace(email), 'json');
      if (!existingWs || Number(cleanWs.savedAt || 0) >= Number(existingWs.savedAt || 0)) {
        await store.put(KV_KEYS.workspace(email), JSON.stringify(cleanWs));
        savedWorkspace = cleanWs;
      } else {
        savedWorkspace = existingWs;
      }
    }
  }

  return jsonResponse({
    ok: true,
    serverNowMs: nowMs,
    profile: userRec.profile || null,
    savedAt: savedWorkspace ? savedWorkspace.savedAt : nowMs
  }, 200);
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
  const store = env.FXFINE_STORE;
  const [entitlement, userRequests, userRecord] = await Promise.all([
    store.get(KV_KEYS.entitlement(email), 'json'),
    store.get(KV_KEYS.userRequests(email), 'json'),
    store.get(KV_KEYS.user(email), 'json')
  ]);

  let phoneRecord = null;
  if (userRecord && userRecord.phone) {
    phoneRecord = await store.get(KV_KEYS.phone(userRecord.phone), 'json');
  }

  const reqList = Array.isArray(userRequests) ? userRequests : [];
  const payload = buildUnifiedAccessPayload(email, entitlement, userRecord, phoneRecord, reqList[0] || null, nowMs);
  return jsonResponse(payload, 200);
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
      if (request.method === 'POST' && path === '/api/auth/send-otp') {
        return await handleAuthSendOtp(request, env);
      }
      if (request.method === 'POST' && path === '/api/auth/verify-otp') {
        return await handleAuthVerifyOtp(request, env);
      }
      if (request.method === 'GET' && path === '/api/user/state') {
        return await handleGetUserState(request, env, url);
      }
      if (request.method === 'POST' && path === '/api/user/state') {
        return await handleSaveUserState(request, env);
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
