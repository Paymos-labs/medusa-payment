import { randomUUID } from "node:crypto";
import { Paymos, WebhookVerifier, type Invoice, type Refund } from "@paymos/sdk";
import {
  extractSignatureHeader,
  formatPaymosDecimal,
  mapInvoiceStatusToMedusa,
  mapWebhookEventToMedusaAction,
  normalizeNetworkCode,
} from "../../mapper.js";
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  MedusaLogger,
  PaymosProviderOptions,
  PaymosSessionData,
  ProviderWebhookPayloadData,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "../../types.js";

export interface PaymosSdkLike {
  invoices: {
    create(params: {
      projectId: string;
      amount: string;
      currency: string;
      externalOrderId: string;
      network?: string | null;
      clientId?: string | null;
    }): Promise<Invoice>;
    get(invoiceId: string): Promise<Invoice>;
    cancel(invoiceId: string, reason: string): Promise<Invoice>;
  };
  refunds: {
    create(invoiceId: string, mode: "full" | "overpayment", externalOrderId: string): Promise<Refund>;
  };
}

export interface PaymosContainer {
  logger?: MedusaLogger;
  paymosClient?: PaymosSdkLike;
}

/**
 * Official Paymos Payment Module Provider for Medusa v2.
 *
 * Implements the complete Medusa v2 IPaymentProvider contract while keeping
 * `@medusajs/framework` as an optional peer dependency.
 */
export class PaymosPaymentProviderService {
  static identifier = "paymos";
  static _isPaymentProvider = true;

  protected readonly container: PaymosContainer;
  protected readonly config: PaymosProviderOptions;
  protected readonly logger_?: MedusaLogger;
  protected readonly client_: PaymosSdkLike;
  protected readonly webhookVerifier_?: WebhookVerifier;

  static isPaymentProvider(object: unknown): boolean {
    return Boolean(
      object &&
        typeof object === "object" &&
        (object as { constructor?: { _isPaymentProvider?: boolean } }).constructor?._isPaymentProvider
    );
  }

  static validateOptions(options: Record<string, unknown>): void {
    const req = ["apiKey", "apiSecret", "projectId"] as const;
    for (const key of req) {
      if (typeof options?.[key] !== "string" || options[key].trim() === "") {
        throw new Error(`Paymos payment provider requires a non-empty "${key}" option.`);
      }
    }
    if (options.defaultNetwork !== undefined && options.defaultNetwork !== null && options.defaultNetwork !== "") {
      normalizeNetworkCode(String(options.defaultNetwork));
    }
  }

  constructor(container: PaymosContainer, options: PaymosProviderOptions) {
    PaymosPaymentProviderService.validateOptions(options as unknown as Record<string, unknown>);
    this.container = container || {};
    this.config = options;
    this.logger_ = container?.logger;
    this.client_ =
      container?.paymosClient ??
      new Paymos({
        apiKey: options.apiKey,
        apiSecret: options.apiSecret,
        baseUrl: options.apiBaseUrl ?? "https://api.paymos.io",
        timeoutMs: options.timeoutMs ?? 30_000,
      });

    if (options.webhookSecret && options.webhookSecret.trim() !== "") {
      this.webhookVerifier_ = new WebhookVerifier(
        options.webhookSecret.trim(),
        options.webhookToleranceSeconds ?? 300
      );
    }
  }

  getIdentifier(): string {
    return PaymosPaymentProviderService.identifier;
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const amount = formatPaymosDecimal(input.amount);
    const currency = String(input.currency_code || "").trim().toUpperCase();
    if (!currency) {
      throw new TypeError("currency_code is required to initiate a Paymos payment.");
    }

    const sessionId =
      (typeof input.data?.session_id === "string" && input.data.session_id.trim()) ||
      (typeof input.context?.idempotency_key === "string" && input.context.idempotency_key.trim()) ||
      `medusa_${randomUUID()}`;

    const network = normalizeNetworkCode(
      (typeof input.data?.network === "string" ? input.data.network : undefined) ?? this.config.defaultNetwork
    );

    const invoice = await this.client_.invoices.create({
      projectId: this.config.projectId,
      amount,
      currency,
      externalOrderId: sessionId,
      network: network ?? null,
      clientId: input.context?.customer?.email ?? input.context?.customer?.id ?? null,
    });

    const data = this.toSessionData(invoice, sessionId);
    return {
      id: invoice.invoiceId,
      data,
      status: mapInvoiceStatusToMedusa(invoice.status),
    };
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    const data = this.toSessionData(invoice, sessionId);
    return {
      status: mapInvoiceStatusToMedusa(invoice.status),
      data,
    };
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const invoice = await this.client_.invoices.cancel(invoiceId, "Cancelled by Medusa store");
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const invoiceId = this.getInvoiceId(input.data);
    if (!invoiceId) {
      return { data: input.data ?? {} };
    }
    try {
      const invoice = await this.client_.invoices.cancel(invoiceId, "Payment session deleted");
      const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
      return { data: this.toSessionData(invoice, sessionId) };
    } catch (error) {
      this.logger_?.warn?.(`Paymos invoice ${invoiceId} could not be cancelled on delete: ${String(error)}`);
      return { data: input.data ?? {} };
    }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    return {
      status: mapInvoiceStatusToMedusa(invoice.status),
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    const externalOrderId = `medusa_refund_${invoiceId}_${randomUUID().slice(0, 8)}`;
    const refund = await this.client_.refunds.create(invoiceId, "full", externalOrderId);
    return {
      data: {
        ...(input.data ?? {}),
        invoice_id: invoiceId,
        refund_id: refund.withdrawalId,
        refund_status: refund.status,
      },
    };
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const existingId = this.getInvoiceId(input.data);
    if (existingId) {
      try {
        await this.client_.invoices.cancel(existingId, "Superseded by updated Medusa payment session");
      } catch {
        // Ignore if already expired/cancelled
      }
    }
    const created = await this.initiatePayment({
      amount: input.amount,
      currency_code: input.currency_code,
      context: input.context,
      data: { ...(input.data ?? {}), session_id: `medusa_${randomUUID()}` },
    });
    return {
      data: created.data,
      status: created.status,
    };
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayloadData): Promise<WebhookActionResult> {
    if (!this.webhookVerifier_) {
      throw new Error("Paymos webhookSecret option must be configured to process webhooks.");
    }

    const signatureHeader = extractSignatureHeader(payload.headers);
    const rawBody =
      typeof payload.rawData === "string" || Buffer.isBuffer(payload.rawData)
        ? payload.rawData
        : JSON.stringify(payload.data ?? {});

    const event = this.webhookVerifier_.constructEvent<Record<string, unknown>>(signatureHeader, rawBody);
    const action = mapWebhookEventToMedusaAction(event.eventType);

    if (action === "not_supported") {
      return { action };
    }

    const dataObj = (event.data ?? {}) as Record<string, unknown>;
    const orderObj = (dataObj.order ?? {}) as Record<string, unknown>;
    const sessionId = String(
      orderObj.externalId ?? orderObj.external_id ?? dataObj.externalOrderId ?? dataObj.invoiceId ?? dataObj.id ?? ""
    );
    const amountRaw = orderObj.amount ?? dataObj.amount ?? "0";

    if (!sessionId) {
      return { action: "not_supported" };
    }

    return {
      action,
      data: {
        session_id: sessionId,
        amount: String(amountRaw),
      },
    };
  }

  protected getInvoiceId(data?: Record<string, unknown>): string | undefined {
    const raw = data?.invoice_id ?? data?.id;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  }

  protected requireInvoiceId(data?: Record<string, unknown>): string {
    const id = this.getInvoiceId(data);
    if (!id) {
      throw new Error("Missing Paymos invoice_id in payment session data.");
    }
    return id;
  }

  protected toSessionData(invoice: Invoice, sessionId: string): PaymosSessionData {
    return {
      id: invoice.invoiceId,
      session_id: sessionId,
      invoice_id: invoice.invoiceId,
      checkout_url: invoice.paymentUrl ?? "",
      status: invoice.status,
      amount: invoice.order?.amount ?? "",
      currency: invoice.order?.currency ?? "",
      network: invoice.order?.network ?? null,
      external_order_id: invoice.order?.externalId ?? sessionId,
    };
  }
}

export default PaymosPaymentProviderService;
