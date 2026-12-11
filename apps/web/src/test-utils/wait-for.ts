import {
  waitFor as rtlWaitFor,
  type waitForOptions,
} from "@testing-library/react";

/**
 * Poll every 5ms instead of Testing Library's 50ms default so renderHook and
 * non-DOM assertions resolve promptly once microtasks or React Query
 * notifications settle, while keeping the same default timeout budget.
 */
export function waitFor<T>(
  callback: () => Promise<T> | T,
  options?: waitForOptions
) {
  return rtlWaitFor(callback, { interval: 5, ...options });
}
