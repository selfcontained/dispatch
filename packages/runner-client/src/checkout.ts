/** One Runner interface; the composition chooses only its transport and metadata. */
export {
  createLocalCheckoutRunner,
  recordedCheckoutDirectory,
  recordedDiffDirectory,
  type CheckoutSession,
} from "./local-checkout.js";
export {
  createEnrolledCheckoutRunner,
  type EnrolledCheckoutTransport,
} from "./enrolled-checkout.js";
