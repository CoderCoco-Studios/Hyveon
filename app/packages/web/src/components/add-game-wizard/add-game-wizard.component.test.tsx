import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AddGameWizard } from './add-game-wizard.component.js';
import { getFargateCpuOptions, getFargateMemoryOptions } from '@hyveon/shared/gameServerValidator';
import { makeScan } from '../folder-upload/folder-upload.test-utils.js';
import { createEmptyWizardDraft, type WizardDraftHealthCheck } from './wizard-form.utils.js';

/**
 * Captures `NetworkingStep`'s `onHealthCheckChange` prop as it's passed on
 * each render, so the health-check-patch-batching test below can invoke it
 * directly (bypassing simulated DOM events, which each flush their own
 * render and can't reproduce two state updates landing in the same React
 * batch — see that test's own comment for why).
 */
let capturedOnHealthCheckChange: ((patch: Partial<WizardDraftHealthCheck>) => void) | null = null;
vi.mock('./networking-step.component.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./networking-step.component.js')>();
  return {
    ...actual,
    NetworkingStep: (props: Parameters<typeof actual.NetworkingStep>[0]) => {
      capturedOnHealthCheckChange = props.onHealthCheckChange;
      return <actual.NetworkingStep {...props} />;
    },
  };
});

/**
 * Stub for the `@/api.service.js` module: `games()` backs the existing-games
 * fetch the wizard fires whenever it opens (used for client-side collision
 * checks), and `createGame()` backs the Review step's Submit button. Both
 * are reset to a "happy" default in `beforeEach` and overridden per test.
 */
const apiMock = vi.hoisted(() => ({
  games: vi.fn(),
  createGame: vi.fn(),
  getGameDraft: vi.fn(),
  saveGameDraft: vi.fn(),
  updateGameDraftStepIndex: vi.fn(),
  clearGameDraft: vi.fn(),
  folderPick: vi.fn(),
  folderGetSelection: vi.fn(),
  folderRescan: vi.fn(),
  folderSetSelection: vi.fn(),
  folderClearSelection: vi.fn(),
}));
vi.mock('../../api.service.js', () => ({ api: apiMock }));

/** Stub for `sonner`'s `toast`, so success/failure toasts can be asserted without a real toaster mounted. */
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

/**
 * Stub for `react-router-dom`'s `useNavigate` — the wizard only ever calls
 * this one hook from the module, so a full mock (no real `MemoryRouter`
 * needed) keeps the test setup minimal.
 */
const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', () => ({ useNavigate: () => navigateMock }));

/**
 * Resets every mock shared across this file's `describe` blocks to its
 * "happy" default — called from each block's own `beforeEach` so no test can
 * see a call/resolution left over from a previous one.
 */
function resetApiMocks() {
  apiMock.games.mockResolvedValue({ games: [] });
  apiMock.createGame.mockReset();
  apiMock.getGameDraft.mockResolvedValue(null);
  apiMock.saveGameDraft.mockClear();
  apiMock.updateGameDraftStepIndex.mockClear();
  apiMock.clearGameDraft.mockClear();
  apiMock.folderPick.mockReset();
  apiMock.folderGetSelection.mockResolvedValue(null);
  apiMock.folderRescan.mockResolvedValue(null);
  apiMock.folderSetSelection.mockReset().mockResolvedValue({ saved: true });
  apiMock.folderClearSelection.mockReset().mockResolvedValue({ cleared: true });
  navigateMock.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
}

/** Mounts the wizard, which opens at once, and waits for the first step to render. */
async function openWizard() {
  render(<AddGameWizard />);
  await screen.findByRole('heading', { name: 'Add a game server' });
}

/** Fills the Identity step's required fields (`name`, `image`) with valid values. */
async function fillIdentityStep(name = 'mygame', image = 'some/image') {
  await userEvent.type(screen.getByLabelText('Name'), name);
  await userEvent.type(screen.getByLabelText('Image'), image);
}

/** Clicks the dialog footer's "Next" button. */
async function goNext() {
  await userEvent.click(screen.getByRole('button', { name: 'Next' }));
}

/**
 * Selects a valid Fargate cpu/memory pairing on the Resources step. Both
 * sliders render index 0 while unset, and 256/512 (the 0.25 vCPU tier's
 * lowest memory option) are index 0 of their respective option lists, so a
 * plain `change` event would be a same-value no-op against the unset
 * fallback — `pointerUp` exercises the commit-on-interaction handler
 * instead, matching how a real drag landing on the fallback position
 * behaves.
 */
function fillResourcesStep() {
  const cpuOptions = getFargateCpuOptions();
  fireEvent.pointerUp(screen.getByLabelText('vCPU'), { target: { value: String(cpuOptions.indexOf(256)) } });
  const memoryOptions = getFargateMemoryOptions(256);
  fireEvent.pointerUp(screen.getByLabelText('Memory'), { target: { value: String(memoryOptions.indexOf(512)) } });
}

/** The Storage step seeds a default `data` → `/data` volume, so the happy path only needs to confirm it is present. */
async function fillStorageStep() {
  expect(screen.getByLabelText('Volume name')).toHaveValue('data');
  expect(screen.getByLabelText('Container path')).toHaveValue('/data');
}

/**
 * Drives the wizard from a freshly-opened dialog through every step up to
 * (and including landing on) Review, filling in the minimum set of fields
 * needed to pass client-side validation at each step. Leaves the dialog
 * open on the Review step, ready for the caller to click Submit.
 */
async function fillHappyPathToReview() {
  await fillIdentityStep();
  await goNext(); // -> resources
  fillResourcesStep();
  await goNext(); // -> networking (no ports required)
  await goNext(); // -> storage
  await fillStorageStep();
  await goNext(); // -> environment (no rows required)
  await goNext(); // -> review
  await screen.findByText('Step 6 of 6: Review');
}

// @spec GAME-WIZ-002
describe('AddGameWizard — blocked-advance validation', () => {
  beforeEach(resetApiMocks);

  // @spec GAME-VALID-009
  it('should disable Next on the Identity step while name and image are blank', async () => {
    await openWizard();

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('should enable Next on the Identity step once name and image are filled in', async () => {
    await openWizard();

    await fillIdentityStep();

    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled();
  });

  // @spec GAME-VALID-007
  it('should keep Next disabled when the name does not match the required identifier pattern', async () => {
    await openWizard();

    await fillIdentityStep('1nvalid name', 'some/image');

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});

describe('AddGameWizard — step body scroll reset', () => {
  beforeEach(resetApiMocks);

  it('should reset the step body scroll position when advancing to the next step', async () => {
    await openWizard();
    await fillIdentityStep();

    const stepBody = screen.getByText('Name').closest('div.overflow-y-auto');
    expect(stepBody).not.toBeNull();
    if (stepBody) stepBody.scrollTop = 200;

    await goNext();

    await screen.findByText('Step 2 of 6: Resources');
    expect(stepBody?.scrollTop).toBe(0);
  });
});

describe('AddGameWizard — submit success path', () => {
  beforeEach(resetApiMocks);

  // @spec GAME-WIZ-006
  it('should show a success toast telling the operator to plan/apply, redirect to the new game page, and close the dialog', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith('mygame created', {
        description: 'Run plan and apply on the Infrastructure page to deploy it.',
      }),
    );
    expect(navigateMock).toHaveBeenCalledWith('/games/mygame');
    expect(screen.queryByRole('heading', { name: 'Add a game server' })).not.toBeInTheDocument();
  });
});

describe('AddGameWizard — https web port', () => {
  beforeEach(resetApiMocks);

  /** Advances from a fresh dialog to the Networking step. */
  async function goToNetworking() {
    await openWizard();
    await fillIdentityStep();
    await goNext(); // -> resources
    fillResourcesStep();
    await goNext(); // -> networking
  }

  // @spec GAME-HTTPS-013
  it('should block Next until a web port is entered once HTTPS is enabled, then submit it as webPort', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await goToNetworking();

    await userEvent.click(screen.getByLabelText('Enable HTTPS (Caddy sidecar)'));
    expect(await screen.findByText(/must declare webPort/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

    await userEvent.type(screen.getByLabelText('Web port'), '30000');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();

    await goNext(); // -> storage
    await fillStorageStep();
    await goNext(); // -> environment
    await goNext(); // -> review
    await screen.findByText('Step 6 of 6: Review');
    expect(screen.getByText('Web port')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() =>
      expect(apiMock.createGame).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ https: true, webPort: 30000, ports: [] }) }),
      ),
    );
  });

  // @spec GAME-HTTPS-012
  it('should omit webPort from the payload when HTTPS is switched back off', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await goToNetworking();

    await userEvent.click(screen.getByLabelText('Enable HTTPS (Caddy sidecar)'));
    await userEvent.type(screen.getByLabelText('Web port'), '30000');
    await userEvent.click(screen.getByLabelText('Enable HTTPS (Caddy sidecar)'));
    expect(screen.queryByLabelText('Web port')).not.toBeInTheDocument();

    await goNext(); // -> storage
    await fillStorageStep();
    await goNext(); // -> environment
    await goNext(); // -> review
    await screen.findByText('Step 6 of 6: Review');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(apiMock.createGame).toHaveBeenCalled());
    expect(apiMock.createGame.mock.calls[0][0].config).not.toHaveProperty('webPort');
  });
});

describe('AddGameWizard — seed from folder', () => {
  beforeEach(resetApiMocks);

  /** Walks to the Storage step with a volume filled in and a folder picked. */
  async function pickFolderOnStorageStep() {
    apiMock.folderPick.mockResolvedValue(makeScan());
    await openWizard();
    await fillIdentityStep();
    await goNext();
    fillResourcesStep();
    await goNext();
    await goNext();
    await fillStorageStep();
    await userEvent.click(screen.getByRole('button', { name: 'Choose folder' }));
    await screen.findByLabelText('Destination in container');
  }

  // @spec HELPER-SAFE-005
  it('should show the folder section beside, not instead of, the inline file seeds', async () => {
    await openWizard();
    await fillIdentityStep();
    await goNext();
    fillResourcesStep();
    await goNext();
    await goNext();
    expect(screen.getByRole('heading', { name: 'File seeds' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Seed from folder' })).toBeInTheDocument();
  });

  it('should keep the picked folder when stepping away from Storage and back', async () => {
    await pickFolderOnStorageStep();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Include Data' }));
    await goNext();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByLabelText('Destination in container')).toHaveValue('/data');
    expect(screen.getByRole('checkbox', { name: 'Include Config' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Include Data' })).not.toBeChecked();
  });

  it('should persist the selection under the final name on submit and point the toast at the upload', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await pickFolderOnStorageStep();
    await goNext();
    await goNext();
    await screen.findByText('Step 6 of 6: Review');
    apiMock.folderSetSelection.mockClear();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
    expect(apiMock.folderSetSelection).toHaveBeenCalledWith({
      game: 'mygame',
      scanId: 'scan-1',
      include: ['Config', 'Data'],
      destination: '/data',
    });
    expect(toastMock.success).toHaveBeenCalledWith('mygame created', {
      description: expect.stringContaining('upload your folder from the game page'),
    });
  });

  it('should clear the persisted folder selection when the wizard is cancelled', async () => {
    await pickFolderOnStorageStep();
    expect(apiMock.folderSetSelection).toHaveBeenCalledWith(expect.objectContaining({ game: 'mygame' }));

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(apiMock.folderClearSelection).toHaveBeenCalledWith('mygame'));
    expect(screen.queryByRole('heading', { name: 'Add a game server' })).not.toBeInTheDocument();
  });

  it('should keep the persisted folder selection when the game is created', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await pickFolderOnStorageStep();
    await goNext();
    await goNext();
    await screen.findByText('Step 6 of 6: Review');

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/games/mygame'));
    expect(apiMock.folderClearSelection).not.toHaveBeenCalled();
  });

  it('should not persist a selection when no folder was picked', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await openWizard();
    await fillHappyPathToReview();
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/games/mygame'));
    expect(apiMock.folderSetSelection).not.toHaveBeenCalled();
  });
});

// @spec GAME-WIZ-004
describe('AddGameWizard — submit failure paths', () => {
  beforeEach(resetApiMocks);

  it('should leave the dialog open, jump to the offending step, and highlight the field on a validation failure', async () => {
    apiMock.createGame.mockResolvedValue({
      ok: false,
      code: 'validation',
      issues: [{ path: 'name', message: 'A game named "mygame" already exists.' }],
    });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await screen.findByText('Step 1 of 6: Identity');
    expect(screen.getByText('A game named "mygame" already exists.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add a game server' })).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  // @spec GAME-WIZ-005
  it('should jump to the earliest affected step and list every affected step when issues span several steps', async () => {
    apiMock.createGame.mockResolvedValue({
      ok: false,
      code: 'validation',
      issues: [
        { path: 'ports[0]', message: 'Port 25565/tcp is the webPort of game "valheim".' },
        { path: 'name', message: 'A game named "mygame" already exists.' },
      ],
    });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await screen.findByText('Step 1 of 6: Identity');
    expect(await screen.findByText(/Fix the highlighted fields on these steps: .*Identity.*Networking/)).toBeInTheDocument();
  });

  // @spec GAME-IPC-007, GAME-PORT-018
  it('should tell the operator the existing games could not be loaded instead of silently checking against none', async () => {
    apiMock.games.mockRejectedValue(new Error('IPC unavailable'));
    await openWizard();

    expect(await screen.findByText(/Could not load the existing games.*IPC unavailable.*visibility/)).toBeInTheDocument();
  });

  it('should leave the dialog open on the Review step and surface the server message on a conflict/error failure', async () => {
    apiMock.createGame.mockResolvedValue({
      ok: false,
      code: 'conflict',
      message: 'deployment config changed since this draft was loaded.',
    });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('deployment config changed since this draft was loaded.');
    expect(screen.getByText('Step 6 of 6: Review')).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });
});

describe('AddGameWizard — draft autosave', () => {
  beforeEach(() => {
    resetApiMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // @spec GAME-DRAFT-002
  it('should not autosave while the draft is still empty', async () => {
    await openWizard();

    await vi.advanceTimersByTimeAsync(1100);

    expect(apiMock.saveGameDraft).not.toHaveBeenCalled();
  });

  // @spec GAME-DRAFT-001
  it('should autosave the draft and step index after edits settle for about 1 second', async () => {
    await openWizard();
    await fillIdentityStep();

    await vi.advanceTimersByTimeAsync(1100);

    expect(apiMock.saveGameDraft).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'mygame', image: 'some/image' }),
      0,
    );
  });

  it('should flush a pending save when the component unmounts without the dialog being closed first', async () => {
    const { unmount } = render(<AddGameWizard />);
    await screen.findByRole('heading', { name: 'Add a game server' });
    await fillIdentityStep();

    unmount();

    expect(apiMock.saveGameDraft).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'mygame', image: 'some/image' }),
      0,
    );
  });

  // @spec GAME-DRAFT-003
  it('should not autosave while the wizard is submitting', async () => {
    apiMock.createGame.mockImplementation(() => new Promise(() => {})); // never resolves
    await openWizard();
    await fillHappyPathToReview();
    apiMock.saveGameDraft.mockClear();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await vi.advanceTimersByTimeAsync(1100);

    expect(apiMock.saveGameDraft).not.toHaveBeenCalled();
  });

  // @spec GAME-DRAFT-004
  it('should flush a pending save immediately when the dialog closes', async () => {
    await openWizard();
    await fillIdentityStep();

    await userEvent.keyboard('{Escape}');

    expect(apiMock.saveGameDraft).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'mygame', image: 'some/image' }),
      0,
    );
  });

  // @spec GAME-DRAFT-009
  it('should clear the saved draft on successful submit and not save it again while closing', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/games/mygame'));
    expect(apiMock.clearGameDraft).toHaveBeenCalledOnce();
    const [cleared] = apiMock.clearGameDraft.mock.invocationCallOrder;
    expect(apiMock.saveGameDraft.mock.invocationCallOrder.filter((order) => order > cleared!)).toEqual([]);
  });

  // @spec GAME-DRAFT-013
  it('should still close the wizard after a successful submit when clearing the draft fails', async () => {
    apiMock.createGame.mockResolvedValue({ ok: true, games: [] });
    apiMock.clearGameDraft.mockRejectedValueOnce(new Error('locked'));
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Submit' })).not.toBeInTheDocument());
  });

  it('should not clear the saved draft on a failed submit', async () => {
    apiMock.createGame.mockResolvedValue({ ok: false, code: 'error', message: 'boom' });
    await openWizard();
    await fillHappyPathToReview();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await screen.findByRole('alert');
    expect(apiMock.clearGameDraft).not.toHaveBeenCalled();
  });
});

describe('AddGameWizard — health-check patch batching', () => {
  beforeEach(() => {
    resetApiMocks();
    capturedOnHealthCheckChange = null;
  });

  it('should apply two health-check patches dispatched in the same React batch without dropping either', async () => {
    await openWizard();
    await fillIdentityStep();
    await goNext(); // -> resources
    fillResourcesStep();
    await goNext(); // -> networking

    await userEvent.click(screen.getByLabelText('Enable authoritative health check'));
    const methodSelect = await screen.findByLabelText('Method');
    const pathInput = screen.getByLabelText('Request path');
    expect(capturedOnHealthCheckChange).not.toBeNull();

    // Calling the captured `onHealthCheckChange` prop directly (rather than
    // two separate `fireEvent` dispatches, which each flush their own render)
    // puts both patches in the same React batch — regression test for a
    // stale-closure bug where the second patch was built from the
    // render-scoped `draft.healthCheck` instead of the latest state,
    // silently discarding the first patch.
    act(() => {
      capturedOnHealthCheckChange!({ method: 'POST' });
      capturedOnHealthCheckChange!({ path: '/healthz' });
    });

    expect(methodSelect).toHaveValue('POST');
    expect(pathInput).toHaveValue('/healthz');
  });
});

describe('AddGameWizard — resuming from a saved draft', () => {
  beforeEach(resetApiMocks);

  // @spec GAME-DRAFT-007
  it('should open pre-populated with an initialDraft and initialStepIndex', async () => {
    render(
      <AddGameWizard
        initialDraft={{
          ...createEmptyWizardDraft(),
          name: 'resumed', image: 'some/image', cpu: 256, memory: 512,
        }}
        initialStepIndex={1}
      />,
    );

    await screen.findByText('Step 2 of 6: Resources');
    expect(screen.getByText('0.25 vCPU', { selector: 'p' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByText('Step 1 of 6: Identity');
    expect(screen.getByLabelText('Name')).toHaveValue('resumed');
    expect(screen.getByLabelText('Image')).toHaveValue('some/image');
  });

  // @spec GAME-DRAFT-012
  it('should persist the new step index via updateGameDraftStepIndex after navigating steps, without re-saving the (redacted) draft', async () => {
    // Regression test: `AddGameWizard`'s in-memory `initialDraft` here stands
    // in for what `api.getGameDraft()` actually returns on resume —
    // `environment[].value`/`file_seeds[].content` already blanked out by
    // `GameWizardDraftService.get()`'s redaction. Step-only navigation must
    // never re-send this blanked copy through `saveGameDraft`, or it would
    // permanently overwrite the real, unredacted values still on disk.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <AddGameWizard
          initialDraft={{
            ...createEmptyWizardDraft(),
            name: 'resumed', image: 'some/image', cpu: 256, memory: 512,
            environment: [{ name: 'DB_PASSWORD', value: '' }],
          }}
          initialStepIndex={0}
        />,
      );
      await screen.findByText('Step 1 of 6: Identity');

      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('Step 2 of 6: Resources');
      await vi.advanceTimersByTimeAsync(1100);

      expect(apiMock.updateGameDraftStepIndex).toHaveBeenCalledWith(1);
      expect(apiMock.saveGameDraft).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should fall back to the full saveGameDraft once the operator actually edits a field on a resumed draft', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <AddGameWizard
          initialDraft={{
            ...createEmptyWizardDraft(),
            name: 'resumed', image: 'some/image', cpu: 256, memory: 512,
          }}
          initialStepIndex={0}
        />,
      );
      await screen.findByText('Step 1 of 6: Identity');

      await userEvent.type(screen.getByLabelText('Name'), '-2');
      await vi.advanceTimersByTimeAsync(1100);

      expect(apiMock.saveGameDraft).toHaveBeenCalledWith(expect.objectContaining({ name: 'resumed-2' }), 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should call onClose after the dialog closes', async () => {
    const onClose = vi.fn();
    render(
      <AddGameWizard
        initialDraft={{
          ...createEmptyWizardDraft(),
          name: 'resumed', image: 'some/image', cpu: 256, memory: 512,
        }}
        initialStepIndex={0}
        onClose={onClose}
      />,
    );
    await screen.findByRole('heading', { name: 'Add a game server' });

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
