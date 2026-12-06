# Changelog

## 1.0.0 — 2026-12-06

### Added
- Official [Paymos](https://paymos.io) Payment Module Provider for Medusa v2 (`@paymos/medusa-payment`), built on `@paymos/sdk`.
- Full Medusa v2 payment lifecycle: `initiatePayment`, `authorizePayment`, `capturePayment`, `cancelPayment`, `deletePayment`, `getPaymentStatus`, `refundPayment`, `retrievePayment`, `updatePayment`, and `getWebhookActionAndData`.
- Canonical `X-Webhook-Signature` (`t=<unix>,v1=<hex>[,v1=<hex>]`) HMAC-SHA256 verification with dual-secret rotation and replay-window protection.
- Support for USDT, USDC, USD1, DAI, and gold-backed XAUT across 13 mainnet networks (`TRC20`, `ERC20`, `BEP20`, `POLYGON`, `ARBITRUM`, `OPTIMISM`, `BASE`, `TON`, `AVAX`, `SOL`, `NEAR`, `SUI`, `PLASMA`).
