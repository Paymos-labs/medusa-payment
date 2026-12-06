import PaymosPaymentProviderService from "./service.js";

/**
 * Medusa v2 Payment Module Provider export descriptor.
 * Compatible with `ModuleProvider(Modules.PAYMENT, { services: [...] })`.
 */
const paymosPaymentModuleProvider = {
  services: [PaymosPaymentProviderService],
};

export { PaymosPaymentProviderService };
export default paymosPaymentModuleProvider;
