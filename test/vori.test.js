"use strict";
// Against a fake server on this computer: node --test
const { test, beforeEach, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { inspect } = require("node:util");
const vori = require("../index.js");
const { version } = require("../package.json");

const KEY = "gw_test_SECRETKEY";
const SECRET = "whsec_SECRETSECRET";
const CHOOSING = { id: "pay_a", status: "choosing", chain: null, asset: null, address: null, amount: null, price: "25.00" };

let seen, answers, client, url;
const server = http.createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8").on("data", (chunk) => (body += chunk)).on("end", () => {
    seen.push({ method: request.method, path: request.url, headers: request.headers, body: body && JSON.parse(body), at: Date.now() });
    const [status, headers = {}, answer = {}] = answers.shift();
    if (status === "drop") return request.socket.destroy();
    if (status === "slow") return setTimeout(() => request.socket.destroy(), 600);
    response.writeHead(status, headers).end(typeof answer === "string" ? answer : JSON.stringify(answer));
  });
});
before(() => new Promise((done) => server.listen(0, "127.0.0.1", done)));
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  [seen, answers, url] = [[], [], `http://127.0.0.1:${server.address().port}`];
  client = new vori.Vori(KEY, { baseUrl: url });
});

const create = (options) => client.createPayment({ price: "25.00", currency: "USD" }, options);
async function fails(Kind, call = () => client.getPayment("pay_a")) {
  const error = await call().then(() => assert.fail("no error"), (e) => e);
  assert.ok(error instanceof Kind, inspect(error));
  assert.equal(error.name, error.constructor.name);
  assert.ok(!inspect(error, { depth: 9 }).includes(KEY));
  return error;
}

test("create sends only what was given", async () => {
  answers = [[201, {}, CHOOSING]];
  const sent = { price: "25.00", currency: "USD", reference: "Zoë 1" };
  assert.deepEqual(await client.createPayment({ ...sent, return_url: undefined }, { idempotencyKey: "order-1" }), CHOOSING);
  const [{ method, path, headers, body }] = seen;
  assert.deepEqual([method, path, body], ["POST", "/payments", sent]);
  assert.equal(headers.authorization, `Bearer ${KEY}`);
  assert.equal(headers["idempotency-key"], "order-1");
  assert.equal(headers["user-agent"], `vori-node/${version}`);
});

test("retries repeat the same key", async () => {
  answers = [[503, { "Retry-After": 1 }, { detail: { error: "busy" } }], ["drop"], [200, {}, CHOOSING], [201, {}, CHOOSING]];
  await create();
  const keys = seen.map((r) => r.headers["idempotency-key"]);
  assert.equal(keys.length, 3);
  assert.ok(keys[0] && new Set(keys).size === 1);
  assert.ok(seen[1].at - seen[0].at >= 950, "waits as long as Retry-After says");
  await create();
  assert.notEqual(seen[3].headers["idempotency-key"], keys[0]); // a new call is a new payment
});

test("no answer", async () => {
  answers = [["drop"], ["drop"], ["drop"]];
  const error = await fails(vori.NetworkError, create);
  assert.deepEqual(seen.map((r) => r.headers["idempotency-key"]), Array(3).fill(error.idempotencyKey));
});

test("timeout", async () => {
  answers = [["slow"]];
  await fails(vori.NetworkError, () => new vori.Vori(KEY, { baseUrl: url, timeoutMs: 200, retries: 0 }).getPayment("pay_a"));
});

test("rate limit", async () => {
  const limited = { detail: { error: "too many requests" } };
  answers = [[429, { "Retry-After": 1 }, limited], [200, {}, CHOOSING]];
  await client.getPayment("pay_a");
  answers = [[429, { "Retry-After": 60 }, limited]]; // too long to hold up a server
  assert.equal((await fails(vori.RateLimitError)).retryAfter, 60);
  answers = [[429, {}, { detail: { error: "100 open test payments" } }]]; // waiting won't help
  assert.equal((await fails(vori.RateLimitError)).retryAfter, null);
  assert.equal(seen.length, 4);
});

test("simulate is public and never repeated", async () => {
  answers = [[503]];
  await fails(vori.ServerError, () => client.simulatePayment("pay_a", "confirm"));
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].method, seen[0].path, seen[0].body], ["POST", "/pay/pay_a/simulate", { action: "confirm" }]);
  assert.equal(seen[0].headers.authorization, undefined);
});

test("redirects are not followed", async () => {
  answers = [[302, { Location: `${url}/elsewhere` }]];
  assert.equal((await fails(vori.ApiError)).status, 302);
  assert.equal(seen.length, 1);
});

test("errors", async () => {
  const kinds = {
    400: vori.InvalidRequestError, 401: vori.AuthenticationError, 403: vori.ForbiddenError, 404: vori.NotFoundError,
    409: vori.ConflictError, 422: vori.InvalidRequestError,
  };
  for (const [status, Kind] of Object.entries(kinds)) {
    answers = [[Number(status), {}, { detail: { error: "why" } }]];
    const error = await fails(Kind);
    assert.deepEqual([error.status, error.message], [Number(status), `why (HTTP ${status})`]);
  }
  answers = [[422, {}, { detail: [{ loc: ["body", "price"], msg: "Input should be a valid string" }] }]];
  assert.match((await fails(vori.InvalidRequestError)).message, /price: Input should be/);
  answers = Array(3).fill([502, {}, "<html>Bad gateway</html>"]);
  assert.equal((await fails(vori.ServerError)).status, 502);
  for (const body of ["<html>", "[]", "null"]) { // baseUrl points at some other website
    answers = [[200, {}, body]];
    await fails(vori.NetworkError);
  }
});

test("lists and export", async () => {
  answers = [[200, {}, { payments: [CHOOSING] }], [200, {}, "\ufeffcreated_at,id\r\n"], [200, {}, { unit: "day" }]];
  const days = { since: "2026-12-01", until: "2026-12-31" };
  assert.deepEqual(await client.listPayments({ status: "choosing", limit: 5 }), [CHOOSING]);
  assert.equal(await client.exportPayments(days), "created_at,id\r\n");
  await client.paymentStats({ ...days, tz: "Africa/Lagos" });
  assert.deepEqual(seen.map((r) => r.path), [
    "/payments?status=choosing&limit=5", "/payments/export?since=2026-12-01&until=2026-12-31",
    "/payments/stats?since=2026-12-01&until=2026-12-31&tz=Africa%2FLagos"]);
});

test("bad input sends nothing", async () => {
  for (const params of [{ price: 25 }, { price: 25.5 }, { amount: 1, chain: "BTC" }, { price: "25", referance: "x" }]) {
    await assert.rejects(client.createPayment(params), TypeError);
  }
  for (const idempotencyKey of ["", "x".repeat(101), "a\r\nX: 1", "a\n", "é", null]) await assert.rejects(create({ idempotencyKey }), TypeError);
  for (const id of ["", "../accounts/me", "pay_a/../b", "pay_a\n", undefined]) await assert.rejects(client.getPayment(id), TypeError);
  for (const key of ["", undefined, "gws_session", "gw_a\r\nX: 1", "gw_a\n"]) assert.throws(() => new vori.Vori(key), TypeError);
  for (const baseUrl of ["http://vorihq.com", "vorihq.com", "https://u:p@vorihq.com", "ftp://localhost", "http://localhost.evil.com", ""]) {
    assert.throws(() => new vori.Vori(KEY, { baseUrl }), TypeError, baseUrl);
  }
  assert.equal(seen.length, 0);
  assert.ok(!(inspect(client, { depth: 9, showHidden: true }) + JSON.stringify(client)).includes(KEY));
});

const BODY = Buffer.from(JSON.stringify({ event: "payment.confirmed", payment: { id: "pay_a", merchant_name: "Zoë" } }));
function sign(body = BODY, secret = SECRET, age = 0) {
  const t = Math.floor(Date.now() / 1000) - age;
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex")}`;
}

test("webhook: genuine", () => {
  for (const body of [BODY, BODY.toString(), new Uint8Array(BODY)]) {
    assert.equal(vori.parseWebhook(body, sign(), SECRET).payment.merchant_name, "Zoë");
  }
  assert.ok(vori.verifyWebhook(BODY, sign(BODY, SECRET, 290), SECRET));
  assert.ok(vori.verifyWebhook(BODY, sign(BODY, SECRET, 900), SECRET, 1000));
});

test("webhook: refused", () => {
  const good = sign();
  const [t] = good.split(",");
  const bad = [[Buffer.concat([BODY, Buffer.from(" ")]), good], [BODY, sign(BODY, "whsec_other")], [BODY, sign(BODY, SECRET, 400)],
    [BODY, sign(BODY, SECRET, -400)], [BODY, good.toUpperCase()], [BODY, good.slice(0, -1)]];
  for (const h of [undefined, null, "", "garbage", "t=1", "v1=a", "t=x,v1=y", `t=${"9".repeat(5000)},v1=a`, `${t},v1=é`, t]) bad.push([BODY, h]);
  for (const [body, header] of bad) {
    assert.equal(vori.verifyWebhook(body, header, SECRET), false, header);
    assert.throws(() => vori.parseWebhook(body, header, SECRET), vori.WebhookError);
  }
  for (const body of ["not json", "[]", "null", '{"event":"x"}', '{"event":1,"payment":{}}']) { // signed, but no event
    assert.throws(() => vori.parseWebhook(body, sign(body), SECRET), vori.WebhookError);
  }
});

test("webhook: wrong use", () => {
  for (const secret of ["", undefined, "secret"]) { // an unset setting must never mean "accept anything"
    assert.throws(() => vori.verifyWebhook(BODY, sign(BODY, secret || ""), secret), TypeError);
  }
  assert.throws(() => vori.verifyWebhook(JSON.parse(BODY), sign(), SECRET), TypeError);
});

test("import works too", async () => {
  const module = await import("../index.js");
  assert.equal(module.Vori, vori.Vori);
  assert.equal(module.parseWebhook, vori.parseWebhook);
});
