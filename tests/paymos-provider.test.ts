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
import { mapWebhookToMedusaAction } from "../src/mapper.js";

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
  it("validates required options and apiKey/apiSecret environment parity", () => {
    expect(() => PaymosPaymentProviderService.validateOptions({})).toThrow(/apiKey/);
    expect(() => PaymosPaymentProviderService.validateOptions({ apiKey: "pk", apiSecret: "sk" })).toThrow(/projectId/);
    expect(() => PaymosPaymentProviderService.validateOptions(BASE_OPTIONS)).not.toThrow();

    expect(() =>
      PaymosPaymentProviderService.validateOptions({
        ...BASE_OPTIONS,
        apiKey: "pk_live_demo",
        apiSecret: "sk_test_demo",
      })
    ).toThrow(/same environment/i);
    expect(() =>
      PaymosPaymentProviderService.validateOptions({
        ...BASE_OPTIONS,
        apiKey: "pk_test_demo",
        apiSecret: "sk_live_demo",
      })
    ).toThrow(/same environment/i);
    expect(() =>
      PaymosPaymentProviderService.validateOptions({
        ...BASE_OPTIONS,
        apiKey: "rk_live_demo",
        apiSecret: "sk_live_demo",
      })
    ).toThrow(/pk_test_|pk_live_/);
    expect(() =>
      PaymosPaymentProviderService.validateOptions({
        ...BASE_OPTIONS,
        apiKey: "pk_live_demo",
        apiSecret: "invalid_secret",
      })
    ).toThrow(/sk_test_|sk_live_/);
  });

  it("initiates payment and returns hosted checkout URL and is_test in session data", async () => {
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
    expect(out.data.is_test).toBe(true);
    expect(out.data.project_id).toBe("proj_001");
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

  it("refunds the full amount Medusa core passes as a raw value, under Medusa's own refund key", async () => {
    const sdk = makeMockSdk({ status: "paid", isFinal: true });
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
    const input = {
      amount: { value: "49.500000000000000000", precision: 20 },
      data: { invoice_id: "inv_test_123" },
      context: { idempotency_key: "ref_01MEDUSA" },
    };

    await svc.refundPayment(input);
    await svc.refundPayment(input);

    expect(vi.mocked(sdk.refunds.create).mock.calls).toEqual([
      ["inv_test_123", "full", "medusa_refund_ref_01MEDUSA"],
      ["inv_test_123", "full", "medusa_refund_ref_01MEDUSA"],
    ]);
  });

  it.each([["10"], ["49.49"], ["49.51"]])(
    "refuses to refund %s of a 49.5 invoice instead of refunding all of it",
    async (amount) => {
      const sdk = makeMockSdk({ status: "paid", isFinal: true });
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

      await expect(
        svc.refundPayment({ amount: { value: amount }, data: { invoice_id: "inv_test_123" } })
      ).rejects.toThrow(/Nothing was refunded/);
      expect(sdk.refunds.create).not.toHaveBeenCalled();
    }
  );

  it.each([["paid_over"], ["underpaid"]])(
    "refuses to refund a %s invoice, where a full refund is not the order amount",
    async (status) => {
      const sdk = makeMockSdk({ status: status as Invoice["status"], isFinal: true });
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

      await expect(
        svc.refundPayment({ amount: "49.5", data: { invoice_id: "inv_test_123" } })
      ).rejects.toThrow(/Nothing was refunded/);
      expect(sdk.refunds.create).not.toHaveBeenCalled();
    }
  );

  it("verifies canonical X-Webhook-Signature with dual-v1 rotation and rejects tampered payloads", async () => {
    const sdk = makeMockSdk({ status: "paid", isFinal: true, isTest: true, projectId: "proj_001" });
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

    const rawBody = JSON.stringify({
      event_id: "evt_001",
      event_type: "invoice.paid",
      version: 1,
      occurred_at: Math.floor(Date.now() / 1000),
      data: {
        invoice_id: "inv_test_123",
        project_id: "proj_001",
        status: "paid",
        is_test: true,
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

  it("fails closed in live provider on sandbox invoice.paid, missing/non-bool is_test, foreign project_id, and reverse-verify mismatch", async () => {
    const liveOptions = {
      apiKey: "pk_live_prod",
      apiSecret: "sk_live_prod",
      projectId: "proj_live_001",
      webhookSecret: "whsec_live_or_retained_sandbox",
    };

    const signPayload = (data: Record<string, unknown>) => {
      const ts = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        event_id: "evt_env_isolation",
        event_type: "invoice.paid",
        version: 1,
        occurred_at: ts,
        data,
      });
      const sig = createHmac("sha256", liveOptions.webhookSecret).update(`${ts}.${rawBody}`).digest("hex");
      return {
        data: JSON.parse(rawBody) as Record<string, unknown>,
        rawData: rawBody,
        headers: { "X-Webhook-Signature": `t=${ts},v1=${sig}` },
      };
    };

    const livePaidSdk = makeMockSdk({
      invoiceId: "inv_live_1",
      projectId: "proj_live_001",
      status: "paid",
      isFinal: true,
      isTest: false,
    });
    const liveSvc = new PaymosPaymentProviderService({ paymosClient: livePaidSdk }, liveOptions);

    // 1. Signed sandbox invoice.paid (is_test: true) MUST NOT capture a live order
    const sandboxRes = await liveSvc.getWebhookActionAndData(
      signPayload({
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: true,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      })
    );
    expect(sandboxRes).toEqual({ action: "not_supported" });

    // 2. Missing, null, string, or numeric is_test MUST fail closed
    for (const badData of [
      {
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      },
      {
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: null,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      },
      {
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: "false",
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      },
      {
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: 0,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      },
    ]) {
      const res = await liveSvc.getWebhookActionAndData(signPayload(badData));
      expect(res).toEqual({ action: "not_supported" });
    }

    // 3. Foreign or missing project_id MUST fail closed
    const foreignProjectRes = await liveSvc.getWebhookActionAndData(
      signPayload({
        invoice_id: "inv_live_1",
        project_id: "proj_foreign_999",
        status: "paid",
        is_test: false,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      })
    );
    expect(foreignProjectRes).toEqual({ action: "not_supported" });

    const missingProjectRes = await liveSvc.getWebhookActionAndData(
      signPayload({
        invoice_id: "inv_live_1",
        status: "paid",
        is_test: false,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      })
    );
    expect(missingProjectRes).toEqual({ action: "not_supported" });

    // 4. Reverse-verify returning sandbox invoice or unpaid status MUST block capture
    const spoofedReverseSdk = makeMockSdk({
      invoiceId: "inv_live_1",
      projectId: "proj_live_001",
      status: "paid",
      isFinal: true,
      isTest: true,
    });
    const spoofedSvc = new PaymosPaymentProviderService({ paymosClient: spoofedReverseSdk }, liveOptions);
    const reverseBlocked = await spoofedSvc.getWebhookActionAndData(
      signPayload({
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: false,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      })
    );
    expect(reverseBlocked).toEqual({ action: "not_supported" });

    // 5. Genuine live invoice.paid matching project_id + reverse-verify succeeds
    const validLive = await liveSvc.getWebhookActionAndData(
      signPayload({
        invoice_id: "inv_live_1",
        project_id: "proj_live_001",
        status: "paid",
        is_test: false,
        order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
      })
    );
    expect(validLive).toEqual({
      action: "captured",
      data: { session_id: "sess_001", amount: "49.5" },
    });

    // 6. Direct mapper check
    expect(
      mapWebhookToMedusaAction("invoice.paid", { is_test: true, project_id: "proj_live_001" }, {
        expectedIsTest: false,
        expectedProjectId: "proj_live_001",
      })
    ).toBe("not_supported");
    expect(
      mapWebhookToMedusaAction("invoice.paid", { is_test: false, project_id: "proj_live_001" }, {
        expectedIsTest: false,
        expectedProjectId: "proj_live_001",
      })
    ).toBe("captured");
  });

  it("enforces is_test and project_id in authorizePayment, capturePayment, and getPaymentStatus", async () => {
    const liveOptions = {
      apiKey: "pk_live_prod",
      apiSecret: "sk_live_prod",
      projectId: "proj_live_001",
    };

    const sandboxInvoiceSdk = makeMockSdk({
      invoiceId: "inv_sbx_1",
      projectId: "proj_live_001",
      status: "paid",
      isFinal: true,
      isTest: true,
    });
    const liveSvcWithSandboxInvoice = new PaymosPaymentProviderService(
      { paymosClient: sandboxInvoiceSdk },
      liveOptions
    );

    const authMismatch = await liveSvcWithSandboxInvoice.authorizePayment({
      data: { invoice_id: "inv_sbx_1", session_id: "sess_001" },
    });
    expect(authMismatch.status).toBe("error");

    const statusMismatch = await liveSvcWithSandboxInvoice.getPaymentStatus({
      data: { invoice_id: "inv_sbx_1", session_id: "sess_001" },
    });
    expect(statusMismatch.status).toBe("error");

    await expect(
      liveSvcWithSandboxInvoice.capturePayment({
        data: { invoice_id: "inv_sbx_1", session_id: "sess_001" },
      })
    ).rejects.toThrow(/environment mismatch/i);

    const foreignProjectSdk = makeMockSdk({
      invoiceId: "inv_foreign_1",
      projectId: "proj_other",
      status: "paid",
      isFinal: true,
      isTest: false,
    });
    const liveSvcForeignProject = new PaymosPaymentProviderService(
      { paymosClient: foreignProjectSdk },
      liveOptions
    );

    expect((await liveSvcForeignProject.authorizePayment({ data: { invoice_id: "inv_foreign_1" } })).status).toBe("error");
    expect((await liveSvcForeignProject.getPaymentStatus({ data: { invoice_id: "inv_foreign_1" } })).status).toBe("error");
    await expect(
      liveSvcForeignProject.capturePayment({ data: { invoice_id: "inv_foreign_1" } })
    ).rejects.toThrow(/project mismatch/i);
  });
});
