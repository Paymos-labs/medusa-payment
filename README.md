# @paymos/medusa-payment

Official [Paymos](https://paymos.io) B2B stablecoin Payment Module Provider for **Medusa v2**.

Accept **USDT, USDC, USD1, DAI**, and gold-backed **XAUT** across **13 live mainnet networks** (`TRC20`, `ERC20`, `BEP20`, `POLYGON`, `ARBITRUM`, `OPTIMISM`, `BASE`, `TON`, `AVAX`, `SOL`, `NEAR`, `SUI`, `PLASMA`) with **1.0% per settled invoice** (0.3% Enterprise on request) and **0% Paymos withdrawal commission**.

## Features

- **Medusa v2 Payment Module Provider**: Implements all Medusa v2 `IPaymentProvider` lifecycle methods (`initiatePayment`, `authorizePayment`, `capturePayment`, `cancelPayment`, `deletePayment`, `getPaymentStatus`, `refundPayment`, `retrievePayment`, `updatePayment`, `getWebhookActionAndData`).
- **Hosted Checkout URL**: `initiatePayment` creates a Paymos invoice via [`@paymos/sdk`](https://github.com/Paymos-labs/typescript-sdk) and returns `checkout_url` inside payment session `data` so your storefront redirects buyers cleanly.
- **Canonical Webhook Verification**: `getWebhookActionAndData` verifies `X-Webhook-Signature` (`t=<unix>,v1=<hex>[,v1=<hex>]`) with constant-time comparison, 300-second replay tolerance, and dual-secret rotation support.
- **Reverse Verification on Authorize**: Re-fetches invoice state directly from the Paymos Merchant API before marking a session `authorized` / `captured`.
- **Full Refunds**: Initiates full invoice refunds directly from Medusa Admin via `POST /v1/refunds`. Only exact full refunds of `paid` invoices are permitted; partial amounts and `paid_over` invoices are rejected fail-closed without calling Paymos.
- **Zero Floating-Point Money Math**: Formats positive decimal strings cleanly for the Paymos Merchant API.

## Installation

```bash
npm install @paymos/medusa-payment
```

## Configuration (`medusa-config.ts`)

Register `@paymos/medusa-payment/providers/paymos` under the `@medusajs/medusa/payment` module in `medusa-config.ts`:

```ts
import { defineConfig, Modules } from "@medusajs/framework/utils";

export default defineConfig({
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "@paymos/medusa-payment/providers/paymos",
            id: "paymos",
            options: {
              apiKey: process.env.PAYMOS_API_KEY,
              apiSecret: process.env.PAYMOS_API_SECRET,
              projectId: process.env.PAYMOS_PROJECT_ID,
              webhookSecret: process.env.PAYMOS_WEBHOOK_SECRET,
              // Optional: server-lock crypto invoices to a specific network (e.g. "TRC20", "BASE", "SOL").
              // When set, any mismatched client-supplied `data.network` is rejected; fiat invoices omit `network`.
              defaultNetwork: process.env.PAYMOS_DEFAULT_NETWORK,
              // Optional: defaults to "https://api.paymos.io"
              apiBaseUrl: process.env.PAYMOS_API_BASE_URL,
            },
          },
        ],
      },
    },
  ],
});
```

### Environment Variables

```env
PAYMOS_API_KEY=pk_live_...
PAYMOS_API_SECRET=sk_live_...
PAYMOS_PROJECT_ID=00000000-0000-0000-0000-000000000000
PAYMOS_WEBHOOK_SECRET=whsec_...
# Optional: server-lock crypto invoices to one network (mismatched client requests are rejected); omit to let customers choose any enabled network on Paymos checkout
PAYMOS_DEFAULT_NETWORK=
```

## Webhook Setup

In the [Paymos Dashboard](https://app.paymos.io) under **Developers → Webhooks**, register your Medusa payment webhook endpoint:

```text
https://<your-medusa-backend>/hooks/payment/paymos_paymos
```

Subscribe to `invoice.*` events. The provider automatically validates `X-Webhook-Signature` and maps `invoice.paid` / `invoice.paid_over` → `captured`, `invoice.expired` / `invoice.cancelled` → `canceled`, and `invoice.underpaid` → `failed`.

## Documentation & Links

- Website: [paymos.io](https://paymos.io)
- API Overview: [paymos.io/docs/overview](https://paymos.io/docs/overview)
- Webhooks Specification: [paymos.io/docs/webhooks](https://paymos.io/docs/webhooks)
- Supported Currencies & Networks: [paymos.io/docs/supported-currencies](https://paymos.io/docs/supported-currencies)
- Server SDKs: [paymos.io/docs/server-sdks](https://paymos.io/docs/server-sdks)
- Pricing: [paymos.io/pricing](https://paymos.io/pricing)

## License

MIT — see [LICENSE](LICENSE).
