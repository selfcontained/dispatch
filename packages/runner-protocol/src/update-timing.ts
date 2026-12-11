/** Stable update budgets shared by the controller and runner builds.
 * Changing these budgets requires checking compatibility with older builds.
 */
export const PRE_ACTIVATION_FENCE_TTL_MS = 6 * 60_000;
export const RUNNER_TRIAL_MS = 4 * 60_000;
export const UPDATE_SETTLING_MS = PRE_ACTIVATION_FENCE_TTL_MS + 30_000;
export const UPDATE_SWITCHING_MS = RUNNER_TRIAL_MS + 90_000;
export const UPDATE_CONFIRMING_MS = RUNNER_TRIAL_MS - 60_000;
