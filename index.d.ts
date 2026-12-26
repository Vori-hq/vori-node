/** The five known statuses, plus any VORI adds later. */
export type PaymentStatus = "choosing" | "pending" | "confirming" | "confirmed" | "expired" | (string & {});
export type EventName =
  | "payment.confirming" | "payment.confirmed" | "payment.expired" | "payment.paid_late" | "payment.test" | (string & {});

/** A payment as VORI sends it. While its status is "choosing", the coin fields are null or missing. */
export interface Payment {
  id: string;
  status: PaymentStatus;
  checkout_url: string;
  chain: string | null;
  asset: string | null;
  /** null although `chain` is set: VORI blocked the address. Create a new payment. */
  address: string | null;
  address_url?: string | null;
  /** Amounts are decimal strings: don't turn them into numbers. */
  amount: string | null;
  amount_received?: string;
  amount_confirmed?: string;
  amount_over?: string;
  amount_short?: string;
  confirmations_required?: number;
  token_contract?: string | null;
  transactions?: { hash: string; url: string }[];
  price: string | null;
  currency: string | null;
  rate?: string | null;
  /** Only while the customer is choosing. */
  accept?: string[];
  usd_value?: string | null;
  reference: string | null;
  return_url: string | null;
  created_at: string;
  expires_at: string;
  confirmed_at?: string | null;
  merchant_id: string;
  merchant_name: string | null;
  test: boolean;
}

export interface WebhookEvent { event: EventName; payment: Payment }

interface Common {
  /** Your order number, up to 100 characters. No personal details. */
  reference?: string;
  /** A link back to your shop. */
  return_url?: string;
}
/** The customer picks the coin. */
export interface PricedPayment extends Common {
  /** For example "25.00" */
  price: string;
  currency: "USD" | "EUR";
  /** For example ["TRX/USDT", "BTC/BTC"]. Default: every coin your wallet can receive. */
  accept?: string[];
}
/** You pick the coin and the amount. */
export interface FixedPayment extends Common { chain: string; asset: string; amount: string }

export interface PaymentStats {
  unit: "hour" | "day" | "month";
  total_usd: string;
  count: number;
  unpriced: number;
  buckets: { at: string; usd: string; count: number }[];
}

export interface Asset {
  chain: string;
  asset: string;
  decimals: number;
  confirmations: number;
  contract: string | null;
  test: boolean;
}

export interface Options {
  /** Default: https://vorihq.com */
  baseUrl?: string;
  /** For each try. Default: 15000 */
  timeoutMs?: number;
  /** How often a failed request is repeated. Default: 2 */
  retries?: number;
}

/** A client for one merchant. Keep the API key on your server, never in a browser. */
export class Vori {
  constructor(apiKey: string, options?: Options);
  /**
   * The same idempotencyKey returns the same payment for 24 hours. Without one, a random key makes this call's own
   * retries safe, but calling createPayment again makes a second payment.
   */
  createPayment(params: PricedPayment | FixedPayment, options?: { idempotencyKey?: string }): Promise<Payment>;
  getPayment(id: string): Promise<Payment>;
  /** The newest payments first, 100 at most. For older ones use exportPayments. */
  listPayments(options?: { status?: PaymentStatus; limit?: number }): Promise<Payment[]>;
  /** Payments created between two dates ("2026-12-01", UTC, both included) as CSV text, oldest first. */
  exportPayments(options: { since: string; until: string; status?: PaymentStatus }): Promise<string>;
  /** Confirmed live payments between two dates in US dollars. Needs a live key. */
  paymentStats(options: { since: string; until: string; tz?: string }): Promise<PaymentStats>;
  /** Test payments only. Returns what the checkout page shows. Never retried. */
  simulatePayment(id: string, action: "pay" | "confirm" | "expire"): Promise<Record<string, unknown>>;
}

/** rawBody: the request body exactly as it arrived, not parsed JSON. tolerance: seconds, default 300. */
export function verifyWebhook(
  rawBody: Uint8Array | string, signature: string | string[] | null | undefined, secret: string, tolerance?: number): boolean;
/** Checks the signature, then returns the event. Throws WebhookError if it isn't genuine. */
export function parseWebhook(
  rawBody: Uint8Array | string, signature: string | string[] | null | undefined, secret: string, tolerance?: number): WebhookEvent;

/** Every coin VORI supports. What one merchant can take depends on their wallet. */
export const ASSETS: readonly Asset[];

/** Everything this package throws for a failed request or webhook. */
export class VoriError extends Error {
  /** Set by createPayment: use it again to repeat the same payment safely. */
  idempotencyKey: string | null;
}
/** No complete answer. After createPayment, the payment may or may not exist. */
export class NetworkError extends VoriError {}
/** VORI answered with an error. */
export class ApiError extends VoriError {
  status: number;
  /** Seconds, when VORI says how long to wait. */
  retryAfter: number | null;
}
/** 400 or 422: a value isn't allowed. */
export class InvalidRequestError extends ApiError {}
/** 401: the API key is wrong or was replaced. */
export class AuthenticationError extends ApiError {}
/** 403: this key can't do this, or the merchant is suspended. */
export class ForbiddenError extends ApiError {}
/** 404: it doesn't exist, or this key can't see it. */
export class NotFoundError extends ApiError {}
/** 409: for example, the idempotency key was used for a different payment. */
export class ConflictError extends ApiError {}
/** 429: too many requests (see retryAfter), or too many open payments (retryAfter is null). */
export class RateLimitError extends ApiError {}
/** 5xx: VORI is busy or has a problem. */
export class ServerError extends ApiError {}
/** The signature is wrong or too old, or the body isn't a VORI event. Answer 400 and do nothing. */
export class WebhookError extends VoriError {}
