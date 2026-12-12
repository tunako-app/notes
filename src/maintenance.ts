import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { NOTES_CONFIG, type NotesConfig } from './config';
import { Content } from './content';
import { Exports } from './exports';
import { Lifecycle } from './lifecycle';
import { Pages } from './pages';
import { SettingsStore } from './settings';

/** The clock of Notes: held-back page.updated events, departures that came due, retention. No cron, no lock: every step is idempotent. */
@Injectable()
export class Maintenance implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Maintenance');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly content: Content,
    private readonly pages: Pages,
    private readonly lifecycle: Lifecycle,
    private readonly exports: Exports,
    private readonly settings: SettingsStore,
    @Inject(NOTES_CONFIG) private readonly notes: NotesConfig,
  ) {}

  onModuleInit(): void {
    if (this.notes.background && this.notes.maintenanceMs > 0) {
      this.timer = setInterval(() => void this.tick(), this.notes.maintenanceMs);
    }
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** One pass of everything. Tests call it by hand. */
  async tick(): Promise<void> {
    try {
      await this.content.flushEvents();
      await this.lifecycle.runDueDepartures();
      const s = await this.settings.get();
      await this.pages.purge(s.retention.trashDays);
      await this.content.pruneVersions(s.retention.versionMonths);
      await this.exports.purge();
      // A space whose pages are all gone for good leaves with them.
      await this.db.query(
        'DELETE FROM spaces s WHERE s.deleted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.space_id = s.id)',
      );
    } catch (err) {
      this.log.error(`maintenance failed, will retry: ${(err as Error).message}`);
    }
  }
}
