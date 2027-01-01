import type { Page, Locator } from '@playwright/test';
import { gotoHashRoute } from './hashRoute.js';

/** Page object for the `/logs/infrastructure` route (Lambda log viewer). */
export class InfrastructureLogsPage {
  constructor(public readonly page: Page) {}

  /** Navigate to `/logs/infrastructure` directly via URL. */
  async goto(): Promise<void> {
    await gotoHashRoute(this.page, '/logs/infrastructure');
  }

  /** "Infrastructure Logs" heading — used as a "the page mounted" smoke check. */
  heading(): Locator {
    return this.page.getByRole('heading', { name: 'Infrastructure Logs' });
  }

  /** Function picker button by `LambdaFunctionKey`, e.g. `'watchdog'`, `'health-check'`. */
  functionButton(functionKey: string): Locator {
    return this.page.getByRole('button', { name: functionKey, exact: true });
  }

  /** Click the function picker button for `functionKey`. */
  async selectFunction(functionKey: string): Promise<void> {
    await this.functionButton(functionKey).click();
  }

  /** Autoscroll checkbox in the controls row. */
  autoscrollCheckbox(): Locator {
    return this.page.getByRole('checkbox', { name: 'Autoscroll' });
  }

  /** The `Historical` status pill, shown while the view is off the live tail. */
  historicalBadge(): Locator {
    return this.page.getByText('Historical', { exact: true });
  }

  /** The scrollable log box. */
  viewer(): Locator {
    return this.page.getByTestId('logs-viewer');
  }

  /** One log row by its exact text. */
  logLine(text: string): Locator {
    return this.viewer().getByText(text, { exact: true });
  }

  /** Turns the mouse wheel over the log box; a negative `deltaY` scrolls up. */
  async wheel(deltaY: number): Promise<void> {
    await this.viewer().hover();
    await this.page.mouse.wheel(0, deltaY);
  }

  /** How far the log box is scrolled from its bottom, in px. */
  async distanceFromBottom(): Promise<number> {
    return this.viewer().evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  }

  /** Scrolls the log box to its very top, as dragging the scrollbar there does. */
  async scrollToTop(): Promise<void> {
    await this.viewer().evaluate((el) => {
      el.scrollTop = 0;
    });
  }

  /** How far below the top edge of the log box a row currently sits, in px. */
  async lineOffset(text: string): Promise<number> {
    const viewerTop = await this.viewer().evaluate((el) => el.getBoundingClientRect().top);
    const rowTop = await this.logLine(text).evaluate((el) => el.getBoundingClientRect().top);
    return rowTop - viewerTop;
  }
}
