import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Invoice, Refund } from "@paymos/sdk";
import providerModule, {
  PAYMOS_SUPPORTED_NETWORKS,
  PaymosPaymentProviderService,
  formatPaymosDecimal,
  mapInvoiceStatusToMedusa,
  mapWebhookEventToMedusaAction,
  normalizeNetworkCode,
  type PaymosSdkLike,
} from "../src/index.js";

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    invoiceId: "inv_test_123",
    projectId: "proj_001",
    status: "awaiting_client",
    isFinal: false,
    isTest: true,
    paymentUrl: "https://checkout.paymos.io/inv_test_123",
    order: {
      externalId: "sess_001",
      amount: "49.5",
      currency: "USDT",
      network: "TRC20",
    },
    createdAt: 1765000000,
    updatedAt: 1765000000,
    ...overrides,
  };
}

function makeMockSdk(invoiceOverrides: Partial<Invoice> = {}): PaymosSdkLike {
  const base = makeInvoice(invoiceOverrides);
  return {
    invoices: {
      create: vi.fn(async () => base),
      get: vi.fn(async () => base),
      cancel: vi.fn(async () => ({ ...base, status: "cancelled", isFinal: true })),
    },
    refunds: {
      create: vi.fn(async () => ({ withdrawalId: "ref_1", invoiceId: "inv_test_123", status: "created" } as unknown as Refund)),
    },
  };
}

const BASE_OPTIONS = {
  apiKey: "pk_test_demo",
  apiSecret: "sk_test_demo",
  projectId: "proj_001",
  webhookSecret: "whsec_medusa_test_secret",
};

describe("Paymos Medusa v2 mapper & metadata", () => {
  it("formats decimal strings cleanly and rejects zero/invalid inputs", () => {
    expect(formatPaymosDecimal("49.50")).toBe("49.5");
    expect(formatPaymosDecimal(100)).toBe("100");
    expect(formatPaymosDecimal("0012.3400")).toBe("12.34");
    expect(() => formatPaymosDecimal("0")).toThrow();
    expect(() => formatPaymosDecimal("-5")).toThrow();
    expect(() => formatPaymosDecimal("abc")).toThrow();
  });

  it("supports all 13 canonical Paymos mainnet deposit networks", () => {
    expect(PAYMOS_SUPPORTED_NETWORKS).toHaveLength(13);
    expect(normalizeNetworkCode("trc20")).toBe("TRC20");
    expect(normalizeNetworkCode("base")).toBe("BASE");
    expect(normalizeNetworkCode("plasma")).toBe("PLASMA");
    expect(() => normalizeNetworkCode("UNKNOWN_CHAIN")).toThrow();
  });

  it("maps invoice statuses and webhook events accurately", () => {
    expect(mapInvoiceStatusToMedusa("paid")).toBe("captured");
    expect(mapInvoiceStatusToMedusa("paid_over")).toBe("captured");
    expect(mapInvoiceStatusToMedusa("confirming")).toBe("pending");
    expect(mapInvoiceStatusToMedusa("expired")).toBe("canceled");
    expect(mapInvoiceStatusToMedusa("underpaid")).toBe("error");

    expect(mapWebhookEventToMedusaAction("invoice.paid")).toBe("captured");
    expect(mapWebhookEventToMedusaAction("invoice.paid_over")).toBe("captured");
    expect(mapWebhookEventToMedusaAction("invoice.confirming")).toBe("pending");
    expect(mapWebhookEventToMedusaAction("invoice.expired")).toBe("canceled");
    expect(mapWebhookEventToMedusaAction("invoice.underpaid")).toBe("failed");
    expect(mapWebhookEventToMedusaAction("invoice.paid_late")).toBe("not_supported");
  });

  it("declares Medusa v2 discovery metadata and homepage in package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));
    expect(pkg.name).toBe("@paymos/medusa-payment");
    expect(pkg.homepage).toBe("https://paymos.io");
    expect(pkg.keywords).toContain("medusa-v2");
    expect(pkg.keywords).toContain("medusa-plugin-integration");
    expect(pkg.keywords).toContain("medusa-plugin-payment");
    expect(providerModule.services).toContain(PaymosPaymentProviderService);
  });
});

describe("PaymosPaymentProviderService lifecycle", () => {
  it("validates required options", () => {
    expect(() => PaymosPaymentProviderService.validateOptions({})).toThrow(/apiKey/);
    expect(() => PaymosPaymentProviderService.validateOptions({ apiKey: "pk", apiSecret: "sk" })).toThrow(/projectId/);
    expect(() => PaymosPaymentProviderService.validateOptions(BASE_OPTIONS)).not.toThrow();
  });

  it("initiates payment and returns hosted checkout URL in session data", async () => {
    const sdk = makeMockSdk();
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
    expect(svc.getIdentifier()).toBe("paymos");
    expect(PaymosPaymentProviderService.isPaymentProvider(svc)).toBe(true);

    const out = await svc.initiatePayment({
      amount: "49.50",
      currency_code: "usdt",
      context: { idempotency_key: "sess_001", customer: { email: "buyer@example.com" } },
      data: { network: "trc20" },
    });

    expect(out.id).toBe("inv_test_123");
    expect(out.status).toBe("pending");
    expect(out.data.checkout_url).toBe("https://checkout.paymos.io/inv_test_123");
    expect(sdk.invoices.create).toHaveBeenCalledWith({
      projectId: "proj_001",
      amount: "49.5",
      currency: "USDT",
      externalOrderId: "sess_001",
      network: "TRC20",
      clientId: "buyer@example.com",
    });
  });

  it("authorizes, captures, cancels, retrieves, and refunds via Paymos SDK", async () => {
    const sdk = makeMockSdk({ status: "paid", isFinal: true });
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

    const auth = await svc.authorizePayment({ data: { invoice_id: "inv_test_123", session_id: "sess_001" } });
    expect(auth.status).toBe("captured");

    const status = await svc.getPaymentStatus({ data: { invoice_id: "inv_test_123" } });
    expect(status.status).toBe("captured");

    const refund = await svc.refundPayment({ amount: "49.5", data: { invoice_id: "inv_test_123" } });
    expect(refund.data.refund_id).toBe("ref_1");

    const cancel = await svc.cancelPayment({ data: { invoice_id: "inv_test_123" } });
    expect(cancel.data.status).toBe("cancelled");
  });

  it("verifies canonical X-Webhook-Signature with dual-v1 rotation and rejects tampered payloads", async () => {
    const sdk = makeMockSdk();
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

    const rawBody = JSON.stringify({
      event_id: "evt_001",
      event_type: "invoice.paid",
      version: 1,
      occurred_at: Math.floor(Date.now() / 1000),
      data: {
        id: "inv_test_123",
        status: "paid",
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", BASE_OPTIONS.webhookSecret).update(`${ts}.${rawBody}`).digest("hex");
    const header = `t=${ts},v1=${"0".repeat(64)},v1=${sig}`;

    const ok = await svc.getWebhookActionAndData({
      data: JSON.parse(rawBody),
      rawData: rawBody,
      headers: { "X-Webhook-Signature": header },
    });
    expect(ok).toEqual({
      action: "captured",
      data: { session_id: "sess_001", amount: "49.5" },
    });

    await expect(
      svc.getWebhookActionAndData({
        data: JSON.parse(rawBody),
        rawData: rawBody + " ",
        headers: { "X-Webhook-Signature": header },
      })
    ).rejects.toThrow();
  });
});
