import type { InvoiceEventType, InvoiceStatus, NetworkCode } from "@paymos/sdk";
import type { MedusaAmount, MedusaPaymentAction, MedusaPaymentSessionStatus } from "./types.js";

/**
 * Canonical 13 live Paymos mainnet deposit networks.
 */
export const PAYMOS_SUPPORTED_NETWORKS: readonly NetworkCode[] = [
  "TRC20",
  "ERC20",
  "BEP20",
  "POLYGON",
  "ARBITRUM",
  "OPTIMISM",
  "BASE",
  "TON",
  "AVAX",
  "SOL",
  "NEAR",
  "SUI",
  "PLASMA",
] as const;

/**
 * Canonical Paymos crypto pricing currencies that accept an explicit `network` on invoice creation.
 * Fiat currencies (USD, EUR, etc.) MUST NOT send `network`.
 */
export const PAYMOS_CRYPTO_CURRENCIES: readonly string[] = [
  "USDT",
  "USDC",
  "USD1",
  "DAI",
  "XAUT",
] as const;

export function isPaymosCryptoCurrency(currency: string): boolean {
  return PAYMOS_CRYPTO_CURRENCIES.includes(String(currency || "").trim().toUpperCase());
}

const DECIMAL_RE = /^[+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/**
 * Format Medusa's numeric, BigNumber, raw `{ value }`, or string amount into a canonical
 * positive plain decimal string suitable for the Paymos Merchant API.
 */
export function formatPaymosDecimal(raw: MedusaAmount): string {
  // Medusa core hands refunds over as the stored raw value ({ value: "49.500", precision: 20 }).
  const plain = typeof raw === "object" && raw !== null && "value" in raw ? raw.value : raw;
  const str = String(plain).trim();
  if (!DECIMAL_RE.test(str)) {
    throw new TypeError(`Invalid Paymos decimal amount: "${str}"`);
  }
  const unsigned = str.startsWith("+") ? str.slice(1) : str;
  let normalized: string;
  if (!unsigned.includes(".")) {
    normalized = unsigned.replace(/^0+/, "") || "0";
  } else {
    const [rawInt, rawFrac] = unsigned.split(".", 2);
    const intPart = rawInt.replace(/^0+/, "") || "0";
    const fracPart = rawFrac.replace(/0+$/, "");
    normalized = fracPart === "" ? intPart : `${intPart}.${fracPart}`;
  }
  if (normalized === "0") {
    throw new TypeError("Paymos invoice amount must be strictly positive.");
  }
  return normalized;
}

/**
 * Normalize an optional network code against Paymos's 13 supported mainnet chains.
 */
export function normalizeNetworkCode(network?: string | null): NetworkCode | undefined {
  if (!network || network.trim() === "") {
    return undefined;
  }
  const upper = network.trim().toUpperCase() as NetworkCode;
  if (!PAYMOS_SUPPORTED_NETWORKS.includes(upper)) {
    throw new TypeError(`Unsupported Paymos network code: "${network}"`);
  }
  return upper;
}

/**
 * Map a Paymos invoice status to a Medusa v2 PaymentSessionStatus.
 */
export function mapInvoiceStatusToMedusa(status: InvoiceStatus | string): MedusaPaymentSessionStatus {
  switch (String(status).toLowerCase()) {
    case "paid":
    case "paid_over":
      return "captured";
    case "confirming":
    case "underpaid_waiting":
    case "awaiting_payment":
    case "awaiting_client":
      return "pending";
    case "expired":
    case "cancelled":
      return "canceled";
    case "underpaid":
      return "error";
    default:
      return "pending";
  }
}

/**
 * Resolve the expected boolean `is_test` environment flag from a Paymos Payment credential pair
 * (`pk_test_*` + `sk_test_*` => `true`, `pk_live_*` + `sk_live_*` => `false`).
 * Fails closed on unknown prefixes or cross-environment key/secret combinations.
 */
export function resolveExpectedIsTestFromCredentials(apiKey: string, apiSecret: string): boolean {
  const key = apiKey.trim();
  const secret = apiSecret.trim();

  let keyIsTest: boolean;
  if (key.startsWith("pk_test_") && key.length > "pk_test_".length) {
    keyIsTest = true;
  } else if (key.startsWith("pk_live_") && key.length > "pk_live_".length) {
    keyIsTest = false;
  } else {
    throw new Error('Paymos payment provider requires "apiKey" starting with "pk_test_" or "pk_live_".');
  }

  let secretIsTest: boolean;
  if (secret.startsWith("sk_test_") && secret.length > "sk_test_".length) {
    secretIsTest = true;
  } else if (secret.startsWith("sk_live_") && secret.length > "sk_live_".length) {
    secretIsTest = false;
  } else {
    throw new Error('Paymos payment provider requires "apiSecret" starting with "sk_test_" or "sk_live_".');
  }

  if (keyIsTest !== secretIsTest) {
    throw new Error(
      'Paymos payment provider "apiKey" and "apiSecret" must belong to the same environment (both test or both live).'
    );
  }

  return keyIsTest;
}

/**
 * Extract a strict boolean `is_test` / `isTest` value from a webhook payload or invoice record.
 * Never coerces strings, numbers, or nullish values; returns `null` when absent, non-boolean,
 * or conflicting between `isTest` and `is_test`.
 */
export function extractStrictIsTest(data: Record<string, unknown> | null | undefined): boolean | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const hasCamel = Object.prototype.hasOwnProperty.call(data, "isTest");
  const hasSnake = Object.prototype.hasOwnProperty.call(data, "is_test");
  if (hasCamel && hasSnake) {
    if (typeof data.isTest !== "boolean" || typeof data.is_test !== "boolean" || data.isTest !== data.is_test) {
      return null;
    }
    return data.isTest;
  }
  const raw = hasCamel ? data.isTest : hasSnake ? data.is_test : undefined;
  return typeof raw === "boolean" ? raw : null;
}

/**
 * Extract a non-empty `projectId` / `project_id` string from a webhook payload.
 * Returns `null` when absent, non-string, empty, or conflicting between camelCase and snake_case.
 */
export function extractStrictProjectId(data: Record<string, unknown> | null | undefined): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const hasCamel = Object.prototype.hasOwnProperty.call(data, "projectId");
  const hasSnake = Object.prototype.hasOwnProperty.call(data, "project_id");
  const camelVal = hasCamel && typeof data.projectId === "string" ? data.projectId.trim() : null;
  const snakeVal = hasSnake && typeof data.project_id === "string" ? data.project_id.trim() : null;

  if (hasCamel && hasSnake) {
    if (!camelVal || !snakeVal || camelVal !== snakeVal) {
      return null;
    }
    return camelVal;
  }
  const resolved = hasCamel ? camelVal : hasSnake ? snakeVal : null;
  return resolved && resolved.length > 0 ? resolved : null;
}

/**
 * Map a verified Paymos webhook event type to a Medusa v2 PaymentActions value.
 */
export function mapWebhookEventToMedusaAction(eventType: InvoiceEventType | string): MedusaPaymentAction {
  switch (String(eventType).toLowerCase()) {
    case "invoice.paid":
    case "invoice.paid_over":
      return "captured";
    case "invoice.confirming":
    case "invoice.awaiting_payment":
    case "invoice.underpaid_waiting":
      return "pending";
    case "invoice.expired":
    case "invoice.cancelled":
      return "canceled";
    case "invoice.underpaid":
      return "failed";
    case "invoice.paid_late":
    default:
      return "not_supported";
  }
}

export interface MapWebhookToMedusaOptions {
  expectedIsTest: boolean;
  expectedProjectId?: string;
}

/**
 * Fail-closed webhook event -> Medusa action mapper that enforces strict boolean `is_test`
 * environment matching and optional `project_id` binding before returning any actionable status.
 */
export function mapWebhookToMedusaAction(
  eventType: InvoiceEventType | string,
  data: Record<string, unknown> | null | undefined,
  options: MapWebhookToMedusaOptions
): MedusaPaymentAction {
  if (!options || typeof options.expectedIsTest !== "boolean") {
    return "not_supported";
  }
  const isTest = extractStrictIsTest(data);
  if (isTest === null || isTest !== options.expectedIsTest) {
    return "not_supported";
  }
  if (options.expectedProjectId !== undefined) {
    const expectedProject = options.expectedProjectId.trim();
    const projectId = extractStrictProjectId(data);
    if (!expectedProject || projectId === null || projectId !== expectedProject) {
      return "not_supported";
    }
  }
  return mapWebhookEventToMedusaAction(eventType);
}

/**
 * Extract the case-insensitive X-Webhook-Signature header from Medusa's webhook headers map.
 */
export function extractSignatureHeader(headers: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === "x-webhook-signature") {
      if (typeof value === "string") return value;
      if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    }
  }
  return "";
}
