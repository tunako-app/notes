export const NOTES_CONFIG = 'NOTES_CONFIG';

/** Everything Notes reads from the environment besides what the Tunako kit already reads. */
export interface NotesConfig {
  /** How long after the last keystroke a live session writes its Markdown back. */
  collabDebounceMs: number;
  /** The longest a live session goes without writing (people keep typing). */
  collabMaxDebounceMs: number;
  /** Edits closer than this share one history entry. */
  snapshotMs: number;
  /** `page.updated` is published at most this often for one page. */
  eventMs: number;
  /** How often retention (trash, versions) and the held-back events run. 0 = never (tests call them). */
  maintenanceMs: number;
  /** The live-edit WebSocket and the timers (API role). Off in tests that drive them by hand. */
  background: boolean;
}

export function notesConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NotesConfig {
  return {
    collabDebounceMs: Number(env.COLLAB_DEBOUNCE_MS ?? 2000),
    collabMaxDebounceMs: Number(env.COLLAB_MAX_DEBOUNCE_MS ?? 60_000),
    snapshotMs: Number(env.SNAPSHOT_MINUTES ?? 5) * 60_000,
    eventMs: Number(env.PAGE_EVENT_SECONDS ?? 60) * 1000,
    maintenanceMs: Number(env.MAINTENANCE_SECONDS ?? 30) * 1000,
    background: env.NOTES_BACKGROUND !== 'off',
  };
}
