import type { InvoiceEventType, InvoiceStatus, NetworkCode } from "@paymos/sdk";
import type { MedusaPaymentAction, MedusaPaymentSessionStatus } from "./types.js";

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

const DECIMAL_RE = /^[+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/**
 * Format Medusa's numeric, BigNumberValue, or string amount into a canonical
 * positive plain decimal string suitable for the Paymos Merchant API.
 */
export function formatPaymosDecimal(raw: string | number | { toString(): string }): string {
  const str = (typeof raw === "string" ? raw : String(raw)).trim();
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
