import type { NetworkCode } from "@paymos/sdk";

export type MedusaPaymentSessionStatus =
  | "authorized"
  | "captured"
  | "pending"
  | "requires_more"
  | "error"
  | "canceled";

export type MedusaPaymentAction =
  | "authorized"
  | "captured"
  | "failed"
  | "pending"
  | "requires_more"
  | "canceled"
  | "not_supported";

/** Medusa's BigNumberInput: a plain number or string, a BigNumber, or the raw stored value. */
export type MedusaAmount = string | number | { value: string | number } | { toString(): string };

export interface MedusaLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string, error?: unknown): void;
}

export interface PaymosProviderOptions {
  apiKey: string;
  apiSecret: string;
  projectId: string;
  webhookSecret?: string;
  defaultNetwork?: NetworkCode;
  apiBaseUrl?: string;
  webhookToleranceSeconds?: number;
  timeoutMs?: number;
}

export interface PaymosSessionData extends Record<string, unknown> {
  id: string;
  session_id: string;
  invoice_id: string;
  checkout_url: string;
  status: string;
  amount: string;
  currency: string;
  network?: string | null;
  external_order_id: string;
  is_test?: boolean;
  project_id?: string;
  refund_id?: string;
}

export interface InitiatePaymentInput {
  amount: string | number | { toString(): string };
  currency_code: string;
  context?: {
    idempotency_key?: string;
    customer?: {
      id?: string;
      email?: string;
    };
  };
  data?: Record<string, unknown>;
}

export interface InitiatePaymentOutput {
  id: string;
  data: PaymosSessionData;
  status?: MedusaPaymentSessionStatus;
}

export interface AuthorizePaymentInput {
  data?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

export interface AuthorizePaymentOutput {
  status: MedusaPaymentSessionStatus;
  data: Record<string, unknown>;
}

export interface CapturePaymentInput {
  data?: Record<string, unknown>;
}

export interface CapturePaymentOutput {
  data: Record<string, unknown>;
}

export interface CancelPaymentInput {
  data?: Record<string, unknown>;
}

export interface CancelPaymentOutput {
  data: Record<string, unknown>;
}

export interface DeletePaymentInput {
  data?: Record<string, unknown>;
}

export interface DeletePaymentOutput {
  data: Record<string, unknown>;
}

export interface GetPaymentStatusInput {
  data?: Record<string, unknown>;
}

export interface GetPaymentStatusOutput {
  status: MedusaPaymentSessionStatus;
  data?: Record<string, unknown>;
}

export interface RefundPaymentInput {
  amount: MedusaAmount;
  data?: Record<string, unknown>;
  context?: {
    idempotency_key?: string;
  };
}

export interface RefundPaymentOutput {
  data: Record<string, unknown>;
}

export interface RetrievePaymentInput {
  data?: Record<string, unknown>;
}

export interface RetrievePaymentOutput {
  data: Record<string, unknown>;
}

export interface UpdatePaymentInput {
  amount: string | number | { toString(): string };
  currency_code: string;
  context?: InitiatePaymentInput["context"];
  data?: Record<string, unknown>;
}

export interface UpdatePaymentOutput {
  data: Record<string, unknown>;
  status?: MedusaPaymentSessionStatus;
}

export interface ProviderWebhookPayloadData {
  data: Record<string, unknown>;
  rawData: string | Buffer;
  headers: Record<string, unknown>;
}

export interface WebhookActionResult {
  action: MedusaPaymentAction;
  data?: {
    session_id: string;
    amount: string | number;
  };
}
