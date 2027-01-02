import { Link } from 'react-router-dom';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card.component';
import type { DriftChangedField, DriftEnvironmentChange } from '../api.service.js';
import { ConfigTable } from './config-table.component.js';

/** Operator-facing name of each field a drift finding can list. */
const FIELD_LABELS: Record<DriftChangedField, string> = {
  image: 'Image',
  cpu: 'CPU',
  memory: 'Memory',
  ports: 'Ports',
  volumes: 'Volumes',
  environment: 'Environment variables',
  command: 'Start command',
  https: 'HTTPS',
  healthCheck: 'Health check',
  pinnedHostname: 'Pinned hostname',
  connect_message: 'Connect message',
  file_seeds: 'File seeds',
};

/** One side of an environment change, telling a variable that isn't set apart from one set to an empty string. */
function EnvironmentValue({ value }: { value: string | undefined }) {
  if (value) {
    return <span className="font-[var(--font-mono)] whitespace-pre-wrap break-all">{value}</span>;
  }
  return (
    <span className="italic text-[var(--color-muted-foreground)]">{value === undefined ? 'Not set' : 'Empty'}</span>
  );
}

/** Props for {@link PendingChangesCard}, taken from a `config_drift` finding. */
export interface PendingChangesCardProps {
  changedFields?: DriftChangedField[];
  environmentChanges?: DriftEnvironmentChange[];
}

// @spec GAME-IPC-011
/**
 * Shows what changed in a game's configuration since the last apply: the name of every changed field, and the
 * last-applied and new value of each changed environment variable.
 */
export function PendingChangesCard({ changedFields = [], environmentChanges = [] }: PendingChangesCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Pending changes</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-[var(--color-foreground)]">
          Changed since the last apply: {changedFields.map((field) => FIELD_LABELS[field]).join(', ')}. Run plan and
          apply on the{' '}
          <Link to="/iac" className="underline underline-offset-2 font-medium">
            Infrastructure
          </Link>{' '}
          page to deploy.
        </p>
        {environmentChanges.length > 0 && (
          <ConfigTable
            rows={environmentChanges}
            rowKey={(change) => change.name}
            columns={[
              { header: 'Variable', className: 'font-[var(--font-mono)]', cell: (change) => change.name },
              { header: 'Last applied', cell: (change) => <EnvironmentValue value={change.applied} /> },
              { header: 'New value', cell: (change) => <EnvironmentValue value={change.declared} /> },
            ]}
          />
        )}
      </CardContent>
    </Card>
  );
}
