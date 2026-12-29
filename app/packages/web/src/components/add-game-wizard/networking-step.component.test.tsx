import { describe, it, expect, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NetworkingStep } from './networking-step.component.js';
import { createEmptyWizardDraft, type WizardDraftPort } from './wizard-form.utils.js';

/** Two-row port fixture used across most cases below. */
function makePorts(): WizardDraftPort[] {
  return [
    { container: 25565, protocol: 'tcp', visibility: 'public' },
    { container: 25566, protocol: 'udp', visibility: 'public' },
  ];
}

/** Disabled health-check draft shared by every case below that isn't specifically testing the health-check block. */
const DISABLED_HEALTH_CHECK = createEmptyWizardDraft().healthCheck;

describe('NetworkingStep', () => {
  it('should render "No ports configured yet" when the ports array is empty', () => {
    render(<NetworkingStep ports={[]} issues={[]} onChange={vi.fn()} https={false} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()} />);

    expect(screen.getByText('No ports configured yet.')).toBeInTheDocument();
  });

  // @spec GAME-PORT-016, GAME-PORT-017
  it('should show a visibility warning on its own row and describe the visibility select with it, without marking the row invalid', () => {
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        warnings={[{ path: 'ports[1]', message: 'Port 25566/udp is VPC-only in "ark".' }]}
        onChange={vi.fn()}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const row = within(screen.getByTestId('port-row-1'));
    expect(row.getByRole('status')).toHaveTextContent('Port 25566/udp is VPC-only in "ark".');
    expect(row.getByLabelText('Visibility')).toHaveAccessibleDescription(/VPC-only in "ark"/);
    expect(row.getByLabelText('Container port')).toHaveAttribute('aria-invalid', 'false');
    expect(within(screen.getByTestId('port-row-0')).queryByRole('status')).not.toBeInTheDocument();
  });

  it('should append a blank row when "Add port" is clicked', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        onChange={onChange}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Add port' }));

    expect(onChange).toHaveBeenCalledWith([
      { container: 25565, protocol: 'tcp', visibility: 'public' },
      { container: 25566, protocol: 'udp', visibility: 'public' },
      { container: null, protocol: 'tcp', visibility: 'public' },
    ]);
  });

  it('should remove the corresponding row when its "Remove" button is clicked', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        onChange={onChange}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const removeButtons = screen.getAllByRole('button', { name: /Remove port/ });
    await user.click(removeButtons[0]);

    expect(onChange).toHaveBeenCalledWith([{ container: 25566, protocol: 'udp', visibility: 'public' }]);
  });

  it('should update the container port for the edited row when its number input changes', () => {
    const onChange = vi.fn();
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        onChange={onChange}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const containerInput = screen.getByLabelText('Container port', {
      selector: '#port-container-1',
    });
    fireEvent.change(containerInput, { target: { value: '9000' } });

    expect(onChange).toHaveBeenCalledWith([
      { container: 25565, protocol: 'tcp', visibility: 'public' },
      { container: 9000, protocol: 'udp', visibility: 'public' },
    ]);
  });

  it('should update the protocol for the edited row when its select changes', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        onChange={onChange}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const protocolSelect = screen.getByLabelText('Protocol', { selector: '#port-protocol-0' });
    await user.selectOptions(protocolSelect, 'udp');

    expect(onChange).toHaveBeenCalledWith([
      { container: 25565, protocol: 'udp', visibility: 'public' },
      { container: 25566, protocol: 'udp', visibility: 'public' },
    ]);
  });

  // @spec GAME-PORT-008
  it('should update the visibility for the edited row when its select changes to "internal"', () => {
    const onChange = vi.fn();
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[]}
        onChange={onChange}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Visibility', { selector: '#port-visibility-0' }), {
      target: { value: 'internal' },
    });

    expect(onChange).toHaveBeenCalledWith([
      { container: 25565, protocol: 'tcp', visibility: 'internal' },
      { container: 25566, protocol: 'udp', visibility: 'public' },
    ]);
  });

  it('should highlight only the second row when the error path is ports[1]', () => {
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[{ path: 'ports[1]', message: 'Port 25566/udp collides with ports[0].' }]}
        onChange={vi.fn()}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const firstRow = screen.getByTestId('port-row-0');
    const secondRow = screen.getByTestId('port-row-1');

    expect(firstRow.className).not.toContain('border-[var(--color-red)]');
    expect(secondRow.className).toContain('border-[var(--color-red)]');
    expect(screen.getByRole('alert')).toHaveTextContent('Port 25566/udp collides with ports[0].');
  });

  it('should highlight the row and surface the message when the error path is a field-level ports[N].field', () => {
    render(
      <NetworkingStep
        ports={makePorts()}
        issues={[{ path: 'ports[0].container', message: 'Expected number, received null' }]}
        onChange={vi.fn()}
        https={false}
        onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
      />,
    );

    const firstRow = screen.getByTestId('port-row-0');
    const secondRow = screen.getByTestId('port-row-1');

    expect(firstRow.className).toContain('border-[var(--color-red)]');
    expect(secondRow.className).not.toContain('border-[var(--color-red)]');
    expect(screen.getByRole('alert')).toHaveTextContent('Expected number, received null');
  });

  // @spec GAME-HTTPS-001
  describe('HTTPS toggle', () => {
    it('should render unchecked and without a callout by default', () => {
      render(<NetworkingStep ports={makePorts()} issues={[]} onChange={vi.fn()} https={false} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()} />);

      expect(screen.getByLabelText('Enable HTTPS (Caddy sidecar)')).not.toBeChecked();
      expect(screen.queryByText(/opens ports 443 and 80/)).not.toBeInTheDocument();
    });

    it('should fire onHttpsChange with true when the toggle is checked', async () => {
      const user = userEvent.setup();
      const onHttpsChange = vi.fn();
      render(
        <NetworkingStep
          ports={makePorts()}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={onHttpsChange} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
        />,
      );

      await user.click(screen.getByLabelText('Enable HTTPS (Caddy sidecar)'));

      expect(onHttpsChange).toHaveBeenCalledWith(true);
    });

    it('should fire onHttpsChange with false when an enabled toggle is unchecked', async () => {
      const user = userEvent.setup();
      const onHttpsChange = vi.fn();
      render(
        <NetworkingStep
          ports={makePorts()}
          issues={[]}
          onChange={vi.fn()}
          https={true}
          onHttpsChange={onHttpsChange} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()}
        />,
      );

      await user.click(screen.getByLabelText('Enable HTTPS (Caddy sidecar)'));

      expect(onHttpsChange).toHaveBeenCalledWith(false);
    });

    // @spec GAME-HTTPS-014
    it('should render the warning callout, describing all three consequences, only when enabled', () => {
      render(
        <NetworkingStep ports={makePorts()} issues={[]} onChange={vi.fn()} https={true} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()} />,
      );

      const callout = screen.getByText(/opens ports 443 and 80/);
      expect(callout).toHaveTextContent('opens ports 443 and 80 to the internet for the whole stack');
      expect(callout).toHaveTextContent('web port is not directly reachable');
      expect(callout).toHaveTextContent('Additional ports follow their own visibility');
      expect(callout).not.toHaveTextContent('raw container port');
      expect(callout).toHaveTextContent("Let's Encrypt (ACME) issuance");
    });

    it('should reference the callout via aria-describedby on the toggle while it is shown', () => {
      render(
        <NetworkingStep ports={makePorts()} issues={[]} onChange={vi.fn()} https={true} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
        healthCheck={DISABLED_HEALTH_CHECK}
        onHealthCheckChange={vi.fn()} />,
      );

      const toggle = screen.getByLabelText('Enable HTTPS (Caddy sidecar)');
      expect(toggle).toHaveAttribute('aria-describedby', expect.stringContaining('https-callout'));
    });
  });

  describe('web port field', () => {
    const renderStep = (overrides: Partial<ComponentProps<typeof NetworkingStep>> = {}) =>
      render(
        <NetworkingStep
          ports={[]}
          issues={[]}
          onChange={vi.fn()}
          https={true}
          onHttpsChange={vi.fn()}
          webPort={null}
          onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()}
          {...overrides}
        />,
      );

    // @spec GAME-HTTPS-011
    it('should render a labeled web-port field stating Caddy serves it on 443 when https is on', () => {
      renderStep();

      expect(screen.getByLabelText('Web port')).toBeInTheDocument();
      expect(screen.getByText(/Caddy serves it publicly on 443/)).toBeInTheDocument();
      expect(screen.getByText(/for example 30000/)).toBeInTheDocument();
    });

    // @spec GAME-HTTPS-012
    it('should not render the web-port field or the additional-ports heading when https is off', () => {
      renderStep({ https: false });

      expect(screen.queryByLabelText('Web port')).not.toBeInTheDocument();
      expect(screen.queryByText('Additional ports (optional)')).not.toBeInTheDocument();
    });

    it('should label the port list as optional additional ports and allow it to be empty when https is on', () => {
      renderStep();

      expect(screen.getByText('Additional ports (optional)')).toBeInTheDocument();
      expect(screen.getByText('No additional ports.')).toBeInTheDocument();
    });

    it('should fire onWebPortChange with the number typed, and null when cleared', () => {
      const onWebPortChange = vi.fn();
      renderStep({ onWebPortChange, webPort: 30000 });

      const field = screen.getByLabelText('Web port');
      expect(field).toHaveValue(30000);
      fireEvent.change(field, { target: { value: '8080' } });
      fireEvent.change(field, { target: { value: '' } });

      expect(onWebPortChange).toHaveBeenNthCalledWith(1, 8080);
      expect(onWebPortChange).toHaveBeenNthCalledWith(2, null);
    });

    it('should surface a webPort-pathed issue against the web-port field', () => {
      renderStep({ issues: [{ path: 'webPort', message: 'An https = true game server must declare webPort' }] });

      const field = screen.getByLabelText('Web port');
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent('must declare webPort');
    });

    // @spec RT-HEALTH-REDACT-003
    it('should offer the web port as a health-check target ahead of the additional ports', () => {
      renderStep({
        webPort: 30000,
        ports: [{ container: 30001, protocol: 'tcp', visibility: 'public' }],
        healthCheck: { ...DISABLED_HEALTH_CHECK, enabled: true },
      });

      const options = within(screen.getByLabelText('Port')).getAllByRole('option').map((o) => o.textContent);
      expect(options).toEqual(['Select a declared port…', '30000/tcp (web port)', '30001/tcp']);
    });
  });

  // @spec GAME-PORT-013
  describe('icmp protocol option', () => {
    it('should offer icmp in the protocol dropdown', () => {
      render(
        <NetworkingStep ports={makePorts()} issues={[]} onChange={vi.fn()} https={false} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()} />,
      );

      const protocolSelect = screen.getByLabelText('Protocol', { selector: '#port-protocol-0' });
      expect(within(protocolSelect).getByRole('option', { name: 'ICMP' })).toBeInTheDocument();
    });

    it('should prefill the container value with 8 when a blank row is switched to icmp', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(
        <NetworkingStep
          ports={[{ container: null, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={onChange}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()}
        />,
      );

      await user.selectOptions(screen.getByLabelText('Protocol', { selector: '#port-protocol-0' }), 'icmp');

      expect(onChange).toHaveBeenCalledWith([{ container: 8, protocol: 'icmp', visibility: 'public' }]);
    });

    it('should not overwrite an already-set container value when switching to icmp', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={onChange}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()}
        />,
      );

      await user.selectOptions(screen.getByLabelText('Protocol', { selector: '#port-protocol-0' }), 'icmp');

      expect(onChange).toHaveBeenCalledWith([{ container: 25565, protocol: 'icmp', visibility: 'public' }]);
    });

    it('should render the "8 = echo request (ping)" hint for an icmp row', () => {
      render(
        <NetworkingStep
          ports={[{ container: 8, protocol: 'icmp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()}
        />,
      );

      expect(screen.getByText('8 = echo request (ping)')).toBeInTheDocument();
    });

    it('should not render the icmp hint for a tcp/udp row', () => {
      render(
        <NetworkingStep ports={makePorts()} issues={[]} onChange={vi.fn()} https={false} onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()} />,
      );

      expect(screen.queryByText('8 = echo request (ping)')).not.toBeInTheDocument();
    });

    it('should relabel the container-port field as "ICMP type" for an icmp row', () => {
      render(
        <NetworkingStep
          ports={[{ container: 8, protocol: 'icmp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={DISABLED_HEALTH_CHECK}
          onHealthCheckChange={vi.fn()}
        />,
      );

      expect(screen.getByText('ICMP type')).toBeInTheDocument();
    });
  });

  // @spec RT-HEALTH-REDACT-003
  describe('health-check auth type selector', () => {
    /** Builds an enabled health-check draft; override any fields per test. */
    function baseHealthCheck(overrides: Partial<typeof DISABLED_HEALTH_CHECK> = {}) {
      return {
        ...DISABLED_HEALTH_CHECK,
        enabled: true,
        port: 25565,
        path: '/status',
        jsonPath: 'players.online',
        operator: 'exists',
        ...overrides,
      };
    }

    it('should render no credential fields when authType is "none"', () => {
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck()}
          onHealthCheckChange={vi.fn()}
        />,
      );
      expect(screen.queryByLabelText(/username/i)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/secrets manager arn/i)).not.toBeInTheDocument();
    });

    it('should render only the ARN field when authType is "raw"', () => {
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck({ authType: 'raw' })}
          onHealthCheckChange={vi.fn()}
        />,
      );
      expect(screen.getByLabelText(/secrets manager arn/i)).toBeInTheDocument();
      expect(screen.queryByLabelText(/^username$/i)).not.toBeInTheDocument();
    });

    it('should render username and password fields when authType is "basic"', () => {
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck({ authType: 'basic' })}
          onHealthCheckChange={vi.fn()}
        />,
      );
      expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
      expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument();
    });

    it('should render a token field when authType is "bearer"', () => {
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck({ authType: 'bearer' })}
          onHealthCheckChange={vi.fn()}
        />,
      );
      expect(screen.getByLabelText(/^token$/i)).toBeInTheDocument();
    });

    it('should call onHealthCheckChange with the new authType when the selector changes', () => {
      const onHealthCheckChange = vi.fn();
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck()}
          onHealthCheckChange={onHealthCheckChange}
        />,
      );
      fireEvent.change(screen.getByLabelText(/credential type/i), { target: { value: 'basic' } });
      expect(onHealthCheckChange).toHaveBeenCalledWith({ authType: 'basic' });
    });

    // @spec RT-HEALTH-REDACT-002
    it('should show "a credential is already set" when secretSet is true, regardless of authType', () => {
      render(
        <NetworkingStep
          ports={[{ container: 25565, protocol: 'tcp', visibility: 'public' }]}
          issues={[]}
          onChange={vi.fn()}
          https={false}
          onHttpsChange={vi.fn()} webPort={null} onWebPortChange={vi.fn()}
          healthCheck={baseHealthCheck({ authType: 'basic', secretSet: true })}
          onHealthCheckChange={vi.fn()}
        />,
      );
      expect(screen.getByText(/a credential is already set/i)).toBeInTheDocument();
    });
  });
});
