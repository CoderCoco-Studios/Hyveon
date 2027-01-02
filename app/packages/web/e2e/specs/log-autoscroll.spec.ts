import { test, expect, stubApis } from '../fixtures/index.js';
import { emitLiveLines, installLiveLambdaLogs } from '../fixtures/live-lambda-logs.js';

/**
 * Scrolling behaviour of the shared log viewer, in a real browser because jsdom has no layout, scroll events or
 * scroll anchoring. Driven through `/logs/infrastructure`; `/logs` uses the same `useLogTail` engine.
 */
test.describe('log viewer autoscroll', () => {
  // @spec APP-LOGS-ENGINE-020
  test('should keep following a short log as it starts to overflow', async ({ page, infraLogs }) => {
    await stubApis(page);
    await installLiveLambdaLogs(page, 5);
    await infraLogs.goto();
    await expect(infraLogs.logLine('watchdog seed 4')).toBeVisible();

    await emitLiveLines(page, 60);

    await expect(infraLogs.logLine('watchdog live 59')).toBeInViewport();
    await expect(infraLogs.historicalBadge()).toBeHidden();
    await expect(infraLogs.autoscrollCheckbox()).toBeChecked();
  });

  // @spec APP-LOGS-ENGINE-020
  test('should keep following after switching to another function', async ({ page, infraLogs }) => {
    await stubApis(page);
    await installLiveLambdaLogs(page, 200);
    await infraLogs.goto();
    await expect(infraLogs.logLine('watchdog seed 199')).toBeInViewport();

    await infraLogs.selectFunction('health-check');
    await expect(infraLogs.logLine('health-check seed 199')).toBeInViewport();
    await emitLiveLines(page, 5);

    await expect(infraLogs.logLine('health-check live 4')).toBeInViewport();
    await expect(infraLogs.historicalBadge()).toBeHidden();
  });

  // @spec APP-LOGS-ENGINE-015
  test('should let a small upward scroll win over incoming lines', async ({ page, infraLogs }) => {
    await stubApis(page);
    await installLiveLambdaLogs(page, 200);
    await infraLogs.goto();
    await expect(infraLogs.logLine('watchdog seed 199')).toBeInViewport();

    await infraLogs.wheel(-10);
    await expect(infraLogs.autoscrollCheckbox()).not.toBeChecked();
    await emitLiveLines(page, 20);

    expect(await infraLogs.distanceFromBottom()).toBeGreaterThan(100);
  });

  // @spec APP-LOGS-ENGINE-021
  test('should hold the reading position when an older page loads at the very top', async ({ page, infraLogs }) => {
    await stubApis(page);
    await installLiveLambdaLogs(page, 300);
    await infraLogs.goto();
    await expect(infraLogs.logLine('watchdog seed 299')).toBeInViewport();

    await infraLogs.scrollToTop();
    await expect(infraLogs.historicalBadge()).toBeVisible();
    await expect(infraLogs.logLine('older 999999')).toBeAttached();

    // `watchdog seed 0` was the first line in the box, so it stays within one row height of the top edge.
    const offset = await infraLogs.lineOffset('watchdog seed 0');
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(24);
  });

  // @spec APP-LOGS-ENGINE-022
  test('should return to the live tail when autoscroll is ticked while historical', async ({ page, infraLogs }) => {
    await stubApis(page);
    await installLiveLambdaLogs(page, 200);
    await infraLogs.goto();
    await expect(infraLogs.logLine('watchdog seed 199')).toBeInViewport();
    await infraLogs.scrollToTop();
    await expect(infraLogs.historicalBadge()).toBeVisible();

    await infraLogs.autoscrollCheckbox().check();
    await expect(infraLogs.historicalBadge()).toBeHidden();
    await expect(infraLogs.logLine('watchdog seed 199')).toBeInViewport();
    await emitLiveLines(page, 5);

    await expect(infraLogs.logLine('watchdog live 4')).toBeInViewport();
  });
});
