# Changelog

## [Unreleased]

## [1.0.4] - 2027-01-01

- fix(plugins): enable npm OIDC trusted publishing across 28 npm packages [release:patch]
- ci(plugins): add npm OIDC publish workflows for 28 live npm packages

## [1.0.3] - 2027-01-01

- fix(plugins): enforce fail-closed auth, refund/lock guards, and invoice ownership across 23 plugins

## [1.0.2] - 2026-12-30

- fix(plugins,sdks): harden webhook env parity, retry storms, SSRF, redirects & release scripts (Waves 3-10)

## [1.0.1] - 2026-12-28

- fix(plugins): document cross-environment isolation releases for 9 newly onboarded mirrors

### Security
- Enforce strict configured environment (`live` vs `sandbox`) isolation and strict boolean `is_test` verification across payment authorization, capture, status sync, webhook processing, and refunds.

## 1.0.0 — 2026-12-06

### Added
- Official [Paymos](https://paymos.io) Payment Module Provider for Medusa v2 (`@paymos/medusa-payment`), built on `@paymos/sdk`.
- Full Medusa v2 payment lifecycle: `initiatePayment`, `authorizePayment`, `capturePayment`, `cancelPayment`, `deletePayment`, `getPaymentStatus`, `refundPayment`, `retrievePayment`, `updatePayment`, and `getWebhookActionAndData`.
- Canonical `X-Webhook-Signature` (`t=<unix>,v1=<hex>[,v1=<hex>]`) HMAC-SHA256 verification with dual-secret rotation and replay-window protection.
- Support for USDT, USDC, USD1, DAI, and gold-backed XAUT across 13 mainnet networks (`TRC20`, `ERC20`, `BEP20`, `POLYGON`, `ARBITRUM`, `OPTIMISM`, `BASE`, `TON`, `AVAX`, `SOL`, `NEAR`, `SUI`, `PLASMA`).
