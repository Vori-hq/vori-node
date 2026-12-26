// Checked, not run: npx tsc --noEmit --strict --module nodenext types-check.ts
import { Vori, parseWebhook, RateLimitError, ASSETS, type Payment } from "./index.js";

const vori = new Vori("gw_x", { baseUrl: "https://vorihq.com", timeoutMs: 5000, retries: 1 });

export async function shop(rawBody: Uint8Array, headers: Record<string, string | string[] | undefined>) {
  const payment: Payment = await vori.createPayment({ price: "25.00", currency: "USD", accept: ["TRX/USDT"] }, { idempotencyKey: "order-1" });
  await vori.createPayment({ chain: "TRX", asset: "USDT", amount: "12.50" });
  // @ts-expect-error amounts are strings
  await vori.createPayment({ price: 25, currency: "USD" });
  // @ts-expect-error a coin amount and a price don't mix
  await vori.createPayment({ price: "25.00" });
  // @ts-expect-error address can be null
  payment.address.length;
  const { event, payment: paid } = parseWebhook(rawBody, headers["gateway-signature"], "whsec_x");
  if (event === "payment.confirmed" && !paid.test) return paid.price;
  try {
    return (await vori.listPayments({ status: "confirmed", limit: 5 }))[0].id;
  } catch (e) {
    return e instanceof RateLimitError ? e.retryAfter : ASSETS[0].decimals;
  }
}
