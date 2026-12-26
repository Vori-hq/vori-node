"use strict";
// Against a running VORI API. Skipped unless VORI_TEST_URL and the keys are set (the VORI repository's sdks/test_all.py does that).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const vori = require("../index.js");

const { VORI_TEST_URL: URL, VORI_TEST_KEY, VORI_TEST_LIVE_KEY, VORI_TEST_WEBHOOK_SECRET: SECRET, VORI_TEST_SHOP } = process.env;
const options = { skip: !URL && "VORI_TEST_URL is not set" };
const client = URL && new vori.Vori(VORI_TEST_KEY, { baseUrl: URL });
const live = URL && new vori.Vori(VORI_TEST_LIVE_KEY, { baseUrl: URL, retries: 0 });
const day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
const days = { since: day(-1), until: day(1) };
const shop = async (path, payment) => (await fetch(`${VORI_TEST_SHOP}/${path}?id=${payment.id}`)).json();
const fixed = (more) => client.createPayment({ chain: "SEPOLIA", asset: "USDC", amount: "12.50", ...more });

test("live: a price order", options, async () => {
  const order = { price: "25", currency: "USD", reference: "order-1042", return_url: "https://shop.example/1042" };
  const key = { idempotencyKey: `order-${crypto.randomUUID()}` };
  const payment = await client.createPayment(order, key);
  assert.deepEqual([payment.status, payment.price, payment.address, payment.test], ["choosing", "25.00", null, true]);
  assert.ok(payment.accept.includes("SEPOLIA/USDC"));
  assert.equal(payment.checkout_url, `${URL}/pay/${payment.id}`);
  assert.deepEqual(await client.createPayment(order, key), payment);
  await assert.rejects(client.createPayment({ ...order, price: "26" }, key), vori.ConflictError);
  assert.deepEqual(await client.getPayment(payment.id), payment);
  assert.ok((await client.listPayments({ status: "choosing" })).some((p) => p.id === payment.id));
});

test("live: paid, with its webhook", options, async () => {
  const payment = await fixed({ reference: "=order Zoë" });
  assert.deepEqual([payment.status, payment.amount, payment.amount_received], ["pending", "12.5", "0"]);
  assert.match(payment.address, /^0x/);
  assert.equal((await client.simulatePayment(payment.id, "confirm")).status, "confirmed");
  const sent = await shop("webhook", payment);
  assert.deepEqual(vori.parseWebhook(sent.body, sent.signature, SECRET), { event: "payment.confirmed", payment: await client.getPayment(payment.id) });
  assert.equal(vori.verifyWebhook(sent.body.replace("12.5", "99.5"), sent.signature, SECRET), false);
  const csv = await client.exportPayments({ ...days, status: "confirmed" });
  assert.ok(csv.startsWith("created_at,confirmed_at,id,"));
  assert.ok(csv.includes(`${payment.id},'=order Zoë,confirmed`));
  await assert.rejects(client.simulatePayment(payment.id, "pay"), vori.ConflictError);
});

test("live: a blocked address", options, async () => {
  const { id } = await fixed();
  await shop("tamper", { id });
  const payment = await client.getPayment(id);
  assert.deepEqual([payment.chain, payment.address, payment.address_url], ["SEPOLIA", null, null]);
});

test("live: errors", options, async () => {
  await assert.rejects(new vori.Vori("gw_wrong", { baseUrl: URL }).listPayments(), vori.AuthenticationError);
  await assert.rejects(client.paymentStats(days), vori.ForbiddenError);
  await assert.rejects(client.getPayment("pay_missing"), vori.NotFoundError);
  await assert.rejects(client.createPayment({ chain: "BTC", asset: "BTC", amount: "1" }), vori.InvalidRequestError);
  await assert.rejects(client.createPayment({ price: "25.001", currency: "USD" }), vori.InvalidRequestError);
  await assert.rejects(client.listPayments({ limit: "many" }), vori.InvalidRequestError);
});

test("live: stats until the rate limit", options, async () => {
  const stats = await live.paymentStats({ ...days, tz: "Africa/Lagos" });
  assert.deepEqual([stats.unit, stats.total_usd, stats.buckets.length], ["day", "0.00", 3]);
  const error = await (async () => {
    for (let i = 0; i < 130; i++) await live.paymentStats(days); // two windows' worth, in case one ends meanwhile
  })().catch((e) => e);
  assert.ok(error instanceof vori.RateLimitError);
  assert.ok(error.retryAfter >= 1 && error.retryAfter <= 60);
});
