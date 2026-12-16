export class AgentError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number, options?: ErrorOptions) {
    super(message, options);
    this.statusCode = statusCode;
  }
}

export class CheckoutStatusUnavailable extends AgentError {
  constructor() {
    super("Checkout status is unavailable on the owning runner.", 503);
  }
}

export class LifecycleSuperseded extends Error {}

/** Startup may have succeeded; a different host must not be launched. */
export class LaunchOutcomeUncertain extends Error {}

/** The host is live; assignment setup failed and must not spawn a replacement. */
export class LaunchHostStarted extends Error {}
