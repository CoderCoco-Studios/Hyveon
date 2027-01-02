import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PendingChangesCard, type PendingChangesCardProps } from './pending-changes-card.component.js';

/** Renders the card inside a router, which its Infrastructure link needs. */
function renderCard(props: PendingChangesCardProps) {
  return render(
    <MemoryRouter>
      <PendingChangesCard {...props} />
    </MemoryRouter>,
  );
}

describe('PendingChangesCard', () => {
  // @spec GAME-IPC-011
  it('should name every changed field and link to the Infrastructure page', () => {
    renderCard({ changedFields: ['cpu', 'environment', 'healthCheck'] });

    expect(screen.getByText(/CPU, Environment variables, Health check/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Infrastructure' })).toHaveAttribute('href', '/iac');
  });

  // @spec GAME-IPC-011
  it('should show the last-applied and new value of added, edited, removed and emptied variables', () => {
    renderCard({
      changedFields: ['environment'],
      environmentChanges: [
        { name: 'ADDED', declared: '300' },
        { name: 'EDITED', applied: '4', declared: '8' },
        { name: 'REMOVED', applied: 'old' },
        { name: 'EMPTIED', applied: 'x', declared: '' },
      ],
    });

    expect(screen.getByRole('row', { name: 'ADDED Not set 300' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'EDITED 4 8' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'REMOVED old Not set' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'EMPTIED x Empty' })).toBeInTheDocument();
  });

  it('should leave out the variable table when no environment variable changed', () => {
    renderCard({ changedFields: ['cpu'] });

    expect(screen.queryByRole('table')).toBeNull();
  });
});
