import { useEffect, useRef, useState, type Ref } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Plus } from 'lucide-react';
import { api, type GameListEntry, type StoredGameWizardDraft } from '../api.service.js';
import { GameStatusBadges } from '../components/game-status-badges.component.js';
import { PageHeader } from '../components/page-header.component.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table.component';
import { PollingIndicator } from '../polling/polling-indicator.component.js';
import { AddGameWizard } from '@/components/add-game-wizard/add-game-wizard.component';
import { PendingChangesBanner } from '../components/pending-changes-banner.component.js';
import { Button } from '@/components/ui/button.component';
import { SectionCard } from '../components/section-card.component.js';
import { AsyncContent } from '../components/async-content.component.js';

/**
 * Renders a game's declared ports as a comma-separated `container/protocol` list, or an em dash when undeclared.
 * An https game's web port leads the list as `<port> (web)`, ahead of its additional ports.
 */
function formatPorts(entry: GameListEntry): string {
  const config = entry.config;
  const parts = (config?.ports ?? []).map((p) => `${p.container}/${p.protocol}`);
  if (config?.https === true && config.webPort !== undefined) parts.unshift(`${config.webPort} (web)`);
  return parts.length === 0 ? '—' : parts.join(', ');
}

/** Reads the saved add-game draft, treating an unreadable one as absent. */
async function readDraft(): Promise<StoredGameWizardDraft | null> {
  try {
    return await api.getGameDraft();
  } catch {
    return null;
  }
}

// @spec GAME-IPC-006, GAME-DRAFT-006, GAME-DRAFT-007, GAME-DRAFT-008, GAME-DRAFT-010, GAME-DRAFT-014
/**
 * Games route (`/games`) — read-only table of every game the app knows
 * about, merging the declared deployment config with the deployed
 * tfstate view (the `games.list` IPC channel).
 *
 * Rows fall into three shapes:
 *   - declared + deployed → full config, "In sync" chip.
 *   - declared only → full config, "Pending deploy" chip (not yet applied).
 *   - deployed only ("ghost" row) → no `config`, "Undeclared" chip; config
 *     columns render as em dashes since there's no declared entry to read.
 *
 * Each row links to `/games/:name` for the deeper read-only detail view
 * ({@link GameDetailPage}).
 *
 * Two "Add game" buttons (the header action, and an empty-state CTA shown
 * only while `games` is empty) and the draft banner's Resume button all open
 * the page's single {@link AddGameWizard}. There is one draft slot, so a
 * second instance, or a blank form while a draft exists, would overwrite the
 * saved one. "Add game" therefore reads the slot at click time and resumes
 * whatever is there; Discard on the banner is how to start fresh.
 *
 * The banner reflects the draft on mount and again after every wizard close:
 * the wizard flushes its pending save before calling `onClose`, so the
 * re-read sees the latest edits.
 *
 * {@link PendingChangesBanner} is mounted above the games table and
 * self-manages its own visibility — it renders nothing until
 * the `drift.get` IPC channel reports at least one pending change.
 */
export function GamesPage() {
  const [games, setGames] = useState<GameListEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<StoredGameWizardDraft | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const headerButtonRef = useRef<HTMLButtonElement>(null);
  /** The "Add game" button that opened the wizard; `null` after Resume, which unmounts with its banner. */
  const openerRef = useRef<HTMLButtonElement | null>(null);
  /** Bumped by every Add game, Resume, Discard and close, so a slow draft read can tell that a later action replaced it. */
  const latestActionRef = useRef(0);

  // Mount-only effect — `loading` starts `true` and `error` starts `null`, so
  // the previous `setLoading(true)` / `setError(null)` preamble was a no-op.
  useEffect(() => {
    let cancelled = false;
    api
      .games()
      .then(({ games: list }) => {
        if (!cancelled) setGames(list);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load games.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void readDraft().then((saved) => {
      if (!cancelled) setDraft(saved);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Discards the saved draft and hides the banner, without opening the wizard. */
  async function handleDiscardDraft() {
    latestActionRef.current += 1;
    try {
      await api.clearGameDraft();
      setDraft(null);
    } catch (err) {
      toast.error(`Failed to discard the draft: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Re-reads the saved draft into state.
   *
   * @returns `false`, leaving state alone, when a later action replaced this one during the read.
   */
  async function refreshDraft(): Promise<boolean> {
    latestActionRef.current += 1;
    const action = latestActionRef.current;
    const saved = await readDraft();
    if (action !== latestActionRef.current) return false;
    setDraft(saved);
    return true;
  }

  /** Opens the wizard on the saved draft if there is one, otherwise blank. */
  async function handleAddGame(opener: HTMLButtonElement) {
    openerRef.current = opener;
    if (await refreshDraft()) setWizardOpen(true);
  }

  /** Opens the wizard on the draft the banner shows. */
  function handleResume() {
    latestActionRef.current += 1;
    openerRef.current = null;
    setWizardOpen(true);
  }

  /** Focuses the button that opened the wizard, or the header "Add game" button if that one is gone. */
  function restoreFocus() {
    const opener = openerRef.current?.isConnected ? openerRef.current : headerButtonRef.current;
    opener?.focus();
  }

  /** Unmounts the closed wizard and refreshes the banner from what the wizard just saved or cleared. */
  async function handleWizardClose() {
    setWizardOpen(false);
    // Hides the banner until the re-read lands, so Resume can't reopen the copy from before these edits.
    setDraft(null);
    await refreshDraft();
  }

  const renderAddGameButton = (ref?: Ref<HTMLButtonElement>) => (
    <Button ref={ref} type="button" onClick={(event) => void handleAddGame(event.currentTarget)}>
      <Plus />
      Add game
    </Button>
  );

  return (
    <div className="max-w-6xl mx-auto">
      <div className="mb-6">
        <PageHeader title="Games">
          <div className="flex items-center gap-4">
            <PollingIndicator />
            {renderAddGameButton(headerButtonRef)}
          </div>
        </PageHeader>
      </div>

      {draft && !wizardOpen && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-[var(--color-orange)]/40 bg-[var(--color-orange)]/10 px-4 py-3 text-sm text-[var(--color-orange)]"
        >
          <span>Unfinished draft: {draft.draft.name || 'untitled'}</span>
          <div className="flex items-center gap-3 shrink-0">
            <Button type="button" variant="outline" onClick={handleResume}>
              Resume
            </Button>
            <Button type="button" variant="outline" onClick={() => void handleDiscardDraft()}>
              Discard
            </Button>
          </div>
        </div>
      )}
      {wizardOpen && (
        <AddGameWizard
          initialDraft={draft ? { ...draft.draft, webPort: draft.draft.webPort ?? null } : undefined}
          initialStepIndex={draft?.stepIndex}
          onClose={() => void handleWizardClose()}
          onRestoreFocus={restoreFocus}
        />
      )}

      <PendingChangesBanner />

      <SectionCard title="Declared game servers">
        <AsyncContent
          loading={loading}
          error={error}
          isEmpty={games.length === 0}
          errorMessage={`Failed to load games: ${error}`}
          emptyMessage={
            <>
              <p>No games declared or deployed yet.</p>
              <div className="mt-4 flex justify-center">{renderAddGameButton()}</div>
            </>
          }
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Image</TableHead>
                <TableHead>Ports</TableHead>
                <TableHead className="text-right">CPU</TableHead>
                <TableHead className="text-right">Memory</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {games.map((entry) => (
                <TableRow key={entry.name}>
                  <TableCell className="capitalize font-medium">
                    <Link
                      to={`/games/${entry.name}`}
                      className="text-[var(--color-primary-light)] underline-offset-4 hover:underline"
                    >
                      {entry.name}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <GameStatusBadges declared={entry.declared} deployed={entry.deployed} drift={entry.drift} />
                  </TableCell>
                  <TableCell className="font-[var(--font-mono)] text-xs">
                    {entry.config?.image ?? '—'}
                  </TableCell>
                  <TableCell className="font-[var(--font-mono)] text-xs">{formatPorts(entry)}</TableCell>
                  <TableCell className="text-right font-[var(--font-mono)]">
                    {entry.config?.cpu ?? '—'}
                  </TableCell>
                  <TableCell className="text-right font-[var(--font-mono)]">
                    {entry.config?.memory ?? '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </AsyncContent>
      </SectionCard>
    </div>
  );
}
