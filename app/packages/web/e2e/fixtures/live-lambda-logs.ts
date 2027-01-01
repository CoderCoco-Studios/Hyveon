import type { Page } from '@playwright/test';

declare global {
  interface Window {
    /** Delivers one live line to the open Lambda log stream. */
    __e2eEmitLogLine?: (message: string) => void;
  }
}

/**
 * Replaces the `window.hyveon.logs.lambda` stub with one that has a live stream and older history, so a spec can
 * drive real scrolling. Call it after `stubApis` and before navigating.
 *
 * @param page - The page under test.
 * @param snapshotSize - How many `<function> seed N` lines each function's recent snapshot returns.
 */
export async function installLiveLambdaLogs(page: Page, snapshotSize: number): Promise<void> {
  await page.addInitScript((size: number) => {
    const FIRST_SEED_TIMESTAMP = 1_000_000;
    const toLine = (message: string, timestamp: number) => ({
      message,
      timestamp,
      eventId: `${timestamp}:${message}`,
    });
    let deliver: (message: string) => void = () => {};
    window.__e2eEmitLogLine = (message) => deliver(message);

    const openStream = (functionKey: string) => {
      const queue: ReturnType<typeof toLine>[] = [];
      let wake: () => void = () => {};
      deliver = (message) => {
        queue.push(toLine(`${functionKey} ${message}`, Date.now()));
        wake();
      };
      const handle = {
        next: async () => {
          while (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          return { done: false as const, value: queue.shift()! };
        },
        cancel: () => {},
        [Symbol.asyncIterator]: () => handle,
      };
      return handle;
    };

    if (!window.hyveon) throw new Error('Call stubApis before installLiveLambdaLogs.');
    window.hyveon.logs.lambda = {
      get: async (functionKey) => {
        // Long enough for the browser to paint the emptied list, as a real CloudWatch call is.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return {
          functionKey,
          lines: Array.from({ length: size }, (_, i) => toLine(`${functionKey} seed ${i}`, FIRST_SEED_TIMESTAMP + i)),
        };
      },
      stream: openStream,
      getOlder: async (_functionKey, before, limit = 150) => ({
        lines: Array.from({ length: limit }, (_, i) => {
          const timestamp = before - limit + i;
          return toLine(`older ${timestamp}`, timestamp);
        }),
        atOldest: false,
      }),
      getNewer: async () => ({ lines: [], hasMore: false }),
    };
  }, snapshotSize);
}

/**
 * Delivers `count` live lines, `<function> live 0` onwards for the function being tailed, one animation frame apart so each one renders and scrolls by itself.
 *
 * @param page - The page under test.
 * @param count - How many lines to deliver.
 */
export async function emitLiveLines(page: Page, count: number): Promise<void> {
  await page.evaluate(async (total: number) => {
    for (let i = 0; i < total; i++) {
      window.__e2eEmitLogLine?.(`live ${i}`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }, count);
}
