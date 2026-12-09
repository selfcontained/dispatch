/** A hook has 60 seconds to run and five seconds to terminate its process group, plus a one-second exit check. */
export const ARCHIVE_STOP_WAIT_MS = 66_000;

export async function waitForArchiveStop(
  stop: Promise<unknown>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      stop.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ARCHIVE_STOP_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
