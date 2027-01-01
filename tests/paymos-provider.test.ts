import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  AuthenticationError,
  NotFoundError,
  PermissionError,
  RateLimitError,
  ServerError,
  UnavailableError,
  ValidationError,
  type Invoice,
  type Refund,
} from "@paymos/sdk";
import providerModule, {
  PAYMOS_SUPPORTED_NETWORKS,
  PaymosPaymentProviderService,
  formatPaymosDecimal,
  mapInvoiceStatusToMedusa,
  mapWebhookEventToMedusaAction,
  normalizeNetworkCode,
  type PaymosSdkLike,
} from "../src/index.js";
import { isPaymosCryptoCurrency, mapWebhookToMedusaAction } from "../src/mapper.js";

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

  it("B9-07: capturePayment refuses unsettled invoices and succeeds only on paid/paid_over", async () => {
    for (const unsettled of ["awaiting_client", "awaiting_payment", "confirming", "expired", "cancelled", "underpaid"] as const) {
      const sdk = makeMockSdk({ status: unsettled, isFinal: unsettled === "expired" || unsettled === "cancelled" || unsettled === "underpaid" });
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
      await expect(
        svc.capturePayment({ data: { invoice_id: "inv_test_123", session_id: "sess_001", is_test: true } })
      ).rejects.toThrow(/cannot be captured/i);
    }

    for (const settled of ["paid", "paid_over"] as const) {
      const sdk = makeMockSdk({ status: settled, isFinal: true });
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
      const out = await svc.capturePayment({
        data: { invoice_id: "inv_test_123", session_id: "sess_001", is_test: true },
      });
      expect(out.data.status).toBe(settled);
    }
  });

  it("D8-03: initiatePayment omits network for fiat currencies even with defaultNetwork and passes network for crypto currencies", async () => {
    expect(isPaymosCryptoCurrency("USDT")).toBe(true);
    expect(isPaymosCryptoCurrency("usdc")).toBe(true);
    expect(isPaymosCryptoCurrency("USD1")).toBe(true);
    expect(isPaymosCryptoCurrency("DAI")).toBe(true);
    expect(isPaymosCryptoCurrency("XAUT")).toBe(true);
    expect(isPaymosCryptoCurrency("USD")).toBe(false);
    expect(isPaymosCryptoCurrency("EUR")).toBe(false);

    const sdk = makeMockSdk({
      order: { externalId: "sess_fiat_1", amount: "25", currency: "USD" },
    });
    const svc = new PaymosPaymentProviderService(
      { paymosClient: sdk },
      { ...BASE_OPTIONS, defaultNetwork: "TRC20" }
    );

    await svc.initiatePayment({
      amount: "25.00",
      currency_code: "usd",
      data: { session_id: "sess_fiat_1", network: "TRC20" },
    });
    const fiatCall = vi.mocked(sdk.invoices.create).mock.calls[0][0];
    expect(fiatCall.currency).toBe("USD");
    expect("network" in fiatCall).toBe(false);

    await svc.initiatePayment({
      amount: "25.00",
      currency_code: "usdc",
      data: { session_id: "sess_crypto_1" },
    });
    const cryptoCall = vi.mocked(sdk.invoices.create).mock.calls[1][0];
    expect(cryptoCall.currency).toBe("USDC");
    expect(cryptoCall.network).toBe("TRC20");
  });

  it("B9-08: updatePayment preserves real session_id, revisions externalOrderId, re-checks failed cancels, and webhook maps back to base session_id", async () => {
    const createdExternalIds: string[] = [];
    const invoicesById = new Map<string, Invoice>();
    let seq = 1;

    const sdk: PaymosSdkLike = {
      invoices: {
        create: vi.fn(async (params) => {
          createdExternalIds.push(params.externalOrderId);
          const inv = makeInvoice({
            invoiceId: `inv_rev_${seq++}`,
            status: "awaiting_client",
            isFinal: false,
            order: {
              externalId: params.externalOrderId,
              amount: params.amount,
              currency: params.currency,
            },
          });
          invoicesById.set(inv.invoiceId, inv);
          return inv;
        }),
        get: vi.fn(async (id) => {
          const found = invoicesById.get(id);
          if (!found) throw new Error(`Unknown invoice ${id}`);
          return found;
        }),
        cancel: vi.fn(async (id) => {
          const found = invoicesById.get(id)!;
          if (found.status === "expired" || found.status === "paid") {
            throw new Error(`Cannot cancel invoice in status ${found.status}`);
          }
          const updated = { ...found, status: "cancelled" as const, isFinal: true };
          invoicesById.set(id, updated);
          return updated;
        }),
      },
      refunds: {
        create: vi.fn(),
      },
    };

    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
    const initial = await svc.initiatePayment({
      amount: "10.00",
      currency_code: "USD",
      data: { session_id: "payses_real_123" },
    });
    expect(initial.data.session_id).toBe("payses_real_123");
    expect(initial.data.external_order_id).toBe("payses_real_123");

    // 1st update: cancels inv_rev_1 -> externalOrderId becomes payses_real_123:r1 while session_id stays payses_real_123
    const upd1 = await svc.updatePayment({
      amount: "20.00",
      currency_code: "USD",
      data: initial.data,
    });
    expect(upd1.data.session_id).toBe("payses_real_123");
    expect(upd1.data.external_order_id).toBe("payses_real_123:r1");

    // 2nd update when inv_rev_2 is already expired: cancel throws, get() confirms expired -> allowed, becomes :r2
    invoicesById.set(String(upd1.data.invoice_id), {
      ...invoicesById.get(String(upd1.data.invoice_id))!,
      status: "expired",
      isFinal: true,
    });
    const upd2 = await svc.updatePayment({
      amount: "30.00",
      currency_code: "USD",
      data: upd1.data,
    });
    expect(upd2.data.session_id).toBe("payses_real_123");
    expect(upd2.data.external_order_id).toBe("payses_real_123:r2");
    expect(createdExternalIds).toEqual([
      "payses_real_123",
      "payses_real_123:r1",
      "payses_real_123:r2",
    ]);

    // 3rd update when inv_rev_3 is already PAID: cancel throws, get() sees paid -> MUST throw (never supersede paid!)
    invoicesById.set(String(upd2.data.invoice_id), {
      ...invoicesById.get(String(upd2.data.invoice_id))!,
      status: "paid",
      isFinal: true,
    });
    await expect(
      svc.updatePayment({ amount: "40.00", currency_code: "USD", data: upd2.data })
    ).rejects.toThrow(/Cannot supersede Paymos invoice/i);

    // Webhook for inv_rev_3 (external_id="payses_real_123:r2") resolves back to base session_id "payses_real_123"!
    const ts = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      event_id: "evt_rev2_paid",
      event_type: "invoice.paid",
      version: 1,
      occurred_at: ts,
      data: {
        invoice_id: String(upd2.data.invoice_id),
        project_id: BASE_OPTIONS.projectId,
        status: "paid",
        is_test: true,
        order: { external_id: "payses_real_123:r2", amount: "30", currency: "USD" },
      },
    });
    const sig = createHmac("sha256", BASE_OPTIONS.webhookSecret).update(`${ts}.${rawBody}`).digest("hex");
    const hookRes = await svc.getWebhookActionAndData({
      data: JSON.parse(rawBody),
      rawData: rawBody,
      headers: { "X-Webhook-Signature": `t=${ts},v1=${sig}` },
    });
    expect(hookRes).toEqual({
      action: "captured",
      data: { session_id: "payses_real_123", amount: "30" },
    });
  });

  it("B9-09: getWebhookActionAndData propagates invoices.get() 5xx/network errors, requires externalId, verifies amount/currency, and returns remote amount", async () => {
    const signHook = (data: Record<string, unknown>) => {
      const ts = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        event_id: "evt_b909",
        event_type: "invoice.paid",
        version: 1,
        occurred_at: ts,
        data,
      });
      const sig = createHmac("sha256", BASE_OPTIONS.webhookSecret).update(`${ts}.${rawBody}`).digest("hex");
      return {
        data: JSON.parse(rawBody) as Record<string, unknown>,
        rawData: rawBody,
        headers: { "X-Webhook-Signature": `t=${ts},v1=${sig}` },
      };
    };

    // 1. Network / 5xx error during invoices.get() MUST propagate (NOT return 200 not_supported)
    const failingSdk = makeMockSdk();
    vi.mocked(failingSdk.invoices.get).mockRejectedValueOnce(new Error("ECONNRESET 503 upstream"));
    const failingSvc = new PaymosPaymentProviderService({ paymosClient: failingSdk }, BASE_OPTIONS);
    await expect(
      failingSvc.getWebhookActionAndData(
        signHook({
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
        })
      )
    ).rejects.toThrow(/ECONNRESET/);

    // 2. Empty remoteInvoice.order.externalId MUST be rejected
    const noExtSdk = makeMockSdk({
      status: "paid",
      isFinal: true,
      order: { externalId: "", amount: "49.5", currency: "USDT" },
    });
    const noExtSvc = new PaymosPaymentProviderService({ paymosClient: noExtSdk }, BASE_OPTIONS);
    expect(
      await noExtSvc.getWebhookActionAndData(
        signHook({
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
        })
      )
    ).toEqual({ action: "not_supported" });

    // 3. Amount mismatch & currency mismatch between webhook and remoteInvoice MUST be rejected
    const okSdk = makeMockSdk({
      status: "paid",
      isFinal: true,
      order: { externalId: "sess_001", amount: "49.50", currency: "USDT" },
    });
    const okSvc = new PaymosPaymentProviderService({ paymosClient: okSdk }, BASE_OPTIONS);
    expect(
      await okSvc.getWebhookActionAndData(
        signHook({
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", amount: "0.01", currency: "USDT" },
        })
      )
    ).toEqual({ action: "not_supported" });
    expect(
      await okSvc.getWebhookActionAndData(
        signHook({
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", amount: "49.5", currency: "EUR" },
        })
      )
    ).toEqual({ action: "not_supported" });

    // 4. Authoritative remoteInvoice.order.amount ("49.50") is returned even if webhook omitted order.amount
    expect(
      await okSvc.getWebhookActionAndData(
        signHook({
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", currency: "USDT" },
        })
      )
    ).toEqual({
      action: "captured",
      data: { session_id: "sess_001", amount: "49.50" },
    });
  });

  it("A10-08: enforces stored session env & remote invoice provider parity in cancel, delete, retrieve, update, and refund", async () => {
    const liveOptions = {
      apiKey: "pk_live_prod",
      apiSecret: "sk_live_prod",
      projectId: "proj_live_001",
    };

    // Stored sandbox session data rejected BEFORE hitting SDK
    const untouchedSdk = makeMockSdk({
      invoiceId: "inv_live_9",
      projectId: "proj_live_001",
      status: "paid",
      isFinal: true,
      isTest: false,
    });
    const liveSvc = new PaymosPaymentProviderService({ paymosClient: untouchedSdk }, liveOptions);
    const badSessionData = { invoice_id: "inv_live_9", session_id: "sess_9", is_test: true };

    await expect(liveSvc.cancelPayment({ data: badSessionData })).rejects.toThrow(/environment mismatch/i);
    await expect(liveSvc.deletePayment({ data: badSessionData })).rejects.toThrow(/environment mismatch/i);
    await expect(liveSvc.retrievePayment({ data: badSessionData })).rejects.toThrow(/environment mismatch/i);
    await expect(
      liveSvc.updatePayment({ amount: "10", currency_code: "USD", data: badSessionData })
    ).rejects.toThrow(/environment mismatch/i);
    await expect(
      liveSvc.refundPayment({ amount: "49.5", data: badSessionData })
    ).rejects.toThrow(/environment mismatch/i);
    expect(untouchedSdk.invoices.cancel).not.toHaveBeenCalled();
    expect(untouchedSdk.invoices.get).not.toHaveBeenCalled();

    // Remote sandbox invoice returned by SDK rejected in cancel, delete, retrieve, update
    const sbxRemoteSdk = makeMockSdk({
      invoiceId: "inv_sbx_9",
      projectId: "proj_live_001",
      status: "awaiting_client",
      isFinal: false,
      isTest: true,
    });
    const liveSvcBadRemote = new PaymosPaymentProviderService({ paymosClient: sbxRemoteSdk }, liveOptions);
    const neutralData = { invoice_id: "inv_sbx_9", session_id: "sess_9" };

    await expect(liveSvcBadRemote.cancelPayment({ data: neutralData })).rejects.toThrow(/environment mismatch/i);
    await expect(liveSvcBadRemote.deletePayment({ data: neutralData })).rejects.toThrow(/environment mismatch/i);
    await expect(liveSvcBadRemote.retrievePayment({ data: neutralData })).rejects.toThrow(/environment mismatch/i);
    await expect(
      liveSvcBadRemote.updatePayment({ amount: "10", currency_code: "USD", data: neutralData })
    ).rejects.toThrow(/environment mismatch/i);
  });

  it("R10-A4-08: getWebhookActionAndData returns not_supported on non-transient 4xx ApiError while propagating transient 408/429/5xx/network errors", async () => {
    const signPaid = () => {
      const ts = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        event_id: "evt_r10_a4_08",
        event_type: "invoice.paid",
        version: 1,
        occurred_at: ts,
        data: {
          invoice_id: "inv_test_123",
          project_id: "proj_001",
          status: "paid",
          is_test: true,
          order: { external_id: "sess_001", amount: "49.5", currency: "USDT" },
        },
      });
      const sig = createHmac("sha256", BASE_OPTIONS.webhookSecret).update(`${ts}.${rawBody}`).digest("hex");
      return {
        data: JSON.parse(rawBody) as Record<string, unknown>,
        rawData: rawBody,
        headers: { "X-Webhook-Signature": `t=${ts},v1=${sig}` },
      };
    };

    const nonTransientErrors = [
      new ValidationError(400, '{"code":"validation_failed"}', new Headers()),
      new AuthenticationError(401, '{"code":"unauthorized"}', new Headers()),
      new PermissionError(403, '{"code":"forbidden"}', new Headers()),
      new NotFoundError(404, '{"code":"invoice_not_found"}', new Headers()),
      new ApiError(409, '{"code":"conflict"}', new Headers()),
      new ApiError(410, '{"code":"gone"}', new Headers()),
      new ApiError(422, '{"code":"validation_failed"}', new Headers()),
    ];

    for (const err of nonTransientErrors) {
      const warn = vi.fn();
      const sdk = makeMockSdk();
      vi.mocked(sdk.invoices.get).mockRejectedValueOnce(err);
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk, logger: { warn } }, BASE_OPTIONS);
      const res = await svc.getWebhookActionAndData(signPaid());
      expect(res).toEqual({ action: "not_supported" });
      expect(warn).toHaveBeenCalledTimes(1);
    }

    const transientErrors = [
      new ApiError(408, '{"code":"timeout"}', new Headers()),
      new RateLimitError(429, '{"code":"rate_limited"}', new Headers()),
      new ServerError(500, '{"code":"internal_error"}', new Headers()),
      new UnavailableError(503, '{"code":"unavailable"}', new Headers()),
      new Error("ECONNRESET upstream timeout"),
    ];

    for (const err of transientErrors) {
      const sdk = makeMockSdk();
      vi.mocked(sdk.invoices.get).mockRejectedValueOnce(err);
      const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);
      await expect(svc.getWebhookActionAndData(signPaid())).rejects.toThrow();
    }
  });

  it("C2-01: enforces defaultNetwork as a server-side lock on crypto invoices and rejects shopper overrides", async () => {
    const sdk = makeMockSdk();
    const lockedSvc = new PaymosPaymentProviderService(
      { paymosClient: sdk },
      { ...BASE_OPTIONS, defaultNetwork: "trc20" as unknown as "TRC20" }
    );

    // Mismatched shopper network MUST be rejected before calling Paymos SDK
    for (const badNetwork of ["NEAR", "near", "SOL", "base"]) {
      await expect(
        lockedSvc.initiatePayment({
          amount: "49.50",
          currency_code: "USDT",
          context: { idempotency_key: "sess_lock_reject" },
          data: { network: badNetwork },
        })
      ).rejects.toThrow("Requested payment network does not match configured defaultNetwork.");
    }
    expect(sdk.invoices.create).not.toHaveBeenCalled();

    // Unsupported network code also fails closed before calling Paymos SDK
    await expect(
      lockedSvc.initiatePayment({
        amount: "49.50",
        currency_code: "USDT",
        context: { idempotency_key: "sess_lock_invalid" },
        data: { network: "UNKNOWN_CHAIN" },
      })
    ).rejects.toThrow(/Unsupported Paymos network code/);
    expect(sdk.invoices.create).not.toHaveBeenCalled();

    // Matching network (case/whitespace insensitive) and omitted/empty network use configured defaultNetwork
    await lockedSvc.initiatePayment({
      amount: "49.50",
      currency_code: "USDT",
      context: { idempotency_key: "sess_lock_match" },
      data: { network: " trc20 " },
    });
    await lockedSvc.initiatePayment({
      amount: "49.50",
      currency_code: "USDC",
      context: { idempotency_key: "sess_lock_empty" },
      data: { network: "   " },
    });
    await lockedSvc.initiatePayment({
      amount: "49.50",
      currency_code: "DAI",
      context: { idempotency_key: "sess_lock_omitted" },
    });

    expect(vi.mocked(sdk.invoices.create).mock.calls[0][0].network).toBe("TRC20");
    expect(vi.mocked(sdk.invoices.create).mock.calls[1][0].network).toBe("TRC20");
    expect(vi.mocked(sdk.invoices.create).mock.calls[2][0].network).toBe("TRC20");

    // updatePayment also enforces defaultNetwork lock
    await expect(
      lockedSvc.updatePayment({
        amount: "55.00",
        currency_code: "USDT",
        data: { session_id: "sess_lock_match", network: "NEAR" },
      })
    ).rejects.toThrow("Requested payment network does not match configured defaultNetwork.");

    // Without defaultNetwork configured, shopper-provided network continues to work
    const openSdk = makeMockSdk();
    const openSvc = new PaymosPaymentProviderService({ paymosClient: openSdk }, BASE_OPTIONS);
    await openSvc.initiatePayment({
      amount: "49.50",
      currency_code: "USDT",
      context: { idempotency_key: "sess_open_net" },
      data: { network: "near" },
    });
    expect(vi.mocked(openSdk.invoices.create).mock.calls[0][0].network).toBe("NEAR");
  });

  it("C2-02: prioritizes context.idempotency_key over input.data.session_id and rejects :r<n> revision suffixes on initiatePayment", async () => {
    const sdk = makeMockSdk({
      order: { externalId: "payses_medusa_idem_1", amount: "49.5", currency: "USDT", network: "TRC20" },
    });
    const svc = new PaymosPaymentProviderService({ paymosClient: sdk }, BASE_OPTIONS);

    // context.idempotency_key MUST win over attacker-supplied input.data.session_id (even with :r1 suffix)
    const out = await svc.initiatePayment({
      amount: "49.50",
      currency_code: "USDT",
      context: { idempotency_key: "payses_medusa_idem_1" },
      data: { session_id: "sess_victim:r1" },
    });
    expect(out.data.session_id).toBe("payses_medusa_idem_1");
    expect(out.data.external_order_id).toBe("payses_medusa_idem_1");
    expect(vi.mocked(sdk.invoices.create).mock.calls[0][0].externalOrderId).toBe(
      "payses_medusa_idem_1"
    );

    // Without idempotency_key (or blank idempotency_key), initial sessionId ending in :r<n> MUST be rejected
    const rejectSdk = makeMockSdk();
    const rejectSvc = new PaymosPaymentProviderService({ paymosClient: rejectSdk }, BASE_OPTIONS);

    for (const forgedSessionId of ["sess_victim:r1", "sess_victim:R2", "sess_victim:r0", ":r10"]) {
      await expect(
        rejectSvc.initiatePayment({
          amount: "49.50",
          currency_code: "USDT",
          data: { session_id: forgedSessionId },
        })
      ).rejects.toThrow(/revision suffix/i);

      await expect(
        rejectSvc.initiatePayment({
          amount: "49.50",
          currency_code: "USDT",
          context: { idempotency_key: "   " },
          data: { session_id: forgedSessionId },
        })
      ).rejects.toThrow(/revision suffix/i);

      await expect(
        rejectSvc.initiatePayment({
          amount: "49.50",
          currency_code: "USDT",
          context: { idempotency_key: forgedSessionId },
        })
      ).rejects.toThrow(/revision suffix/i);
    }
    expect(rejectSdk.invoices.create).not.toHaveBeenCalled();

    // Clean fallback to safe input.data.session_id when idempotency_key is absent
    const fallbackSdk = makeMockSdk({
      order: { externalId: "sess_safe_fallback", amount: "10", currency: "USD" },
    });
    const fallbackSvc = new PaymosPaymentProviderService({ paymosClient: fallbackSdk }, BASE_OPTIONS);
    const fallbackOut = await fallbackSvc.initiatePayment({
      amount: "10.00",
      currency_code: "USD",
      data: { session_id: "sess_safe_fallback" },
    });
    expect(fallbackOut.data.session_id).toBe("sess_safe_fallback");
    expect(vi.mocked(fallbackSdk.invoices.create).mock.calls[0][0].externalOrderId).toBe(
      "sess_safe_fallback"
    );
  });
});
