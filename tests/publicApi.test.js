const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const app = require('../server');

async function reqJson(baseUrl, method, urlPath, headers = {}, body = null) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function run() {
  const tmpStateFile = path.join(os.tmpdir(), `calert-v2-test-${Date.now()}.json`);
  process.env.CALERT_STATE_FILE = tmpStateFile;
  process.env.CALERT_FREE_ALERTS_LIMIT = '2';
  process.env.CALERT_FREE_TRIAGE_LIMIT = '1';
  process.env.RAZORPAY_KEY_SECRET = 'test_rzp_key_secret_123';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test_rzp_webhook_secret_123';

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    console.log('=== Calert-V2 Public API, Extension & Razorpay Billing Test ===');

    const devRes = await reqJson(baseUrl, 'GET', '/developers');
    assert.strictEqual(devRes.status, 200);
    assert(devRes.text.includes('Razorpay'));

    const specRes = await reqJson(baseUrl, 'GET', '/openapi.json');
    assert.strictEqual(specRes.status, 200);
    assert.strictEqual(specRes.json.openapi, '3.1.0');
    assert(specRes.json.paths['/v1/calert/billing/verify']);

    const llmsRes = await reqJson(baseUrl, 'GET', '/llms.txt');
    assert.strictEqual(llmsRes.status, 200);
    assert(llmsRes.text.includes('razorpay'));

    const keyRes = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/keys',
      { Origin: 'chrome-extension://acllinilfdeogkeepgbkkpokkknjmlgb' },
      { label: 'cursor-agent' },
    );
    assert.strictEqual(keyRes.status, 201);
    assert.strictEqual(
      keyRes.headers.get('access-control-allow-origin'),
      'chrome-extension://acllinilfdeogkeepgbkkpokkknjmlgb',
    );
    const { apiKey, workspaceId } = keyRes.json;

    const a1 = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/alerts',
      { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': 'idem-1' },
      { title: 'Approve Production Migration', actions: ['Approve', 'Reject'] },
    );
    assert.strictEqual(a1.status, 201);
    assert.strictEqual(a1.json.usage.alertsUsed, 1);

    const a1Replay = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/alerts',
      { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': 'idem-1' },
      { title: 'Approve Production Migration' },
    );
    assert.strictEqual(a1Replay.status, 200);
    assert.strictEqual(a1Replay.json.idempotentReplay, true);

    const a2 = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/alerts',
      { 'X-Api-Key': apiKey },
      { title: 'Build Finished' },
    );
    assert.strictEqual(a2.status, 201);
    assert.strictEqual(a2.json.usage.alertsRemainingFree, 0);

    const a3Blocked = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/alerts',
      { 'X-Api-Key': apiKey },
      { title: 'Should Trigger 402' },
    );
    assert.strictEqual(a3Blocked.status, 402);
    assert.strictEqual(a3Blocked.json.status, 'PAYMENT_REQUIRED');
    assert.strictEqual(a3Blocked.json.payment_provider, 'razorpay');
    assert.strictEqual(a3Blocked.json.code, 'CALERT_FREE_LIMIT_EXCEEDED');

    // 1) Verify Razorpay checkout signature endpoint
    const orderId = 'order_test_001';
    const paymentId = 'pay_test_001';
    const paySig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    const verifyRes = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/billing/verify',
      { 'X-Api-Key': apiKey },
      {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: paySig,
        creditsCents: 300,
      },
    );
    assert.strictEqual(verifyRes.status, 200);
    assert.strictEqual(verifyRes.json.verified, true);
    assert.strictEqual(verifyRes.json.usage.creditsCents, 300);

    // 2) Verify Razorpay webhook HMAC adds another 200 cents (300 -> 500)
    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_002',
            notes: { workspace_id: workspaceId, credits_cents: '200' },
          },
        },
      },
    });
    const whSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(webhookPayload)
      .digest('hex');

    const whRes = await fetch(`${baseUrl}/v1/calert/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': whSig },
      body: webhookPayload,
    });
    assert.strictEqual(whRes.status, 200);

    const a3Paid = await reqJson(
      baseUrl,
      'POST',
      '/v1/calert/alerts',
      { 'X-Api-Key': apiKey },
      { title: 'Paid Alert After Razorpay Top-Up' },
    );
    assert.strictEqual(a3Paid.status, 201);
    assert.strictEqual(a3Paid.json.alert.billing.source, 'prepaid_credits');
    assert.strictEqual(a3Paid.json.usage.creditsCents, 499);

    const pendingRes = await reqJson(baseUrl, 'GET', '/v1/calert/alerts/pending', {
      'X-Api-Key': apiKey,
    });
    assert.strictEqual(pendingRes.status, 200);
    assert.strictEqual(pendingRes.json.count, 3);

    const ackRes = await reqJson(
      baseUrl,
      'POST',
      `/v1/calert/alerts/${a1.json.id}/ack`,
      { 'X-Api-Key': apiKey },
      { decision: 'Approve' },
    );
    assert.strictEqual(ackRes.status, 200);
    assert.strictEqual(ackRes.json.decision, 'Approve');

    console.log('✔ ALL CALERT-V2 PUBLIC API, EXTENSION & RAZORPAY TESTS PASSED');
  } finally {
    server.close();
    if (fs.existsSync(tmpStateFile)) fs.unlinkSync(tmpStateFile);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
