const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_STATE_FILE = path.join(os.tmpdir(), 'calert-v2-api-state.json');
const ALERT_UNIT_PRICE_CENTS = 1;
const TRIAGE_UNIT_PRICE_CENTS = 2;
const RAZORPAY_PRICING_URL =
  process.env.CALERT_CHECKOUT_URL || 'https://calert.crosetta.com/pricing/#api-usage';

function getFreeAlertsLimit() {
  return Number(process.env.CALERT_FREE_ALERTS_LIMIT || 100);
}

function getFreeTriageLimit() {
  return Number(process.env.CALERT_FREE_TRIAGE_LIMIT || 10);
}

function getStateFile() {
  return process.env.CALERT_STATE_FILE || DEFAULT_STATE_FILE;
}

function loadState() {
  const file = getStateFile();
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch {
    // ignore corrupt state
  }
  return {
    workspaces: {},
    apiKeys: {},
    alerts: {},
    idempotency: {},
    processedWebhooks: {},
  };
}

function saveState(state) {
  const file = getStateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
}

function hashKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function currentMonthKey() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function ensureWorkspace(state, workspaceId) {
  const month = currentMonthKey();
  if (!state.workspaces[workspaceId]) {
    state.workspaces[workspaceId] = {
      workspaceId,
      tier: 'free',
      creditsCents: 0,
      month,
      alertsUsed: 0,
      triageUsed: 0,
      createdAt: new Date().toISOString(),
    };
  }
  const ws = state.workspaces[workspaceId];
  if (ws.month !== month) {
    ws.month = month;
    ws.alertsUsed = 0;
    ws.triageUsed = 0;
  }
  return ws;
}

function buildCheckoutUrl(workspaceId, pack) {
  const sep = RAZORPAY_PRICING_URL.includes('?') ? '&' : '?';
  return `${RAZORPAY_PRICING_URL.split('#')[0]}${sep}workspace_id=${encodeURIComponent(
    workspaceId,
  )}&pack=${encodeURIComponent(pack || 'credits_1000')}#api-usage`;
}

function formatUsage(ws) {
  const freeAlerts = getFreeAlertsLimit();
  const freeTriage = getFreeTriageLimit();
  return {
    workspaceId: ws.workspaceId,
    tier: ws.tier,
    month: ws.month,
    alertsUsed: ws.alertsUsed,
    alertsFreeLimit: freeAlerts,
    alertsRemainingFree: Math.max(0, freeAlerts - ws.alertsUsed),
    triageUsed: ws.triageUsed,
    triageFreeLimit: freeTriage,
    triageRemainingFree: Math.max(0, freeTriage - ws.triageUsed),
    creditsCents: ws.creditsCents,
    unitPricesCents: {
      alert: ALERT_UNIT_PRICE_CENTS,
      triage: TRIAGE_UNIT_PRICE_CENTS,
    },
    checkoutUrl: buildCheckoutUrl(ws.workspaceId, 'credits_1000'),
  };
}

function extractCalertKey(req) {
  const xKey = req.get('X-Api-Key') || '';
  const auth = req.get('Authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const raw = String(xKey || bearer || '').trim();
  return raw.startsWith('cal_live_') ? raw : '';
}

function consumeMeteredCall(ws, kind) {
  const isPaidTier = ws.tier === 'pro' || ws.tier === 'teams' || ws.tier === 'enterprise';
  const used = kind === 'triage' ? ws.triageUsed : ws.alertsUsed;
  const freeLimit = kind === 'triage' ? getFreeTriageLimit() : getFreeAlertsLimit();
  const unitPriceCents = kind === 'triage' ? TRIAGE_UNIT_PRICE_CENTS : ALERT_UNIT_PRICE_CENTS;

  if (isPaidTier || used < freeLimit) {
    if (kind === 'triage') ws.triageUsed += 1;
    else ws.alertsUsed += 1;
    return { allowed: true, chargedCents: 0, billingSource: isPaidTier ? 'subscription' : 'free_tier' };
  }

  if (ws.creditsCents >= unitPriceCents) {
    ws.creditsCents = Math.max(0, ws.creditsCents - unitPriceCents);
    if (kind === 'triage') ws.triageUsed += 1;
    else ws.alertsUsed += 1;
    return { allowed: true, chargedCents: unitPriceCents, billingSource: 'prepaid_credits' };
  }

  return { allowed: false, requiredCents: unitPriceCents, freeLimit };
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || '').trim(), 'utf8');
  const bufB = Buffer.from(String(b || '').trim(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyRazorpayPaymentSignature(orderId, paymentId, signature, secret) {
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  return timingSafeHexEqual(expected, signature);
}

function verifyRazorpayWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeHexEqual(expected, signatureHeader);
}

function getRequestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:8080')
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

async function generateTriageSummary(title, logs, sourceSystem) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (apiKey) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
          apiKey,
        )}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: `Triage this ${sourceSystem || 'system'} alert in JSON with keys root_cause (2 sentences), blast_radius, and recommended_command.\nTitle: ${title}\nLogs: ${String(
                      logs || '',
                    ).slice(0, 4000)}`,
                  },
                ],
              },
            ],
          }),
        },
      );
      if (resp.ok) {
        const data = await resp.json();
        const text =
          data?.candidates?.[0]?.content?.parts?.[0]?.text || 'Triage summary generated.';
        return { mode: 'gemini', summary: text };
      }
    } catch {
      // fallback below
    }
  }

  return {
    mode: 'deterministic',
    root_cause: `Alert "${title}" reported by ${sourceSystem || 'external system'}. Inspect attached logs and recent deployment state.`,
    blast_radius: 'Potentially affecting active workflow or service endpoint.',
    recommended_command: 'git status && tail -n 50 logs/error.log',
  };
}

function handleRazorpayWebhook(req, res) {
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
  const sig = req.get('X-Razorpay-Signature');

  if (!secret || !verifyRazorpayWebhookSignature(rawBody, sig, secret)) {
    return res.status(401).json({ error: 'Invalid or missing X-Razorpay-Signature webhook signature.' });
  }

  let event = {};
  try {
    event = JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    return res.status(400).json({ error: 'Invalid JSON webhook payload.' });
  }

  const payment = event?.payload?.payment?.entity;
  const order = event?.payload?.order?.entity;
  const eventId = String(
    req.get('X-Razorpay-Event-Id') ||
      payment?.id ||
      order?.id ||
      crypto.createHash('sha256').update(rawBody).digest('hex'),
  );

  const state = loadState();
  if (state.processedWebhooks[eventId]) {
    return res.status(200).json({ received: true, duplicate: true, eventId });
  }

  const notes = payment?.notes || order?.notes || {};
  const workspaceId = String(notes.workspace_id || '').trim();
  const eventName = String(event?.event || '');

  if (workspaceId && (eventName === 'payment.captured' || eventName === 'order.paid')) {
    const ws = ensureWorkspace(state, workspaceId);
    if (notes.tier === 'pro' || notes.tier === 'teams') {
      ws.tier = notes.tier;
    }
    const creditsToAdd = Number(notes.credits_cents || 1000);
    if (Number.isFinite(creditsToAdd) && creditsToAdd > 0) {
      ws.creditsCents += Math.round(creditsToAdd);
    }
  }

  state.processedWebhooks[eventId] = { processedAt: new Date().toISOString(), eventName };
  saveState(state);
  return res.status(200).json({ received: true, eventId, workspaceId });
}

function createCalertPublicRouter() {
  const router = express.Router();

  router.post('/keys', (req, res) => {
    const body = req.body || {};
    const state = loadState();
    const workspaceId =
      (body.workspaceId && String(body.workspaceId).trim()) ||
      `cal_ws_${crypto.randomBytes(6).toString('hex')}`;

    const ws = ensureWorkspace(state, workspaceId);
    const rawKey = `cal_live_${crypto.randomBytes(20).toString('hex')}`;
    const keyHash = hashKey(rawKey);
    const keyId = `key_${crypto.randomBytes(6).toString('hex')}`;

    state.apiKeys[keyHash] = {
      id: keyId,
      workspaceId: ws.workspaceId,
      label: String(body.label || 'default').slice(0, 64),
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    saveState(state);

    return res.status(201).json({
      apiKey: rawKey,
      keyId,
      workspaceId: ws.workspaceId,
      usage: formatUsage(ws),
      note: 'Pass via Authorization: Bearer <apiKey> or X-Api-Key.',
    });
  });

  // Auth middleware for all remaining /v1/calert/* routes
  router.use((req, res, next) => {
    const rawKey = extractCalertKey(req);
    const state = loadState();
    const record = rawKey ? state.apiKeys[hashKey(rawKey)] : null;
    if (!record || record.status !== 'active') {
      return res.status(401).json({
        error: 'Unauthorized. Provide a Calert API key (cal_live_...) via X-Api-Key or Bearer token.',
      });
    }
    req.calertState = state;
    req.calertWorkspace = ensureWorkspace(state, record.workspaceId);
    next();
  });

  router.get('/usage', (req, res) => {
    saveState(req.calertState);
    return res.status(200).json(formatUsage(req.calertWorkspace));
  });

  // Create Razorpay Order for prepaid credits / Pro upgrade (or sandbox topup)
  router.post('/billing/topup', async (req, res) => {
    const body = req.body || {};
    const ws = req.calertWorkspace;
    const creditsCents = Number(body.creditsCents ?? 1000);
    if (!Number.isFinite(creditsCents) || creditsCents < 100) {
      return res.status(400).json({ error: 'Minimum top-up is 100 cents ($1.00).' });
    }

    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
    const currency = String(body.currency || 'USD').toUpperCase();
    const amountMinor = Math.round(
      body.amount !== undefined ? Number(body.amount) : currency === 'INR' ? 85000 : creditsCents,
    );

    if (keyId && keySecret) {
      try {
        const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const rzpResp = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountMinor,
            currency,
            receipt: `cal_${ws.workspaceId}_${Date.now()}`.slice(0, 40),
            notes: {
              workspace_id: ws.workspaceId,
              credits_cents: String(Math.round(creditsCents)),
              tier: body.tier === 'pro' || body.tier === 'teams' ? body.tier : '',
            },
          }),
        });
        const order = await rzpResp.json();
        if (!rzpResp.ok) {
          return res.status(rzpResp.status).json({ error: order?.error?.description || 'Razorpay order creation failed.' });
        }
        return res.status(200).json({
          mode: 'razorpay',
          key_id: keyId,
          order_id: order.id,
          amount: order.amount,
          currency: order.currency,
          workspaceId: ws.workspaceId,
          usage: formatUsage(ws),
        });
      } catch (err) {
        return res.status(500).json({ error: String(err) });
      }
    }

    // Sandbox / instant top-up when Razorpay credentials aren't attached
    ws.creditsCents += Math.round(creditsCents);
    if (body.tier === 'pro' || body.tier === 'teams') {
      ws.tier = body.tier;
    }
    saveState(req.calertState);
    return res.status(200).json({
      mode: 'sandbox',
      status: 'CREDITED',
      addedCreditsCents: Math.round(creditsCents),
      checkout_url: buildCheckoutUrl(ws.workspaceId, `credits_${Math.round(creditsCents)}`),
      usage: formatUsage(ws),
    });
  });

  // Verify Razorpay checkout payment signature and credit workspace idempotently
  router.post('/billing/verify', (req, res) => {
    const body = req.body || {};
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();
    const secret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({
        error: 'Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature.',
      });
    }

    if (!verifyRazorpayPaymentSignature(orderId, paymentId, signature, secret)) {
      return res.status(400).json({ error: 'Invalid Razorpay payment signature.' });
    }

    const state = req.calertState;
    const ws = req.calertWorkspace;
    if (state.processedWebhooks[paymentId]) {
      return res.status(200).json({ verified: true, duplicate: true, usage: formatUsage(ws) });
    }

    const creditsToAdd = Number(body.creditsCents ?? 1000);
    if (Number.isFinite(creditsToAdd) && creditsToAdd > 0) {
      ws.creditsCents += Math.round(creditsToAdd);
    }
    if (body.tier === 'pro' || body.tier === 'teams') {
      ws.tier = body.tier;
    }
    state.processedWebhooks[paymentId] = { processedAt: new Date().toISOString(), orderId };
    saveState(state);

    return res.status(200).json({
      verified: true,
      status: 'PAID',
      paymentId,
      orderId,
      usage: formatUsage(ws),
    });
  });

  router.post('/alerts', (req, res) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Field "title" (string) is required.' });
    }

    const state = req.calertState;
    const ws = req.calertWorkspace;
    const origin = getRequestOrigin(req);
    const idemKey = String(req.get('Idempotency-Key') || body.idempotencyKey || '').trim();

    if (idemKey) {
      const scoped = `${ws.workspaceId}:alert:${idemKey}`;
      if (state.idempotency[scoped]) {
        return res.status(200).json({ ...state.idempotency[scoped], idempotentReplay: true });
      }
    }

    const meter = consumeMeteredCall(ws, 'alert');
    if (!meter.allowed) {
      saveState(state);
      return res.status(402).json({
        status: 'PAYMENT_REQUIRED',
        code: 'CALERT_FREE_LIMIT_EXCEEDED',
        error: `Free monthly limit of ${meter.freeLimit} Calert alerts reached. Add prepaid credits ($0.01/alert) or upgrade to Pro ($8/mo or ₹710/mo) via Razorpay to continue.`,
        payment_provider: 'razorpay',
        usage: formatUsage(ws),
        pricing: {
          alert_overage_cents: ALERT_UNIT_PRICE_CENTS,
          pro_monthly_usd: 8,
          pro_monthly_inr: 710,
          teams_per_user_monthly_usd: 15,
          teams_per_user_monthly_inr: 1332,
          credit_pack_usd: 10,
          credit_pack_inr: 850,
          credit_pack_alerts: 1000,
        },
        checkout_url: buildCheckoutUrl(ws.workspaceId, 'credits_1000'),
        create_order_endpoint: `${origin}/v1/calert/billing/topup`,
        verify_endpoint: `${origin}/v1/calert/billing/verify`,
      });
    }

    const alertId = `cal_${crypto.randomBytes(8).toString('hex')}`;
    const alertRecord = {
      id: alertId,
      workspaceId: ws.workspaceId,
      title,
      source_system: body.source_system ? String(body.source_system) : 'AI Coding Tool',
      criticality_level: body.criticality_level ? String(body.criticality_level) : 'Normal',
      action_required: body.action_required ? String(body.action_required) : null,
      logs: body.logs ? String(body.logs).slice(0, 8000) : null,
      link: body.link ? String(body.link) : null,
      actions: Array.isArray(body.actions) ? body.actions.slice(0, 5) : ['Acknowledge', 'Dismiss'],
      status: 'pending',
      decision: null,
      createdAt: new Date().toISOString(),
      acknowledgedAt: null,
      billing: {
        source: meter.billingSource,
        chargedCents: meter.chargedCents,
      },
    };

    state.alerts[alertId] = alertRecord;
    const responsePayload = {
      id: alertId,
      status: 'pending',
      poll_url: `${origin}/v1/calert/alerts/${alertId}`,
      alert: alertRecord,
      usage: formatUsage(ws),
    };

    if (idemKey) {
      state.idempotency[`${ws.workspaceId}:alert:${idemKey}`] = responsePayload;
    }

    saveState(state);
    return res.status(201).json(responsePayload);
  });

  router.get('/alerts/pending', (req, res) => {
    const ws = req.calertWorkspace;
    const pending = Object.values(req.calertState.alerts)
      .filter((a) => a.workspaceId === ws.workspaceId && a.status === 'pending')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return res.status(200).json({ alerts: pending, count: pending.length });
  });

  router.post('/triage', async (req, res) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Field "title" (string) is required.' });
    }

    const ws = req.calertWorkspace;
    const origin = getRequestOrigin(req);
    const meter = consumeMeteredCall(ws, 'triage');
    if (!meter.allowed) {
      saveState(req.calertState);
      return res.status(402).json({
        status: 'PAYMENT_REQUIRED',
        code: 'CALERT_TRIAGE_LIMIT_EXCEEDED',
        error: `Free monthly limit of ${meter.freeLimit} AI Triage calls reached. Add credits ($0.02/call) or upgrade to Pro via Razorpay.`,
        payment_provider: 'razorpay',
        usage: formatUsage(ws),
        checkout_url: buildCheckoutUrl(ws.workspaceId, 'credits_1000'),
        create_order_endpoint: `${origin}/v1/calert/billing/topup`,
        verify_endpoint: `${origin}/v1/calert/billing/verify`,
      });
    }

    const triage = await generateTriageSummary(title, body.logs, body.source_system);
    saveState(req.calertState);
    return res.status(200).json({
      title,
      triage,
      billing: { source: meter.billingSource, chargedCents: meter.chargedCents },
      usage: formatUsage(ws),
    });
  });

  router.get('/alerts/:id', (req, res) => {
    const alert = req.calertState.alerts[req.params.id];
    if (!alert || alert.workspaceId !== req.calertWorkspace.workspaceId) {
      return res.status(404).json({ error: 'Alert not found.' });
    }
    return res.status(200).json(alert);
  });

  router.post('/alerts/:id/ack', (req, res) => {
    const alert = req.calertState.alerts[req.params.id];
    if (!alert || alert.workspaceId !== req.calertWorkspace.workspaceId) {
      return res.status(404).json({ error: 'Alert not found.' });
    }
    const body = req.body || {};
    alert.status = 'acknowledged';
    alert.decision = String(body.decision || 'acknowledged');
    alert.acknowledgedAt = new Date().toISOString();
    saveState(req.calertState);
    return res.status(200).json(alert);
  });

  return router;
}

module.exports = {
  createCalertPublicRouter,
  handleRazorpayWebhook,
  getRequestOrigin,
};
