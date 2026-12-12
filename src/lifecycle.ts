import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  Db,
  Events,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type TunakoEvent,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { setTaskChecked } from './analysis';
import { Content } from './content';
import type { MeetingInfo, PageRow } from './model';
import { Pages } from './pages';
import { pageObject, Rights, spaceObject } from './rights';
import { SettingsStore } from './settings';
import { Spaces } from './spaces';
import { spaceUrn } from './urns';

export const LIFECYCLE_DURABLE = 'notes-lifecycle';

const SUBJECTS = [
  'app.tunako.id.team.created',
  'app.tunako.people.employee.joined',
  'app.tunako.id.user.created',
  'app.tunako.people.employee.left',
  'app.tunako.tasks.task.created',
  'app.tunako.tasks.task.updated',
  'app.tunako.tasks.task.completed',
  'app.tunako.tasks.project.created',
  'app.tunako.mail.event.updated',
  'app.tunako.mail.event.cancelled',
];

type D = Record<string, unknown>;

/**
 * What other apps announce and Notes follows: a team space when a group appears, a personal space on arrival,
 * its archive and the hand-over of wiki pages on departure, the state of the tasks that checkbox lines stand for,
 * the arrival checklist page, the header of a meeting note when its event changes. Every handler is idempotent
 * (the kit redelivers on failure).
 */
@Injectable()
export class Lifecycle implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly spaces: Spaces,
    private readonly pages: Pages,
    private readonly content: Content,
    private readonly rights: Rights,
    private readonly settings: SettingsStore,
    private readonly events: Events,
    private readonly outbox: Outbox,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.db.ready();
    await this.spaces.ensureCompany();
    await this.events.subscribe({
      durable: LIFECYCLE_DURABLE,
      subjects: SUBJECTS,
      handler: (e, tx) => this.handle(e, tx),
    });
  }

  async handle(event: TunakoEvent, tx: PoolClient): Promise<void> {
    const d = event.data as D;
    switch (event.type) {
      case 'app.tunako.id.team.created':
        return this.teamCreated(d as never);
      case 'app.tunako.people.employee.joined':
        return this.employeeJoined(d as never, tx);
      case 'app.tunako.id.user.created':
        return this.userCreated(d as never, tx);
      case 'app.tunako.people.employee.left':
        return this.employeeLeft(d as never);
      case 'app.tunako.tasks.task.created':
        return this.taskCreated(d as never);
      case 'app.tunako.tasks.task.updated':
        return this.taskChanged(
          d.taskUrn as string,
          d.status as string,
          d.title as string,
          null,
          (d.assigneeId as string) ?? null,
        );
      case 'app.tunako.tasks.task.completed':
        return this.taskChanged(
          d.taskUrn as string,
          'done',
          d.title as string,
          (d.dueOn as string) ?? null,
          (d.assigneeId as string) ?? null,
        );
      case 'app.tunako.tasks.project.created':
        return this.projectCreated(d as never);
      case 'app.tunako.mail.event.updated':
      case 'app.tunako.mail.event.cancelled':
        return this.eventChanged(d as never, event.type.endsWith('cancelled'));
    }
  }

  // ---- teams and people ----

  async teamCreated(d: { teamUrn: string; name: string; origin?: string }): Promise<void> {
    // A manual ID group is not a team of People: it gets no space of its own.
    if (d.origin !== 'people') return;
    const id = parseUrn(d.teamUrn)?.id;
    if (id) await this.spaces.ensureTeam(id, d.name);
  }

  async employeeJoined(
    d: { employeeUrn: string; userId: string | null; type?: string },
    tx: PoolClient,
  ): Promise<void> {
    if (!d.userId || d.type === 'guest') return;
    await this.provisionPersonal(d.employeeUrn, d.userId, tx);
  }

  /**
   * People validates an arrival before ID has made the account, so `employee.joined` normally carries no user
   * yet: the account's own event (`id.user.created`, which names the People record) is what gives Notes the user
   * to make the personal space for. Without it the arrival stayed "waiting for the app" on People's board forever.
   * Both paths end in the same idempotent step, so an arrival that carried the user already is not made twice.
   */
  async userCreated(d: { userId: string; employeeUrn?: string | null; kind?: string }, tx: PoolClient) {
    if (d.kind !== 'person' || !d.employeeUrn) return;
    await this.provisionPersonal(d.employeeUrn, d.userId, tx);
  }

  private async provisionPersonal(employeeUrn: string, userId: string, tx: PoolClient): Promise<void> {
    const space = await this.spaces.ensurePersonal(userId);
    await this.outbox.add(tx, 'app.tunako.notes.lifecycle.reported', employeeUrn, {
      employeeUrn,
      phase: 'arrival',
      status: 'done',
      reason: null,
      urns: { personalSpace: spaceUrn(this.cfg.org, space.id) },
      refs: [],
    });
  }

  async employeeLeft(d: {
    employeeUrn: string;
    userId: string | null;
    endDate: string;
    endsAt?: string;
    immediate?: boolean;
    successors?: Record<string, string>;
  }): Promise<void> {
    if (!d.userId) return;
    const due = d.immediate ? new Date() : new Date(d.endsAt ?? `${d.endDate}T23:59:59Z`);
    const successor = d.successors?.notes ?? null;
    if (due.getTime() <= Date.now()) return this.depart(d.userId, d.employeeUrn, successor);
    await this.db.query(
      'INSERT INTO pending_departures (user_id, employee_urn, due_at, successor_id) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO UPDATE SET due_at = EXCLUDED.due_at, successor_id = EXCLUDED.successor_id, employee_urn = EXCLUDED.employee_urn',
      [d.userId, d.employeeUrn, due, successor],
    );
  }

  /** The recorded departures whose day has come (the maintenance tick calls it). */
  async runDueDepartures(): Promise<number> {
    const { rows } = await this.db.query<{
      user_id: string;
      employee_urn: string;
      successor_id: string | null;
    }>('SELECT user_id, employee_urn, successor_id FROM pending_departures WHERE due_at <= now()');
    for (const r of rows) {
      await this.depart(r.user_id, r.employee_urn, r.successor_id);
      await this.db.query('DELETE FROM pending_departures WHERE user_id = $1', [r.user_id]);
    }
    return rows.length;
  }

  /**
   * Their personal space becomes read only and the wiki pages they own go to the successor. Nothing is deleted.
   * The model has no "HR only" reader on a space, so the one who takes over (the manager by default) gets read access
   * to the archived notes: a decision to confirm with the owner of the product.
   */
  async depart(userId: string, employeeUrn: string, successor: string | null): Promise<void> {
    const s = await this.settings.get();
    const personal = (
      await this.db.query<{ id: string }>('SELECT id FROM spaces WHERE kind = $1 AND personal_for = $2', [
        'personal',
        userId,
      ])
    ).rows[0];
    if (personal && s.departure.archivePersonalNotes) {
      await this.db.query('UPDATE spaces SET archived = true WHERE id = $1', [personal.id]);
      await this.rights.delete([
        { user: `user:${userId}`, relation: 'owner', object: spaceObject(personal.id) },
      ]);
      if (successor)
        await this.rights.write([
          { user: `user:${successor}`, relation: 'reader', object: spaceObject(personal.id) },
        ]);
    }
    let failure: string | null = null;
    if (s.departure.reassignWikiPagesToManager) {
      if (!successor) {
        const { rows } = await this.db.query(
          "SELECT 1 FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.owner_id = $1 AND s.kind <> 'personal' AND p.deleted_at IS NULL LIMIT 1",
          [userId],
        );
        if (rows[0]) failure = 'no successor was designated for the wiki pages';
      } else {
        const moved = await this.db.query<{ id: string }>(
          `UPDATE pages p SET owner_id = $2 FROM spaces s WHERE s.id = p.space_id AND s.kind <> 'personal' AND p.owner_id = $1 RETURNING p.id`,
          [userId, successor],
        );
        await this.rights.delete(
          moved.rows.map((p) => ({ user: `user:${userId}`, relation: 'author', object: pageObject(p.id) })),
        );
        await this.rights.write(
          moved.rows.map((p) => ({
            user: `user:${successor}`,
            relation: 'author',
            object: pageObject(p.id),
          })),
        );
        await this.db.query("UPDATE spaces SET owner_id = $2 WHERE owner_id = $1 AND kind <> 'personal'", [
          userId,
          successor,
        ]);
      }
    }
    await this.db.tx(async (c) => {
      await this.outbox.add(c, 'app.tunako.notes.lifecycle.reported', employeeUrn, {
        employeeUrn,
        phase: 'departure',
        status: failure ? 'failed' : 'done',
        reason: failure,
        ...(personal ? { urns: { personalSpace: spaceUrn(this.cfg.org, personal.id) } } : {}),
        refs: [],
      });
      await this.settings.audit(c, 'departure.handled', 'system', {
        subject: employeeUrn,
        detail: { userId, successor },
      });
    });
  }

  // ---- tasks ----

  /** Records the state of a task some page cites, and ticks (or unticks) the checkbox lines that carry its URN. */
  async taskChanged(
    taskUrn: string,
    status: string,
    title: string | null,
    dueOn: string | null,
    assigneeId: string | null,
  ): Promise<void> {
    const cited = await this.db.query<{ page_id: string }>(
      "SELECT page_id FROM page_links WHERE to_urn = $1 AND kind = 'task'",
      [taskUrn],
    );
    if (cited.rows.length === 0) return;
    await this.db.query(
      `INSERT INTO linked_tasks (task_urn, title, status, due_on, assignee_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (task_urn) DO UPDATE SET title = COALESCE(EXCLUDED.title, linked_tasks.title), status = EXCLUDED.status,
         due_on = COALESCE(EXCLUDED.due_on, linked_tasks.due_on), assignee_id = COALESCE(EXCLUDED.assignee_id, linked_tasks.assignee_id), updated_at = now()`,
      [taskUrn, title, status, dueOn, assigneeId],
    );
    for (const { page_id } of cited.rows) {
      const page = (
        await this.db.query<PageRow>('SELECT id, markdown FROM pages WHERE id = $1 AND deleted_at IS NULL', [
          page_id,
        ])
      ).rows[0];
      if (!page) continue;
      const next = setTaskChecked(page.markdown, taskUrn, status === 'done');
      // Written as the system, with no token: a text change that came from Tasks must not call Tasks back.
      if (next.changed)
        await this.content.write({ pageId: page.id, markdown: next.markdown, editorId: 'system' });
    }
  }

  /** A task made in the project of an arrival checklist becomes a line of its page. */
  async taskCreated(d: { taskUrn: string; title: string; projectUrn?: string | null }): Promise<void> {
    if (!d.projectUrn) return;
    const pages = await this.db.query<{ id: string; markdown: string }>(
      `SELECT p.id, p.markdown FROM page_relations r JOIN pages p ON p.id = r.page_id
       WHERE r.urn = $1 AND r.rel = 'project' AND p.author_id = 'system' AND p.deleted_at IS NULL`,
      [d.projectUrn],
    );
    for (const p of pages.rows) {
      if (p.markdown.includes(d.taskUrn)) continue;
      const line = `- [ ] ${d.title.replace(/\s+/g, ' ')} ${d.taskUrn}`;
      await this.content.write({
        pageId: p.id,
        markdown: `${p.markdown.trimEnd()}\n${line}\n`,
        editorId: 'system',
      });
    }
  }

  /** An arrival project becomes the "Bienvenue" checklist page of the company space. */
  async projectCreated(d: { projectUrn: string; name: string; purpose?: string | null }): Promise<void> {
    if (d.purpose !== 'arrival') return;
    const exists = await this.db.query(
      "SELECT 1 FROM page_relations WHERE urn = $1 AND rel = 'project' LIMIT 1",
      [d.projectUrn],
    );
    if (exists.rows[0]) return;
    const company = await this.spaces.ensureCompany();
    await this.pages.createSystemPage(
      company.id,
      `Bienvenue : ${d.name}`,
      `${d.projectUrn}\n\n## À faire\n\n`,
      [{ urn: d.projectUrn, rel: 'project' }],
    );
  }

  // ---- mail ----

  /** The header of a meeting note follows its event: time, invitees, title (unless somebody renamed the note), cancelled. */
  async eventChanged(
    d: {
      eventUrn: string;
      title: string;
      start: string;
      end: string;
      attendeeUserIds: string[];
      changed?: string[];
    },
    cancelled: boolean,
  ): Promise<void> {
    const { rows } = await this.db.query<PageRow>(
      `SELECT p.* FROM pages p WHERE p.kind = 'meeting' AND p.deleted_at IS NULL AND p.meeting->>'eventUrn' = $1`,
      [d.eventUrn],
    );
    for (const p of rows) {
      const m: MeetingInfo & { eventTitle?: string } = { ...(p.meeting ?? {}) };
      const renamed = m.eventTitle !== undefined && m.eventTitle !== p.title;
      m.cancelled = cancelled;
      if (!cancelled) {
        m.startsAt = d.start;
        m.endsAt = d.end;
        const known = new Set((m.participants ?? []).map((x) => x.userId));
        m.participants = [
          ...(m.participants ?? []),
          ...d.attendeeUserIds
            .filter((id) => !known.has(id))
            .map((id) => ({ userId: id, name: id, external: false })),
        ];
        m.eventTitle = d.title;
      }
      const title = !cancelled && !renamed ? d.title : p.title;
      await this.db.query(
        `UPDATE pages SET meeting = $2, title = $3, event_dirty = event_dirty OR $3 <> title,
           event_changed = CASE WHEN $3 <> title THEN (SELECT array(SELECT DISTINCT unnest(event_changed || ARRAY['title']))) ELSE event_changed END
         WHERE id = $1`,
        [p.id, JSON.stringify(m), title],
      );
    }
    await this.content.flushEvents();
  }
}
