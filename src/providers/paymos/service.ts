import { randomUUID } from "node:crypto";
import { Paymos, WebhookVerifier, type Invoice, type Refund } from "@paymos/sdk";
import {
  extractSignatureHeader,
  formatPaymosDecimal,
  isPaymosCryptoCurrency,
  mapInvoiceStatusToMedusa,
  mapWebhookToMedusaAction,
  normalizeNetworkCode,
  resolveExpectedIsTestFromCredentials,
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
  protected readonly expectedIsTest_: boolean;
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
    resolveExpectedIsTestFromCredentials(options.apiKey as string, options.apiSecret as string);
    if (options.defaultNetwork !== undefined && options.defaultNetwork !== null && options.defaultNetwork !== "") {
      normalizeNetworkCode(String(options.defaultNetwork));
    }
  }

  constructor(container: PaymosContainer, options: PaymosProviderOptions) {
    PaymosPaymentProviderService.validateOptions(options as unknown as Record<string, unknown>);
    this.container = container || {};
    this.config = options;
    this.expectedIsTest_ = resolveExpectedIsTestFromCredentials(options.apiKey, options.apiSecret);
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
    const sessionId =
      (typeof input.context?.idempotency_key === "string" && input.context.idempotency_key.trim()) ||
      (typeof input.data?.session_id === "string" && input.data.session_id.trim()) ||
      `medusa_${randomUUID()}`;

    if (/:r\d+$/i.test(sessionId)) {
      throw new Error(
        `Invalid Paymos payment session identifier "${sessionId}": initial sessionId cannot end with a revision suffix (:r<n>).`
      );
    }

    return this.createInvoiceForSession(input, sessionId, sessionId, undefined, "initiatePayment");
  }

  protected async createInvoiceForSession(
    input: Pick<InitiatePaymentInput, "amount" | "currency_code" | "context" | "data">,
    sessionId: string,
    externalOrderId: string,
    revision: number | undefined,
    operation: string
  ): Promise<InitiatePaymentOutput> {
    const amount = formatPaymosDecimal(input.amount);
    const currency = String(input.currency_code || "").trim().toUpperCase();
    if (!currency) {
      throw new TypeError("currency_code is required to initiate a Paymos payment.");
    }

    // D8-03 / C2-01: send `network` ONLY for crypto-priced currencies (USDT, USDC, USD1, DAI, XAUT).
    // Fiat invoices (USD, EUR, etc.) must omit `network` so Paymos API does not return HTTP 400.
    // When `defaultNetwork` is configured, enforce it as a server-side lock rather than a fallback.
    let network: ReturnType<typeof normalizeNetworkCode>;
    if (isPaymosCryptoCurrency(currency)) {
      const configuredDefaultNetwork = normalizeNetworkCode(this.config.defaultNetwork);
      const requestedNetworkRaw =
        typeof input.data?.network === "string" && input.data.network.trim() !== ""
          ? input.data.network
          : undefined;
      if (configuredDefaultNetwork !== undefined) {
        if (requestedNetworkRaw !== undefined) {
          const requestedNetwork = normalizeNetworkCode(requestedNetworkRaw);
          if (requestedNetwork !== configuredDefaultNetwork) {
            throw new Error("Requested payment network does not match configured defaultNetwork.");
          }
        }
        network = configuredDefaultNetwork;
      } else {
        network = normalizeNetworkCode(requestedNetworkRaw);
      }
    }

    const createPayload: Parameters<PaymosSdkLike["invoices"]["create"]>[0] = {
      projectId: this.config.projectId,
      amount,
      currency,
      externalOrderId,
      clientId: input.context?.customer?.email ?? input.context?.customer?.id ?? null,
    };
    if (network !== undefined) {
      createPayload.network = network;
    }

    const invoice = await this.client_.invoices.create(createPayload);

    this.assertInvoiceMatchesProvider(invoice, operation);
    const data = this.toSessionData(invoice, sessionId, externalOrderId, revision);
    return {
      id: invoice.invoiceId,
      data,
      status: mapInvoiceStatusToMedusa(invoice.status),
    };
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      this.logger_?.warn?.(
        `Paymos authorizePayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
      return {
        status: "error",
        data: {
          ...(input.data ?? {}),
          invoice_id: invoiceId,
          status: "error",
        },
      };
    }

    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    if (!this.matchesExpectedInvoice(invoice)) {
      this.logger_?.warn?.(
        `Paymos authorizePayment rejected environment/project mismatch for invoice ${invoiceId}.`
      );
      return {
        status: "error",
        data: {
          ...(input.data ?? {}),
          invoice_id: invoiceId,
          session_id: sessionId,
          status: "error",
        },
      };
    }

    const data = this.toSessionData(invoice, sessionId);
    return {
      status: mapInvoiceStatusToMedusa(invoice.status),
      data,
    };
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error(
        `Paymos capturePayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
    }

    const invoice = await this.client_.invoices.get(invoiceId);
    this.assertInvoiceMatchesProvider(invoice, "capturePayment");
    // B9-07: require settled status ("captured") before returning capture success.
    if (mapInvoiceStatusToMedusa(invoice.status) !== "captured") {
      throw new Error(
        `Paymos invoice ${invoiceId} is not settled (status="${invoice.status}") and cannot be captured.`
      );
    }
    const sessionId = this.resolveBaseSessionId(input.data, invoice);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error(
        `Paymos cancelPayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
    }
    const invoice = await this.client_.invoices.cancel(invoiceId, "Cancelled by Medusa store");
    this.assertInvoiceMatchesProvider(invoice, "cancelPayment");
    const sessionId = this.resolveBaseSessionId(input.data, invoice);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const invoiceId = this.getInvoiceId(input.data);
    if (!invoiceId) {
      return { data: input.data ?? {} };
    }
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error(
        `Paymos deletePayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
    }
    let invoice: Invoice;
    try {
      invoice = await this.client_.invoices.cancel(invoiceId, "Payment session deleted");
    } catch (error) {
      this.logger_?.warn?.(`Paymos invoice ${invoiceId} could not be cancelled on delete: ${String(error)}`);
      return { data: input.data ?? {} };
    }
    this.assertInvoiceMatchesProvider(invoice, "deletePayment");
    const sessionId = this.resolveBaseSessionId(input.data, invoice);
    return { data: this.toSessionData(invoice, sessionId) };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      this.logger_?.warn?.(
        `Paymos getPaymentStatus rejected session environment mismatch for invoice ${invoiceId}.`
      );
      return {
        status: "error",
        data: {
          ...(input.data ?? {}),
          invoice_id: invoiceId,
          status: "error",
        },
      };
    }

    const invoice = await this.client_.invoices.get(invoiceId);
    const sessionId = String(input.data?.session_id ?? invoice.order?.externalId ?? invoiceId);
    if (!this.matchesExpectedInvoice(invoice)) {
      this.logger_?.warn?.(
        `Paymos getPaymentStatus rejected environment/project mismatch for invoice ${invoiceId}.`
      );
      return {
        status: "error",
        data: {
          ...(input.data ?? {}),
          invoice_id: invoiceId,
          session_id: sessionId,
          status: "error",
        },
      };
    }

    return {
      status: mapInvoiceStatusToMedusa(invoice.status),
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error(
        `Paymos retrievePayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
    }
    const invoice = await this.client_.invoices.get(invoiceId);
    this.assertInvoiceMatchesProvider(invoice, "retrievePayment");
    const sessionId = this.resolveBaseSessionId(input.data, invoice);
    return {
      data: this.toSessionData(invoice, sessionId),
    };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const invoiceId = this.requireInvoiceId(input.data);
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error(
        `Paymos refundPayment rejected session environment mismatch for invoice ${invoiceId}.`
      );
    }
    const requested = formatPaymosDecimal(input.amount);
    const invoice = await this.client_.invoices.get(invoiceId);
    this.assertInvoiceMatchesProvider(invoice, "refundPayment");
    const { order, status } = invoice;
    // "full" returns everything the buyer sent, so on an overpaid invoice it is more than the order amount.
    if (status !== "paid") {
      throw new Error(
        `Paymos invoice ${invoiceId} is ${status}, so its refund would differ from the order amount. ` +
          "Nothing was refunded. Refund it in the Paymos dashboard."
      );
    }
    // Paymos refunds the whole invoice only. Sending "full" for a smaller amount would pay the buyer
    // more than the merchant asked for.
    if (requested !== formatPaymosDecimal(order.amount)) {
      throw new Error(
        `Paymos can only refund the full ${order.amount} ${order.currency}. ` +
          `Nothing was refunded for the requested ${requested} ${order.currency}.`
      );
    }

    // Medusa repeats a refund with the same key, so a retry reaches the same Paymos refund.
    const refundKey = input.context?.idempotency_key?.trim() || invoiceId;
    const refund = await this.client_.refunds.create(invoiceId, "full", `medusa_refund_${refundKey}`);
    if (
      refund &&
      typeof refund === "object" &&
      Object.prototype.hasOwnProperty.call(refund, "isTest") &&
      (typeof (refund as { isTest?: unknown }).isTest !== "boolean" ||
        (refund as { isTest?: boolean }).isTest !== this.expectedIsTest_)
    ) {
      throw new Error(
        `Paymos refund environment mismatch during refundPayment for invoice ${invoiceId}.`
      );
    }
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
    if (!this.matchesStoredSessionEnvironment(input.data)) {
      throw new Error("Paymos updatePayment rejected session environment mismatch.");
    }

    const existingId = this.getInvoiceId(input.data);
    if (existingId) {
      try {
        const cancelled = await this.client_.invoices.cancel(
          existingId,
          "Superseded by updated Medusa payment session"
        );
        this.assertInvoiceMatchesProvider(cancelled, "updatePayment");
      } catch (cancelError) {
        // B9-08: re-fetch the invoice and swallow cancel failure ONLY when already cancelled/expired.
        const latest = await this.client_.invoices.get(existingId);
        this.assertInvoiceMatchesProvider(latest, "updatePayment");
        const latestStatus = String(latest.status).toLowerCase();
        if (latestStatus !== "cancelled" && latestStatus !== "expired") {
          throw new Error(
            `Cannot supersede Paymos invoice ${existingId} in status "${latest.status}": ${String(cancelError)}`
          );
        }
      }
    }

    // B9-08: preserve the real Medusa session_id and increment revision only on externalOrderId.
    const rawSessionId =
      (typeof input.data?.session_id === "string" && input.data.session_id.trim()) ||
      (typeof input.data?.external_order_id === "string" &&
        this.extractBaseSessionId(input.data.external_order_id.trim())) ||
      (typeof input.context?.idempotency_key === "string" && input.context.idempotency_key.trim()) ||
      `medusa_${randomUUID()}`;
    const baseSessionId = this.extractBaseSessionId(rawSessionId);
    const nextRev = this.resolveCurrentRevision(input.data) + 1;
    const nextExternalOrderId = `${baseSessionId}:r${nextRev}`;

    const created = await this.createInvoiceForSession(
      input,
      baseSessionId,
      nextExternalOrderId,
      nextRev,
      "updatePayment"
    );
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
    const dataObj = (event.data ?? {}) as Record<string, unknown>;
    const action = mapWebhookToMedusaAction(event.eventType, dataObj, {
      expectedIsTest: this.expectedIsTest_,
      expectedProjectId: this.config.projectId,
    });

    if (action === "not_supported") {
      return { action };
    }

    const orderObj = (dataObj.order ?? {}) as Record<string, unknown>;
    const webhookExternalId = String(
      orderObj.externalId ?? orderObj.external_id ?? dataObj.externalOrderId ?? dataObj.external_order_id ?? ""
    ).trim();
    const fallbackSessionId = String(
      webhookExternalId || dataObj.invoiceId || dataObj.invoice_id || dataObj.id || ""
    ).trim();
    const webhookAmountRaw = orderObj.amount ?? dataObj.amount;
    const webhookCurrencyRaw = orderObj.currency ?? dataObj.currency;

    if (!fallbackSessionId) {
      return { action: "not_supported" };
    }

    if (action === "captured") {
      const invoiceIdRaw = dataObj.invoiceId ?? dataObj.invoice_id ?? dataObj.id;
      const invoiceId = typeof invoiceIdRaw === "string" ? invoiceIdRaw.trim() : "";
      if (!invoiceId) {
        return { action: "not_supported" };
      }

      // B9-09 / R10-A4-08: return { action: "not_supported" } (HTTP 200) on non-transient 4xx
      // reverse-verification errors (400..499 excl. 408/429), while propagating transient
      // 408/429/>=500/network errors so Medusa returns non-200 and Paymos retries.
      let remoteInvoice: Invoice;
      try {
        remoteInvoice = await this.client_.invoices.get(invoiceId);
      } catch (error) {
        if (this.isNonTransientClientError(error)) {
          const status = this.extractHttpStatus(error);
          this.logger_?.warn?.(
            `Paymos webhook reverse-verify for invoice ${invoiceId} received non-transient HTTP ${String(status)}; ignoring for manual review.`
          );
          return { action: "not_supported" };
        }
        throw error;
      }

      const remoteExternalId =
        typeof remoteInvoice.order?.externalId === "string"
          ? remoteInvoice.order.externalId.trim()
          : "";
      const remoteAmountRaw = remoteInvoice.order?.amount;
      const remoteCurrencyRaw = remoteInvoice.order?.currency;

      if (
        !this.matchesExpectedInvoice(remoteInvoice) ||
        remoteInvoice.invoiceId !== invoiceId ||
        mapInvoiceStatusToMedusa(remoteInvoice.status) !== "captured" ||
        !remoteExternalId ||
        (webhookExternalId !== "" && remoteExternalId !== webhookExternalId) ||
        typeof remoteAmountRaw !== "string" ||
        remoteAmountRaw.trim() === "" ||
        typeof remoteCurrencyRaw !== "string" ||
        remoteCurrencyRaw.trim() === ""
      ) {
        this.logger_?.warn?.(
          `Paymos webhook reverse-verify rejected invoice ${invoiceId} due to environment, project, status, or order binding mismatch.`
        );
        return { action: "not_supported" };
      }

      let remoteAmountCanonical: string;
      try {
        remoteAmountCanonical = formatPaymosDecimal(remoteAmountRaw);
      } catch {
        return { action: "not_supported" };
      }
      const remoteCurrency = remoteCurrencyRaw.trim().toUpperCase();

      if (
        webhookAmountRaw !== undefined &&
        webhookAmountRaw !== null &&
        String(webhookAmountRaw).trim() !== ""
      ) {
        let webhookAmountCanonical: string;
        try {
          webhookAmountCanonical = formatPaymosDecimal(webhookAmountRaw as string | number);
        } catch {
          return { action: "not_supported" };
        }
        if (webhookAmountCanonical !== remoteAmountCanonical) {
          this.logger_?.warn?.(
            `Paymos webhook reverse-verify rejected invoice ${invoiceId} due to order.amount mismatch.`
          );
          return { action: "not_supported" };
        }
      }

      if (
        webhookCurrencyRaw !== undefined &&
        webhookCurrencyRaw !== null &&
        String(webhookCurrencyRaw).trim() !== ""
      ) {
        if (String(webhookCurrencyRaw).trim().toUpperCase() !== remoteCurrency) {
          this.logger_?.warn?.(
            `Paymos webhook reverse-verify rejected invoice ${invoiceId} due to order.currency mismatch.`
          );
          return { action: "not_supported" };
        }
      }

      return {
        action,
        data: {
          session_id: this.extractBaseSessionId(remoteExternalId),
          amount: remoteAmountRaw.trim(),
        },
      };
    }

    return {
      action,
      data: {
        session_id: this.extractBaseSessionId(fallbackSessionId),
        amount: String(webhookAmountRaw ?? "0"),
      },
    };
  }

  protected extractHttpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== "object") {
      return undefined;
    }
    const candidate =
      (error as { status?: unknown; statusCode?: unknown }).status ??
      (error as { statusCode?: unknown }).statusCode;
    return typeof candidate === "number" && Number.isInteger(candidate) ? candidate : undefined;
  }

  protected isNonTransientClientError(error: unknown): boolean {
    const status = this.extractHttpStatus(error);
    return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
  }

  protected matchesStoredSessionEnvironment(data?: Record<string, unknown>): boolean {
    if (!data || !Object.prototype.hasOwnProperty.call(data, "is_test")) {
      return true;
    }
    return typeof data.is_test === "boolean" && data.is_test === this.expectedIsTest_;
  }

  protected matchesExpectedInvoice(invoice: Invoice | null | undefined): boolean {
    if (!invoice || typeof invoice !== "object") {
      return false;
    }
    if (typeof invoice.isTest !== "boolean" || invoice.isTest !== this.expectedIsTest_) {
      return false;
    }
    if (typeof invoice.projectId !== "string" || invoice.projectId.trim() !== this.config.projectId.trim()) {
      return false;
    }
    return true;
  }

  protected assertInvoiceMatchesProvider(invoice: Invoice, operation: string): void {
    if (!invoice || typeof invoice !== "object" || typeof invoice.isTest !== "boolean") {
      throw new Error(`Paymos invoice is missing a boolean isTest flag during ${operation}.`);
    }
    if (invoice.isTest !== this.expectedIsTest_) {
      throw new Error(
        `Paymos invoice ${invoice.invoiceId} environment mismatch during ${operation}: ` +
          `expected is_test=${String(this.expectedIsTest_)}, received is_test=${String(invoice.isTest)}.`
      );
    }
    if (typeof invoice.projectId !== "string" || invoice.projectId.trim() !== this.config.projectId.trim()) {
      throw new Error(
        `Paymos invoice ${invoice.invoiceId} project mismatch during ${operation}: ` +
          `expected ${this.config.projectId}, received ${String(invoice.projectId ?? "")}.`
      );
    }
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

  protected extractBaseSessionId(value: string): string {
    const match = /^(.+):r([1-9][0-9]*)$/.exec(value);
    return match ? match[1] : value;
  }

  protected resolveCurrentRevision(data?: Record<string, unknown>): number {
    let rev = 0;
    if (
      typeof data?.revision === "number" &&
      Number.isSafeInteger(data.revision) &&
      data.revision > rev
    ) {
      rev = data.revision;
    }
    if (typeof data?.external_order_id === "string") {
      const match = /^.+:r([1-9][0-9]*)$/.exec(data.external_order_id.trim());
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isSafeInteger(parsed) && parsed > rev) {
          rev = parsed;
        }
      }
    }
    return rev;
  }

  protected resolveBaseSessionId(data: Record<string, unknown> | undefined, invoice: Invoice): string {
    if (typeof data?.session_id === "string" && data.session_id.trim() !== "") {
      return this.extractBaseSessionId(data.session_id.trim());
    }
    if (typeof invoice.order?.externalId === "string" && invoice.order.externalId.trim() !== "") {
      return this.extractBaseSessionId(invoice.order.externalId.trim());
    }
    return invoice.invoiceId;
  }

  protected toSessionData(
    invoice: Invoice,
    sessionId: string,
    externalOrderId?: string,
    revision?: number
  ): PaymosSessionData {
    const data: PaymosSessionData = {
      id: invoice.invoiceId,
      session_id: sessionId,
      invoice_id: invoice.invoiceId,
      checkout_url: invoice.paymentUrl ?? "",
      status: invoice.status,
      amount: invoice.order?.amount ?? "",
      currency: invoice.order?.currency ?? "",
      network: invoice.order?.network ?? null,
      external_order_id: invoice.order?.externalId ?? externalOrderId ?? sessionId,
      is_test: invoice.isTest,
      project_id: invoice.projectId,
    };
    if (revision !== undefined) {
      data.revision = revision;
    }
    return data;
  }
}

export default PaymosPaymentProviderService;
