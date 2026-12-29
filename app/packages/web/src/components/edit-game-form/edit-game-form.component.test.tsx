import { StrictMode, type ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, type RenderResult } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { EditGameForm } from './edit-game-form.component.js';
import type { RedactedGameServer } from '../../api.service.js';
import type { WizardDraftHealthCheck } from '../add-game-wizard/wizard-form.utils.js';

/**
 * Captures `NetworkingStep`'s `onHealthCheckChange` prop as it's passed on
 * each render, so the health-check-patch-batching test below can invoke it
 * directly (bypassing simulated DOM events, which each flush their own
 * render and can't reproduce two state updates landing in the same React
 * batch — see that test's own comment for why).
 */
let capturedOnHealthCheckChange: ((patch: Partial<WizardDraftHealthCheck>) => void) | null = null;
vi.mock('../add-game-wizard/networking-step.component.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../add-game-wizard/networking-step.component.js')>();
  return {
    ...actual,
    NetworkingStep: (props: Parameters<typeof actual.NetworkingStep>[0]) => {
      capturedOnHealthCheckChange = props.onHealthCheckChange;
      return <actual.NetworkingStep {...props} />;
    },
  };
});

/** Renders `<EditGameForm>` wrapped in a `MemoryRouter` — the "apply this change" hint links to `/iac`. */
function renderForm(ui: ReactElement): RenderResult {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

/**
 * Stub for the `@/api.service.js` module: `games()` backs the
 * other-declared-games fetch the form fires on mount (used for the
 * cross-game port checks), and `updateGame()` backs the "Save
 * changes" button. Both are reset to a "happy" default in `beforeEach` and
 * overridden per test.
 */
const apiMock = vi.hoisted(() => ({
  games: vi.fn(),
  updateGame: vi.fn(),
}));
vi.mock('../../api.service.js', () => ({ api: apiMock }));

/** A fully-populated declared game (redacted, as read back from the IPC boundary) used to prefill the form under test. */
function sampleGame(overrides: Partial<RedactedGameServer> = {}): RedactedGameServer {
  return {
    name: 'mygame',
    image: 'itzg/minecraft-server',
    cpu: 512,
    memory: 1024,
    ports: [{ container: 25565, protocol: 'tcp' }],
    volumes: [{ name: 'data', container_path: '/data' }],
    connect_message: 'Connect at {ip}:25565',
    environment: [{ name: 'EULA', value: 'true' }],
    https: false,
    file_seeds: [],
    ...overrides,
  };
}

/** The payload `draftToPayload`/`EditGameForm` produce for an unedited `sampleGame()`. */
function samplePayloadConfig() {
  return {
    image: 'itzg/minecraft-server',
    cpu: 512,
    memory: 1024,
    ports: [{ container: 25565, protocol: 'tcp' }],
    volumes: [{ name: 'data', container_path: '/data' }],
    connect_message: 'Connect at {ip}:25565',
    file_seeds: undefined,
    environment: [{ name: 'EULA', value: 'true' }],
    https: false,
  };
}

describe('EditGameForm', () => {
  beforeEach(() => {
    apiMock.games.mockResolvedValue({ games: [] });
    apiMock.updateGame.mockReset();
  });

  // @spec GAME-PORT-016
  it('should warn about another game keeping a shared port VPC-only, and still allow saving, after StrictMode double-invokes the mount effect', async () => {
    apiMock.games.mockResolvedValue({
      games: [
        {
          name: 'othergame',
          declared: true,
          deployed: false,
          config: sampleGame({ name: 'othergame', ports: [{ container: 25565, protocol: 'tcp', visibility: 'internal' }] }),
        },
      ],
    });

    renderForm(
      <StrictMode>
        <EditGameForm game={sampleGame()} />
      </StrictMode>,
    );

    expect(await screen.findByText(/VPC-only in "othergame"/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  // @spec GAME-PORT-018
  it.each(['IPC unavailable', ''])('should say that port visibility was not compared when loading the other games fails with "%s"', async (message) => {
    apiMock.games.mockRejectedValue(new Error(message));
    renderForm(<EditGameForm game={sampleGame()} />);

    expect(await screen.findByText(new RegExp(`Could not load the other games: ${message || 'unknown error'}\\..*visibility`))).toBeInTheDocument();
  });

  // @spec GAME-RES-005, GAME-ENV-004
  it('should prefill every field from the supplied GameServer config', async () => {
    renderForm(<EditGameForm game={sampleGame()} />);

    expect(await screen.findByLabelText('Name')).toHaveValue('mygame');
    expect(screen.getByLabelText('Image')).toHaveValue('itzg/minecraft-server');
    expect(screen.getByLabelText('Connect message')).toHaveValue('Connect at {ip}:25565');
    // cpu=512 is index 1 of getFargateCpuOptions(); memory=1024 is index 0 of getFargateMemoryOptions(512)
    expect(screen.getByLabelText(/CPU/i)).toHaveValue('1');
    expect(screen.getByLabelText(/Memory/i)).toHaveValue('0');
    expect(screen.getByLabelText('Container port')).toHaveValue(25565);
    expect(screen.getByLabelText('Protocol')).toHaveValue('tcp');
    expect(screen.getByLabelText('Volume name')).toHaveValue('data');
    expect(screen.getByLabelText('Container path')).toHaveValue('/data');
  });

  // @spec GAME-HOST-013
  it('should load an existing pinnedHostname with the switch on and the field filled', async () => {
    renderForm(<EditGameForm game={sampleGame({ pinnedHostname: 'my_foundry_host' })} />);

    expect(await screen.findByRole('switch', { name: 'Pin hostname' })).toBeChecked();
    expect(screen.getByLabelText('Hostname')).toHaveValue('my_foundry_host');
  });

  it('should leave the switch off and omit pinnedHostname from the saved payload for a game without it', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame()} />);

    expect(await screen.findByRole('switch', { name: 'Pin hostname' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(apiMock.updateGame).toHaveBeenCalled());
    expect('pinnedHostname' in apiMock.updateGame.mock.calls[0][0].config).toBe(false);
  });

  // @spec GAME-VALID-008
  it('should render the Name field as not editable', async () => {
    renderForm(<EditGameForm game={sampleGame()} />);

    expect(await screen.findByLabelText('Name')).toBeDisabled();
  });

  it('should allow saving a legacy, non-DNS-safe declared name (e.g. containing an underscore) without a client-side name error blocking Save', async () => {
    // Regression test: the current DNS-safe name pattern is create-only —
    // editing an already-declared game must never re-validate its
    // (immutable, read-only) name against that pattern. Before this fix,
    // `EditGameForm` ran the same `checkName()` the add wizard uses, so a
    // legacy HCL-era name containing an underscore would permanently
    // disable Save for that game with no way to fix it (the name field is
    // read-only, so the operator couldn't even correct the "invalid" name).
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame({ name: 'My_Legacy_Server' })} />);

    const imageField = await screen.findByLabelText('Image');
    await userEvent.clear(imageField);
    await userEvent.type(imageField, 'itzg/minecraft-server-2');

    const saveButton = screen.getByRole('button', { name: 'Save changes' });
    expect(saveButton).toBeEnabled();

    await userEvent.click(saveButton);

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({
        name: 'My_Legacy_Server',
        config: { ...samplePayloadConfig(), image: 'itzg/minecraft-server-2' },
      }),
    );
  });

  // @spec IAC-RUN-PLAN-010
  it('should show a hint linking to the Infrastructure page to apply the change', async () => {
    renderForm(<EditGameForm game={sampleGame()} />);

    expect(await screen.findByRole('link', { name: 'Infrastructure' })).toHaveAttribute('href', '/iac');
  });

  it('should call api.updateGame with the updated payload after a field edit and Save', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame()} />);

    const imageField = await screen.findByLabelText('Image');
    await userEvent.clear(imageField);
    await userEvent.type(imageField, 'itzg/minecraft-server-2');

    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({
        name: 'mygame',
        config: { ...samplePayloadConfig(), image: 'itzg/minecraft-server-2' },
      }),
    );
  });

  it('should not call api.updateGame for an unedited, valid draft other than the Save click itself', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame()} />);

    await screen.findByLabelText('Image');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({ name: 'mygame', config: samplePayloadConfig() }),
    );
  });

  it('should apply two health-check patches dispatched in the same React batch without dropping either', async () => {
    capturedOnHealthCheckChange = null;
    renderForm(<EditGameForm game={sampleGame()} />);

    await userEvent.click(await screen.findByLabelText('Enable authoritative health check'));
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

  // @spec GAME-ENV-005
  it('should call api.updateGame with an added environment variable after editing and Save', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame({ environment: [] })} />);

    await screen.findByLabelText('Image');
    await userEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    await userEvent.type(screen.getByLabelText('Variable name'), 'DIFFICULTY');
    await userEvent.type(screen.getByLabelText('Value'), 'hard');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({
        name: 'mygame',
        config: { ...samplePayloadConfig(), environment: [{ name: 'DIFFICULTY', value: 'hard' }] },
      }),
    );
  });

  // @spec GAME-ENV-005
  it('should call api.updateGame with environment variables removed after Save', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame()} />);

    await screen.findByLabelText('Image');
    await userEvent.click(screen.getByRole('button', { name: 'Remove environment variable 1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({
        name: 'mygame',
        config: { ...samplePayloadConfig(), environment: undefined },
      }),
    );
  });

  // @spec GAME-PORT-008
  it('should persist a port visibility change to "internal" on submit', async () => {
    apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
    renderForm(<EditGameForm game={sampleGame({ ports: [{ container: 8212, protocol: 'tcp' }] })} />);

    await screen.findByLabelText('Image');
    await userEvent.selectOptions(screen.getByLabelText('Visibility'), 'internal');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(apiMock.updateGame).toHaveBeenCalledWith({
        name: 'mygame',
        config: {
          ...samplePayloadConfig(),
          ports: [{ container: 8212, protocol: 'tcp', visibility: 'internal' }],
        },
      }),
    );
  });

  it('should render an inline error and keep the edited draft on a server validation failure', async () => {
    apiMock.updateGame.mockResolvedValue({
      ok: false,
      code: 'validation',
      issues: [{ path: 'image', message: 'Image is required.' }],
    });
    renderForm(<EditGameForm game={sampleGame()} />);

    const imageField = await screen.findByLabelText('Image');
    await userEvent.clear(imageField);
    await userEvent.type(imageField, 'edited/image');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await screen.findByText('Image is required.');
    expect(screen.getByLabelText('Image')).toHaveValue('edited/image');
  });

  it('should render an inline alert and keep the edited draft on a server conflict failure', async () => {
    apiMock.updateGame.mockResolvedValue({
      ok: false,
      code: 'conflict',
      message: 'deployment config changed since this draft was loaded.',
    });
    renderForm(<EditGameForm game={sampleGame()} />);

    const imageField = await screen.findByLabelText('Image');
    await userEvent.clear(imageField);
    await userEvent.type(imageField, 'edited/image');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('deployment config changed since this draft was loaded.');
    expect(screen.getByLabelText('Image')).toHaveValue('edited/image');
  });

  it('should call onSaved with the write result on a successful save', async () => {
    const onSaved = vi.fn();
    const result = { ok: true as const, games: [] };
    apiMock.updateGame.mockResolvedValue(result);
    renderForm(<EditGameForm game={sampleGame()} onSaved={onSaved} />);

    await screen.findByLabelText('Image');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(result));
  });

  describe('https field', () => {
    // @spec GAME-HTTPS-001
    it('should render the HTTPS control enabled for a game declared with https: true', async () => {
      renderForm(<EditGameForm game={sampleGame({ https: true })} />);

      expect(await screen.findByLabelText('Enable HTTPS (Caddy sidecar)')).toBeChecked();
    });

    it('should render the HTTPS control disabled for a game declared with https: false', async () => {
      renderForm(<EditGameForm game={sampleGame({ https: false })} />);

      expect(await screen.findByLabelText('Enable HTTPS (Caddy sidecar)')).not.toBeChecked();
    });

    // @spec GAME-HTTPS-002
    it('should send https: false rather than carrying the previous true forward when the control is disabled and saved', async () => {
      apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
      renderForm(<EditGameForm game={sampleGame({ https: true })} />);

      await userEvent.click(await screen.findByLabelText('Enable HTTPS (Caddy sidecar)'));
      await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() =>
        expect(apiMock.updateGame).toHaveBeenCalledWith({
          name: 'mygame',
          config: { ...samplePayloadConfig(), https: false },
        }),
      );
    });

    // @spec GAME-HTTPS-002
    it('should still send https: true when only an unrelated field (image) is edited on an https: true game', async () => {
      apiMock.updateGame.mockResolvedValue({ ok: true, games: [] });
      renderForm(<EditGameForm game={sampleGame({ https: true, webPort: 30000 })} />);

      const imageField = await screen.findByLabelText('Image');
      await userEvent.clear(imageField);
      await userEvent.type(imageField, 'itzg/minecraft-server-2');
      await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() =>
        expect(apiMock.updateGame).toHaveBeenCalledWith({
          name: 'mygame',
          config: { ...samplePayloadConfig(), image: 'itzg/minecraft-server-2', https: true, webPort: 30000 },
        }),
      );
    });
  });
  describe('https web port', () => {
    it('should prefill the web-port field from the declared game and keep it out of the additional ports', async () => {
      renderForm(<EditGameForm game={sampleGame({ https: true, webPort: 30000, ports: [] })} />);

      expect(await screen.findByLabelText('Web port')).toHaveValue(30000);
      expect(screen.getByText('No additional ports.')).toBeInTheDocument();
    });

    // @spec GAME-HTTPS-013
    it('should block saving when the web port is cleared and unblock it once re-entered', async () => {
      renderForm(<EditGameForm game={sampleGame({ https: true, webPort: 30000 })} />);

      const field = await screen.findByLabelText('Web port');
      await userEvent.clear(field);
      expect(await screen.findByText(/must declare webPort/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

      await userEvent.type(field, '30000');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled());
    });

    it('should not render the web-port field for a non-https game', async () => {
      renderForm(<EditGameForm game={sampleGame()} />);

      await screen.findByLabelText('Image');
      expect(screen.queryByLabelText('Web port')).not.toBeInTheDocument();
    });
  });
});
