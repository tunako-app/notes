import { BadRequestException, Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { DEFAULT_SETTINGS, type Role, type Settings } from './model';

const LEVELS = ['none', 'reader', 'commenter', 'editor', 'admin'];

/** The admin settings (one row) and the journal. The journal holds facts, never the text of a page. */
@Injectable()
export class SettingsStore {
  constructor(private readonly db: Db) {}

  async get(): Promise<Settings> {
    const { rows } = await this.db.query<{ data: Partial<Settings> }>(
      'SELECT data FROM settings WHERE id = 1',
    );
    const d = rows[0]?.data ?? {};
    return {
      ...DEFAULT_SETTINGS,
      ...d,
      defaultRights: { ...DEFAULT_SETTINGS.defaultRights, ...d.defaultRights },
      retention: { ...DEFAULT_SETTINGS.retention, ...d.retention },
      departure: { ...DEFAULT_SETTINGS.departure, ...d.departure },
    };
  }

  async set(input: Settings, actorId: string): Promise<Settings> {
    const s = validate(input);
    const before = await this.get();
    await this.db.tx(async (c) => {
      await c.query('UPDATE settings SET data = $1 WHERE id = 1', [JSON.stringify(s)]);
      await this.audit(c, 'settings.changed', actorId, { detail: { before, after: s } });
    });
    return s;
  }

  audit(
    c: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    type: string,
    actorId: string,
    extra: { spaceId?: string | null; subject?: string | null; detail?: Record<string, unknown> } = {},
  ) {
    return c.query(
      'INSERT INTO audit (type, actor_id, space_id, subject, detail) VALUES ($1, $2, $3, $4, $5)',
      [type, actorId, extra.spaceId ?? null, extra.subject ?? null, JSON.stringify(extra.detail ?? {})],
    );
  }
}

function validate(s: Settings): Settings {
  const bad = (m: string) => new BadRequestException(m);
  if (!['admins', 'leads', 'everyone'].includes(s.spaceCreation)) throw bad('spaceCreation');
  for (const k of ['teamOwnerGroup', 'teamEveryone', 'companyEveryone'] as const) {
    if (!LEVELS.includes(s.defaultRights?.[k])) throw bad(`defaultRights.${k}`);
  }
  const r = s.retention;
  if (!Number.isInteger(r?.trashDays) || r.trashDays < 1) throw bad('retention.trashDays');
  if (r.versionMonths !== null && (!Number.isInteger(r.versionMonths) || r.versionMonths < 1))
    throw bad('retention.versionMonths');
  if (!['space', '5y', '10y'].includes(r.archivedPages)) throw bad('retention.archivedPages');
  if (!Number.isInteger(s.maxAttachmentBytes) || s.maxAttachmentBytes < 1) throw bad('maxAttachmentBytes');
  return {
    spaceCreation: s.spaceCreation,
    defaultRights: {
      teamOwnerGroup: s.defaultRights.teamOwnerGroup as 'none' | Role,
      teamEveryone: s.defaultRights.teamEveryone as 'none' | Role,
      companyEveryone: s.defaultRights.companyEveryone as 'none' | Role,
    },
    retention: { trashDays: r.trashDays, versionMonths: r.versionMonths, archivedPages: r.archivedPages },
    maxAttachmentBytes: s.maxAttachmentBytes,
    departure: {
      archivePersonalNotes: s.departure?.archivePersonalNotes ?? true,
      reassignWikiPagesToManager: s.departure?.reassignWikiPagesToManager ?? true,
    },
  };
}
