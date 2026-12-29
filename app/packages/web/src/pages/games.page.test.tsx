import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';

const apiMock = vi.hoisted(() => ({
  status: vi.fn(),
  costsEstimate: vi.fn(),
  games: vi.fn(),
  createGame: vi.fn(),
  drift: vi.fn(),
  getGameDraft: vi.fn(),
  saveGameDraft: vi.fn(),
  updateGameDraftStepIndex: vi.fn(),
  clearGameDraft: vi.fn(),
}));
vi.mock('../api.service.js', () => ({ api: apiMock }));

/** Stub for `sonner`'s `toast`, so the discard-failure toast can be asserted without a mounted toaster. */
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { GamesPage } from './games.page.js';
import { renderPage } from '../test-utils/render-page.utils.js';

/** A fully declared + deployed game — the "in sync" row. */
const declaredDeployed = {
  name: 'minecraft',
  declared: true,
  deployed: true,
  config: {
    name: 'minecraft',
    image: 'itzg/minecraft-server:latest',
    cpu: 1024,
    memory: 2048,
    ports: [{ container: 25565, protocol: 'tcp' }],
    volumes: [],
  },
};

/** Declared but not yet applied — the "pending deploy" row. */
const declaredOnly = {
  name: 'valheim',
  declared: true,
  deployed: false,
  config: {
    name: 'valheim',
    image: 'lloesche/valheim-server:latest',
    cpu: 4096,
    memory: 8192,
    ports: [{ container: 2456, protocol: 'udp' }],
    volumes: [],
  },
};

/** Deployed but no declared entry — the "ghost" / "undeclared" row (no `config`). */
const ghostRow = {
  name: 'terraria',
  declared: false,
  deployed: true,
};

/** Declared + deployed, but its config has drifted from what's deployed — the "config drift" row. */
const configDrifted = {
  name: 'ark',
  declared: true,
  deployed: true,
  config: {
    name: 'ark',
    image: 'example/ark-server:v2',
    cpu: 2048,
    memory: 8192,
    ports: [{ container: 7777, protocol: 'udp' }],
    volumes: [],
  },
  drift: { kind: 'config_drift', changedFields: ['image'] },
};

/** A saved-but-unfinished add-game wizard draft, parked on step index 2 (Networking). */
const sampleDraft = {
  name: 'unfinished-game',
  image: 'some/image',
  connect_message: '',
  cpu: 256,
  memory: 512,
  ports: [],
  volumes: [],
  file_seeds: [],
  environment: [],
  command: [],
  https: false,
  healthCheck: {
    enabled: false,
    scheme: 'http',
    port: null,
    path: '',
    method: 'GET',
    timeoutMs: 2000,
    jsonPath: '',
    operator: 'equals',
    value: '',
    secretArn: '',
    secretSet: false,
  },
};

describe('GamesPage', () => {
  beforeEach(() => {
    apiMock.status.mockResolvedValue([]);
    apiMock.costsEstimate.mockResolvedValue({ games: {}, totalPerHourIfAllOn: 0 });
    apiMock.games.mockResolvedValue({ games: [declaredDeployed, declaredOnly, ghostRow] });
    apiMock.drift.mockResolvedValue({ entries: [] });
    apiMock.getGameDraft.mockResolvedValue(null);
    apiMock.saveGameDraft.mockResolvedValue(undefined);
    apiMock.updateGameDraftStepIndex.mockResolvedValue(undefined);
    apiMock.clearGameDraft.mockClear();
  });

  it('should render the Games heading', () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    expect(screen.getByRole('heading', { name: 'Games' })).toBeInTheDocument();
  });

  it('should render a row with the correct columns for a declared and deployed game', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('minecraft')).toBeInTheDocument();
    expect(screen.getByText('In sync')).toBeInTheDocument();
    expect(screen.getByText('itzg/minecraft-server:latest')).toBeInTheDocument();
    expect(screen.getByText('25565/tcp')).toBeInTheDocument();
    expect(screen.getByText('1024')).toBeInTheDocument();
    expect(screen.getByText('2048')).toBeInTheDocument();
  });

  it('should list an https game\'s web port ahead of its additional ports', async () => {
    apiMock.games.mockResolvedValue({
      games: [
        {
          ...declaredDeployed,
          config: { ...declaredDeployed.config, https: true, webPort: 30000, ports: [{ container: 30001, protocol: 'udp' }] },
        },
      ],
    });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('30000 (web), 30001/udp')).toBeInTheDocument();
  });

  it('should list just the web port for an https game with no additional ports', async () => {
    apiMock.games.mockResolvedValue({
      games: [{ ...declaredDeployed, config: { ...declaredDeployed.config, https: true, webPort: 30000, ports: [] } }],
    });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('30000 (web)')).toBeInTheDocument();
  });

  it('should render a "Pending deploy" chip for a declared-only game', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('valheim')).toBeInTheDocument();
    expect(screen.getByText('Pending deploy')).toBeInTheDocument();
  });

  // @spec GAME-IPC-006
  it('should render a "Config drift" chip for a declared and deployed game whose config has drifted', async () => {
    apiMock.games.mockResolvedValue({ games: [declaredDeployed, declaredOnly, ghostRow, configDrifted] });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('ark')).toBeInTheDocument();
    expect(screen.getByText('Config drift')).toBeInTheDocument();
  });

  it('should render an "Undeclared" chip and em-dash columns for a ghost row', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('terraria')).toBeInTheDocument();
    expect(screen.getByText('Undeclared')).toBeInTheDocument();

    const ghostCells = screen.getAllByText('—');
    // image, ports, cpu, memory columns all fall back to an em dash when
    // there's no declared `config` to read from.
    expect(ghostCells.length).toBeGreaterThanOrEqual(4);
  });

  it('should link each row to its /games/:name detail route', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    const link = await screen.findByRole('link', { name: 'minecraft' });
    expect(link).toHaveAttribute('href', '/games/minecraft');
  });

  it('should render an empty state when no games are declared or deployed', async () => {
    apiMock.games.mockResolvedValue({ games: [] });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('No games declared or deployed yet.')).toBeInTheDocument();
  });

  it('should always render the header "Add game" button, regardless of whether games exist', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    expect(await screen.findByText('minecraft')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add game' })).toHaveLength(1);
  });

  it('should render an additional empty-state "Add game" CTA only when no games are declared or deployed', async () => {
    apiMock.games.mockResolvedValue({ games: [] });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText('No games declared or deployed yet.');
    expect(screen.getAllByRole('button', { name: 'Add game' })).toHaveLength(2);
  });

  it('should open the AddGameWizard dialog when the header "Add game" button is clicked', async () => {
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText('minecraft');
    await user.click(screen.getByRole('button', { name: 'Add game' }));

    expect(await screen.findByRole('dialog', { name: 'Add a game server' })).toBeInTheDocument();
  });

  it('should open the AddGameWizard dialog when the empty-state "Add game" CTA is clicked', async () => {
    apiMock.games.mockResolvedValue({ games: [] });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText('No games declared or deployed yet.');
    const [, emptyStateCta] = screen.getAllByRole('button', { name: 'Add game' });
    await user.click(emptyStateCta);

    expect(await screen.findByRole('dialog', { name: 'Add a game server' })).toBeInTheDocument();
  });

  it('should not render the pending-changes banner when the drift report has no entries', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText('minecraft');
    // `PollingIndicator` also has `role="status"`, so scope the assertion to
    // the banner's own copy rather than `role: 'status'` generically.
    expect(screen.queryByText(/change.*pending/)).not.toBeInTheDocument();
  });

  it('should render the pending-changes banner above the games table when drift exists', async () => {
    apiMock.drift.mockResolvedValue({
      entries: [{ game: 'minecraft', kind: 'pending_create' }],
    });

    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    const bannerText = await screen.findByText(/change.*pending/);
    const banner = bannerText.closest('[role="status"]');
    if (!banner) throw new Error('Expected the pending-changes banner to render with role="status".');
    expect(banner).toHaveTextContent('1 change pending');

    const table = await screen.findByRole('table');
    // `compareDocumentPosition` returning `DOCUMENT_POSITION_FOLLOWING` means
    // `table` comes after `banner` in the DOM — i.e. the banner is mounted
    // above the games table.
    expect(banner.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // @spec GAME-DRAFT-006
  it('should show no draft-resume banner when no draft is saved', async () => {
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText('minecraft');
    expect(screen.queryByText(/Unfinished draft/i)).not.toBeInTheDocument();
  });

  // @spec GAME-DRAFT-006
  it('should show a Resume/Discard banner when a draft is saved', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await screen.findByText(/Unfinished draft: unfinished-game/i);
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add a game server' })).not.toBeInTheDocument();
  });

  // @spec GAME-DRAFT-007
  it('should open the wizard pre-filled when Resume is clicked', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Resume' });

    await user.click(screen.getByRole('button', { name: 'Resume' }));

    await screen.findByText('Step 3 of 6: Networking');

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByText('Step 2 of 6: Resources');
    expect(screen.getByText('0.25 vCPU', { selector: 'p' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByText('Step 1 of 6: Identity');
    expect(screen.getByLabelText('Name')).toHaveValue('unfinished-game');
    expect(screen.getByLabelText('Image')).toHaveValue('some/image');
  });

  it('should not leave a stray "Add game" trigger behind after resuming a draft and closing the dialog', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Resume' });

    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByText('Step 3 of 6: Networking');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a game server' })).not.toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: 'Add game' })).toHaveLength(1);
  });

  // @spec GAME-DRAFT-007
  it('should restore the resume/discard banner after closing a resumed draft without submitting', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Resume' });

    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByText('Step 3 of 6: Networking');
    expect(screen.queryByText(/Unfinished draft/i)).not.toBeInTheDocument();

    await user.keyboard('{Escape}');

    // The draft itself is untouched (Discard was never clicked), so closing
    // the resumed dialog without submitting should bring the banner back
    // rather than leaving it hidden until the next full page load.
    await screen.findByText(/Unfinished draft: unfinished-game/i);
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  /** Backs the draft API mocks with one in-memory slot, like the main-process store; returns a reader for the saved name. */
  function mockDraftSlot(initial: unknown = null): () => string | undefined {
    let slot = initial;
    apiMock.getGameDraft.mockImplementation(async () => slot);
    apiMock.saveGameDraft.mockImplementation(async (draft: unknown, stepIndex: number) => {
      slot = { draft, stepIndex, savedAt: '2026-08-09T00:00:00.000Z' };
    });
    return () => (slot as { draft: { name: string } } | null)?.draft.name;
  }

  // @spec GAME-DRAFT-004, GAME-DRAFT-006
  it('should show the resume banner as soon as a new game wizard is closed by clicking outside it', async () => {
    const savedName = mockDraftSlot();
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await user.click(await screen.findByRole('button', { name: 'Add game' }));
    await user.type(await screen.findByLabelText('Name'), 'vein');

    await user.click(document.body);

    expect(await screen.findByText('Unfinished draft: vein')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(savedName()).toBe('vein');
  });

  // @spec GAME-DRAFT-006
  it('should show no banner after closing a new game wizard that was never edited', async () => {
    mockDraftSlot();
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await user.click(await screen.findByRole('button', { name: 'Add game' }));
    await screen.findByRole('dialog');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(/Unfinished draft/i)).not.toBeInTheDocument();
  });

  // @spec GAME-DRAFT-014
  it.each([
    { button: 'header', index: 0 },
    { button: 'empty-state', index: 1 },
  ])('should reopen the saved draft instead of a blank form from the $button "Add game" button', async ({ index }) => {
    apiMock.games.mockResolvedValue({ games: [] });
    mockDraftSlot({ draft: sampleDraft, stepIndex: 0, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByText('No games declared or deployed yet.');

    await user.click(screen.getAllByRole('button', { name: 'Add game' })[index]!);

    expect(await screen.findByLabelText('Name')).toHaveValue('unfinished-game');
  });

  // @spec GAME-DRAFT-014
  it('should open a blank wizard from "Add game" after the draft is discarded', async () => {
    mockDraftSlot({ draft: sampleDraft, stepIndex: 0, savedAt: '2026-08-09T00:00:00.000Z' });
    apiMock.clearGameDraft.mockImplementationOnce(async () => {
      mockDraftSlot();
    });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByText(/Unfinished draft/i)).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Add game' }));

    expect(await screen.findByLabelText('Name')).toHaveValue('');
  });

  // @spec GAME-DRAFT-014
  it('should open a blank wizard from "Add game" when the saved draft cannot be read', async () => {
    apiMock.getGameDraft.mockRejectedValue(new Error('unreadable'));
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });

    await user.click(await screen.findByRole('button', { name: 'Add game' }));

    expect(await screen.findByLabelText('Name')).toHaveValue('');
  });

  it('should return focus to "Add game" when the wizard closes', async () => {
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await user.click(await screen.findByRole('button', { name: 'Add game' }));
    await screen.findByRole('dialog');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add game' })).toHaveFocus());
  });

  it('should return focus to "Add game" when focus moved to Resume while the draft was loading', async () => {
    const saved = { draft: sampleDraft, stepIndex: 0, savedAt: '2026-08-09T00:00:00.000Z' };
    apiMock.getGameDraft.mockResolvedValue(saved);
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    const resume = await screen.findByRole('button', { name: 'Resume' });
    let finishRead: (value: typeof saved) => void = () => {};
    apiMock.getGameDraft.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Add game' }));
    resume.focus();
    finishRead(saved);
    await screen.findByRole('dialog');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add game' })).toHaveFocus());
  });

  it('should keep the wizard closed when a superseded "Add game" draft read finishes late', async () => {
    const saved = { draft: sampleDraft, stepIndex: 0, savedAt: '2026-08-09T00:00:00.000Z' };
    apiMock.getGameDraft.mockResolvedValue(saved);
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    const resume = await screen.findByRole('button', { name: 'Resume' });
    let finishRead: (value: typeof saved) => void = () => {};
    apiMock.getGameDraft.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Add game' }));
    await user.click(resume);
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    await screen.findByRole('button', { name: 'Resume' });

    await act(async () => finishRead(saved));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('should move focus to "Add game" when a wizard opened from Resume closes', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 0, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    await screen.findByRole('dialog');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add game' })).toHaveFocus());
  });

  it('should hide the header "Add game" trigger while a resumed draft is open', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Resume' });

    await user.click(screen.getByRole('button', { name: 'Resume' }));

    await screen.findByText('Step 3 of 6: Networking');
    expect(screen.queryByRole('button', { name: 'Add game' })).not.toBeInTheDocument();
  });

  it('should clear the draft and hide the banner when Discard is clicked, without opening the wizard', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Discard' });

    await user.click(screen.getByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(apiMock.clearGameDraft).toHaveBeenCalled());
    expect(screen.queryByText(/Unfinished draft/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add a game server' })).not.toBeInTheDocument();
  });

  // @spec GAME-DRAFT-008
  it('should tell the operator and keep the banner when deleting the draft fails', async () => {
    apiMock.getGameDraft.mockResolvedValue({ draft: sampleDraft, stepIndex: 2, savedAt: '2026-08-09T00:00:00.000Z' });
    apiMock.clearGameDraft.mockRejectedValueOnce(new Error('disk full'));
    const user = userEvent.setup();
    renderPage(<GamesPage />, { initialEntries: ['/games'] });
    await screen.findByRole('button', { name: 'Discard' });

    await user.click(screen.getByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('disk full')));
    expect(screen.getByText(/Unfinished draft/i)).toBeInTheDocument();
  });
});
