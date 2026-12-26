"use strict";
// VORI payments for Node.js servers: create and look up crypto payments, and check webhooks.
// Node 18+, no packages. Docs: https://docs.vorihq.com
const crypto = require("node:crypto");

const VERSION = "0.1.0";
const MAX_WAIT = 10; // seconds: a longer Retry-After is thrown as RateLimitError instead of holding up your server
const FIELDS = ["price", "currency", "accept", "chain", "asset", "amount", "reference", "return_url"];

/** Everything this package throws for a failed request or webhook. */
class VoriError extends Error {
  constructor(message) {
    super(message);
    this.name = this.constructor.name;
    this.idempotencyKey = null; // set by createPayment: use it again to repeat the same payment safely
  }
}
class NetworkError extends VoriError {}
class ApiError extends VoriError {
  constructor(status, message, retryAfter = null) {
    super(`${message} (HTTP ${status})`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
class InvalidRequestError extends ApiError {}
class AuthenticationError extends ApiError {}
class ForbiddenError extends ApiError {}
class NotFoundError extends ApiError {}
class ConflictError extends ApiError {}
class RateLimitError extends ApiError {}
class ServerError extends ApiError {}
class WebhookError extends VoriError {}

const ERRORS = {
  400: InvalidRequestError, 401: AuthenticationError, 403: ForbiddenError, 404: NotFoundError, 409: ConflictError,
  422: InvalidRequestError, 429: RateLimitError,
};

class Vori {
  // Private fields: console.log(client) and JSON.stringify(client) never show the key.
  #apiKey;
  #baseUrl;
  #timeoutMs;
  #retries;

  constructor(apiKey, { baseUrl = "https://vorihq.com", timeoutMs = 15000, retries = 2 } = {}) {
    if (typeof apiKey !== "string" || !/^gw_[A-Za-z0-9_-]+$/.test(apiKey)) {
      throw new TypeError('apiKey must be a VORI API key: it starts with "gw_" and has no spaces');
    }
    let url = null;
    try { url = new URL(baseUrl); } catch { /* refused below */ }
    const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!url || url.username || url.password || url.search || url.hash || !(url.protocol === "https:" || local)) {
      throw new TypeError("baseUrl must start with https:// (http:// only for localhost)");
    }
    this.#apiKey = apiKey;
    this.#baseUrl = url.href.replace(/\/+$/, "");
    this.#timeoutMs = timeoutMs;
    this.#retries = retries;
  }

  async createPayment(params, { idempotencyKey = crypto.randomUUID() } = {}) {
    for (const name of Object.keys(params)) {
      if (!FIELDS.includes(name)) throw new TypeError(`unknown field ${name}: use ${FIELDS.join(", ")}`);
    }
    for (const name of ["price", "amount"]) {
      if (params[name] != null && typeof params[name] !== "string") {
        throw new TypeError(`${name} must be a string like "25.00": numbers lose digits`);
      }
    }
    if (typeof idempotencyKey !== "string" || !/^[!-~]([ -~]{0,98}[!-~])?$/.test(idempotencyKey)) {
      throw new TypeError("idempotencyKey must be 1 to 100 plain characters (letters, digits, punctuation)");
    }
    try {
      return await this.#json("POST", "/payments", params, idempotencyKey);
    } catch (e) {
      if (e instanceof VoriError) e.idempotencyKey = idempotencyKey;
      throw e;
    }
  }

  async getPayment(id) {
    return this.#json("GET", `/payments/${checkId(id)}`);
  }

  async listPayments({ status, limit = 50 } = {}) {
    return (await this.#json("GET", "/payments" + query({ status, limit }))).payments;
  }

  async exportPayments({ since, until, status }) {
    return this.#request("GET", "/payments/export" + query({ since, until, status }));
  }

  async paymentStats({ since, until, tz = "UTC" }) {
    return this.#json("GET", "/payments/stats" + query({ since, until, tz }));
  }

  async simulatePayment(id, action) {
    return this.#json("POST", `/pay/${checkId(id)}/simulate`, { action });
  }

  async #json(...args) {
    const data = parse(await this.#request(...args));
    if (!isObject(data)) throw new NetworkError("the answer wasn't from the VORI API: check baseUrl");
    return data;
  }

  async #request(method, path, body, idempotencyKey) {
    const headers = { "User-Agent": `vori-node/${VERSION}`, Accept: "application/json" };
    if (path.startsWith("/payments")) headers.Authorization = `Bearer ${this.#apiKey}`; // /pay/... is public and gets no key
    if (body) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    // A POST without an idempotency key could do its work twice, so it's never repeated.
    const retries = method === "GET" || idempotencyKey ? this.#retries : 0;
    for (let attempt = 0; ; attempt++) {
      let wait = 0.5 * 2 ** attempt;
      let error;
      try {
        const response = await fetch(this.#baseUrl + path, {
          method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(this.#timeoutMs),
          redirect: "manual", // following one would send the API key to another address
        });
        const text = await response.text();
        if (response.ok) return text;
        error = apiError(response, text);
        if (response.status === 429 || error.retryAfter) wait = error.retryAfter; // null (too many open payments): waiting won't help
        else if (response.status < 500) wait = null;
      } catch (e) {
        error = new NetworkError(`no answer from VORI: ${e.cause?.code || e.cause?.message || e.message}`);
      }
      if (attempt >= retries || wait === null || wait > MAX_WAIT) throw error;
      await new Promise((done) => setTimeout(done, wait * 1000));
    }
  }
}

function apiError(response, text) {
  const { status } = response;
  const detail = parse(text)?.detail;
  let message = `VORI answered with status ${status}`; // a proxy's error page, for example
  if (typeof detail?.error === "string") message = detail.error;
  else if (Array.isArray(detail)) { // 422: one entry per field
    message = detail.filter((d) => d?.msg).map((d) => `${d.loc?.at(-1)}: ${d.msg}`).join("; ") || message;
  }
  const after = response.headers.get("retry-after") || "";
  const Kind = ERRORS[status] || (status >= 500 ? ServerError : ApiError);
  return new Kind(status, message, /^\d{1,6}$/.test(after) ? Number(after) : null);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function checkId(id) {
  if (typeof id !== "string" || !/^pay_[A-Za-z0-9_-]+$/.test(id)) {
    throw new TypeError('id must be a VORI payment ID: it starts with "pay_"');
  }
  return id;
}

function query(params) {
  return "?" + new URLSearchParams(Object.entries(params).filter(([, value]) => value != null));
}

function verifyWebhook(rawBody, signature, secret, tolerance = 300) {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) {
    throw new TypeError('secret must be your webhook signing secret: it starts with "whsec_"');
  }
  if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) {
    throw new TypeError("rawBody must be the request body as a Buffer or string, not parsed JSON");
  }
  const fields = {};
  for (const part of String(signature ?? "").split(",")) {
    const at = part.indexOf("=");
    if (at > 0) fields[part.slice(0, at).trim()] = part.slice(at + 1);
  }
  if (!/^\d{1,12}$/.test(fields.t || "") || Math.abs(Date.now() / 1000 - Number(fields.t)) > tolerance) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${fields.t}.`).update(rawBody).digest("hex"));
  const given = Buffer.from(fields.v1 || "");
  return given.length === expected.length && crypto.timingSafeEqual(expected, given);
}

function parseWebhook(rawBody, signature, secret, tolerance = 300) {
  if (!verifyWebhook(rawBody, signature, secret, tolerance)) throw new WebhookError("the webhook signature is wrong or too old");
  const event = parse(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8"));
  if (typeof event?.event !== "string" || !isObject(event.payment)) throw new WebhookError("the webhook body isn't a VORI event");
  return event;
}

const coin = (chain, asset, decimals, confirmations, contract = null, test = false) =>
  ({ chain, asset, decimals, confirmations, contract, test });

// Every coin VORI supports. What one merchant can take depends on their wallet; VORI refuses the rest with a clear message.
const ASSETS = [
  coin("BTC", "BTC", 8, 2),
  coin("LTC", "LTC", 8, 6),
  coin("DOGE", "DOGE", 8, 6),
  coin("ETH", "ETH", 18, 12),
  coin("ETH", "USDT", 6, 12, "0xdAC17F958D2ee523a2206206994597C13D831ec7"),
  coin("ETH", "USDC", 6, 12, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  coin("BSC", "BNB", 18, 15),
  coin("BSC", "USDT", 18, 15, "0x55d398326f99059fF775485246999027B3197955"),
  coin("BSC", "USDC", 18, 15, "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d"),
  coin("TRX", "TRX", 6, 20),
  coin("TRX", "USDT", 6, 20, "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"),
  coin("SOL", "SOL", 9, 1),
  coin("SOL", "USDT", 6, 1, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
  coin("SOL", "USDC", 6, 1, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  coin("SEPOLIA", "ETH", 18, 3, null, true),
  coin("SEPOLIA", "USDT", 6, 3, "0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0", true),
  coin("SEPOLIA", "USDC", 6, 3, "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", true),
  coin("NILE", "TRX", 6, 20, null, true),
  coin("NILE", "USDT", 6, 20, "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf", true),
  coin("SOLDEV", "SOL", 9, 1, null, true),
  coin("SOLDEV", "USDC", 6, 1, "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", true),
];

module.exports = {
  Vori, verifyWebhook, parseWebhook, ASSETS, VoriError, NetworkError, ApiError, InvalidRequestError, AuthenticationError,
  ForbiddenError, NotFoundError, ConflictError, RateLimitError, ServerError, WebhookError,
};
