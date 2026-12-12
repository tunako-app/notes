import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AppName } from '@tunako/contracts';
import {
  type AuthUser,
  Db,
  Fga,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type Tuple,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { excerptOf, plainText } from './analysis';
import { Content, MAX_MARKDOWN } from './content';
import { LiveSessions } from './live';
import { type MeetingInfo, type PageKind, type PageRow, type Role, type SpaceRow, UUID } from './model';
import { Peers } from './peers';
import { pageObject, Rights, spaceObject } from './rights';
import { SettingsStore } from './settings';
import { Spaces } from './spaces';
import { fill, Templates } from './templates';
import { pageUrn, spaceUrn } from './urns';

export interface PageCreate {
  kind: PageKind;
  spaceId?: string;
  parentId?: string | null;
  title?: string;
  markdown?: string;
  templateId?: string;
  eventUrn?: string;
  meeting?: MeetingInfo;
}

type Summary = ReturnType<Pages['summary']>;

const MEETING_TEMPLATE = 'meeting';
const day = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleDateString('fr-FR', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Europe/Paris',
      })
    : '';

/** Pages: the tree, the lifecycle (create, move, trash, restore), listings, search and the links panel. */
@Injectable()
export class Pages {
  constructor(
    private readonly db: Db,
    private readonly rights: Rights,
    private readonly spaces: Spaces,
    private readonly content: Content,
    private readonly templates: Templates,
    private readonly settings: SettingsStore,
    private readonly outbox: Outbox,
    private readonly peers: Peers,
    private readonly live: LiveSessions,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- shapes ----

  summary(p: PageRow, excerpt = true) {
    return {
      id: p.id,
      urn: pageUrn(this.cfg.org, p.id),
      spaceId: p.space_id,
      parentId: p.parent_id,
      title: p.title,
      icon: p.icon,
      kind: p.kind,
      position: p.position,
      ...(excerpt ? { excerpt: excerptOf(p.markdown) } : {}),
      authorId: p.author_id,
      lastEditorId: p.last_editor_id,
      updatedAt: p.updated_at.toISOString(),
    };
  }

  /** The page, or 403 (whether it exists is not for somebody who may not view it to learn). Trashed pages included. */
  async load(
    u: AuthUser,
    id: string,
    level: 'view' | 'comment' | 'edit' | 'admin' = 'view',
  ): Promise<{ page: PageRow; space: SpaceRow }> {
    const { rows } = UUID.test(id)
      ? await this.db.query<PageRow>('SELECT * FROM pages WHERE id = $1', [id])
      : { rows: [] };
    const page = rows[0];
    const space = page ? await this.spaces.row(page.space_id) : null;
    if (!page || !space || !(await this.rights.can(u.id, level, page.space_id)))
      throw new ForbiddenException('not allowed');
    // The space of somebody who left is read only for everybody.
    if (space.archived && level !== 'view') throw new ForbiddenException('this space is archived');
    return { page, space };
  }

  private async path(p: PageRow): Promise<Array<{ id: string; title: string }>> {
    const { rows } = await this.db.query<{ id: string; title: string }>(
      `WITH RECURSIVE up AS (
         SELECT id, title, parent_id, 0 AS depth FROM pages WHERE id = $1
         UNION ALL SELECT p.id, p.title, p.parent_id, up.depth + 1 FROM pages p JOIN up ON p.id = up.parent_id WHERE up.depth < 50
       ) SELECT id, title FROM up ORDER BY depth DESC`,
      [p.id],
    );
    return rows;
  }

  async dto(u: AuthUser, p: PageRow) {
    const role = (await this.rights.roleIn(u.id, p.space_id)) ?? 'reader';
    const level = (r: Role) =>
      ['reader', 'commenter', 'editor', 'admin'].indexOf(role) >=
      ['reader', 'commenter', 'editor', 'admin'].indexOf(r);
    const editors = this.live.editorIds(p.id);
    return {
      ...this.summary(p),
      markdown: p.markdown,
      version: p.version,
      path: await this.path(p),
      meeting: p.meeting,
      can: { comment: level('commenter'), edit: level('editor'), admin: level('admin') },
      collab: { active: editors.length > 0, editorIds: editors },
      deletedAt: p.deleted_at ? p.deleted_at.toISOString() : null,
    };
  }

  async get(u: AuthUser, id: string) {
    const { page } = await this.load(u, id);
    if (!page.deleted_at) {
      await this.db.query(
        'INSERT INTO recents (user_id, page_id) VALUES ($1, $2) ON CONFLICT (user_id, page_id) DO UPDATE SET at = now()',
        [u.id, id],
      );
    }
    return this.dto(u, page);
  }

  // ---- create ----

  async create(u: AuthUser, input: PageCreate, token?: string) {
    const kind: PageKind = input.kind ?? 'page';
    if (!['page', 'meeting', 'quick'].includes(kind)) throw new BadRequestException('unknown kind');
    if ((input.markdown ?? '').length > MAX_MARKDOWN)
      throw new BadRequestException('a page body is 1 MB at most');
    const space = await this.targetSpace(u, kind, input.spaceId);
    await this.rights.require(u, 'edit', space.id);
    if (space.archived) throw new ForbiddenException('this space is archived');
    if (input.parentId) {
      const parent = UUID.test(input.parentId)
        ? (
            await this.db.query<PageRow>('SELECT * FROM pages WHERE id = $1 AND deleted_at IS NULL', [
              input.parentId,
            ])
          ).rows[0]
        : undefined;
      if (!parent) throw new NotFoundException('unknown parent');
      if (parent.space_id !== space.id) throw new BadRequestException('the parent is in another space');
    }

    let title = input.title?.trim() ?? '';
    let meeting: MeetingInfo | null = input.meeting ?? null;
    let agenda = '';
    let event: EventInfo | null = null;
    if (kind === 'meeting' && input.eventUrn) {
      event = await this.readEvent(input.eventUrn, token);
      title = title || event.title;
      agenda = event.description ?? '';
      meeting = {
        eventUrn: input.eventUrn,
        startsAt: event.start,
        endsAt: event.end,
        cancelled: false,
        participants: event.participants,
        ...({ eventTitle: event.title } as object),
      };
    }
    const template = input.templateId
      ? await this.templates.find(input.templateId)
      : kind === 'meeting' && !input.markdown
        ? (await this.templates.list()).find((t) => t.kind === MEETING_TEMPLATE)
        : undefined;
    const participants = (meeting?.participants ?? [])
      .map((p) => (p.external ? `${p.name} (externe)` : p.name))
      .join(', ');
    let markdown = input.markdown ?? '';
    if (template) {
      markdown = fill(template.markdown, {
        title,
        date: day(meeting?.startsAt) || day(new Date().toISOString()),
        participants,
        agenda,
      });
    }
    // The event is cited as a card at the top of the note: Mail shows it live, to the people who may see it.
    if (event) markdown = `${event.urn}\n\n${markdown}`;
    if (!title) title = kind === 'quick' ? `Note rapide du ${day(new Date().toISOString())}` : 'Sans titre';

    const page = await this.db.tx(async (c) => {
      const pos = await c.query<{ n: number }>(
        'SELECT COALESCE(max(position) + 1, 0) AS n FROM pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL',
        [space.id, input.parentId ?? null],
      );
      const { rows } = await c.query<PageRow>(
        `INSERT INTO pages (space_id, parent_id, title, kind, position, markdown, author_id, last_editor_id, owner_id, meeting)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $8) RETURNING *`,
        [
          space.id,
          input.parentId ?? null,
          title,
          kind,
          pos.rows[0].n,
          markdown,
          u.id,
          meeting ? JSON.stringify(meeting) : null,
        ],
      );
      const p = rows[0];
      await this.content.firstVersion(c, p, u.id);
      await c.query(
        'INSERT INTO recents (user_id, page_id) VALUES ($1, $2) ON CONFLICT (user_id, page_id) DO UPDATE SET at = now()',
        [u.id, p.id],
      );
      if (input.eventUrn && meeting)
        await c.query(
          "INSERT INTO page_relations (page_id, urn, rel) VALUES ($1, $2, 'event') ON CONFLICT DO NOTHING",
          [p.id, input.eventUrn],
        );
      const urn = pageUrn(this.cfg.org, p.id);
      await this.outbox.add(
        c,
        'app.tunako.notes.page.created',
        urn,
        {
          pageUrn: urn,
          spaceUrn: spaceUrn(this.cfg.org, space.id),
          parentUrn: p.parent_id ? pageUrn(this.cfg.org, p.parent_id) : null,
          title: p.title,
          kind: p.kind,
          authorId: u.id,
          eventUrn: input.eventUrn ?? null,
          textContent: p.markdown.slice(0, 8192),
          refs: await this.refsWith(c, p.id, input.eventUrn),
        },
        u.id,
      );
      await this.settings.audit(c, 'page.created', u.id, {
        spaceId: space.id,
        subject: urn,
        detail: { kind },
      });
      return p;
    });
    if (template) await this.templates.markUsed(template.id);
    await this.rights.write(this.tuples(page));
    // "Documents liés" in Mail: best effort, the note exists either way.
    if (event && token)
      await this.peers.call('mail', token, 'POST', `/api/events/${event.id}/links`, {
        urn: pageUrn(this.cfg.org, page.id),
        rel: 'notes',
      });
    return this.dto(u, page);
  }

  private tuples(p: PageRow): Tuple[] {
    return [
      { user: spaceObject(p.space_id), relation: 'space', object: pageObject(p.id) },
      { user: `user:${p.author_id}`, relation: 'author', object: pageObject(p.id) },
    ];
  }

  private async refsWith(c: PoolClient, pageId: string, eventUrn?: string) {
    const { rows } = await c.query<{ to_urn: string; kind: string }>(
      'SELECT to_urn, kind FROM page_links WHERE page_id = $1',
      [pageId],
    );
    const refs: Array<{ urn: string; rel: 'mentions' | 'source' | 'attachment' }> = rows.map((r) => ({
      urn: r.to_urn,
      rel: r.kind === 'attachment' ? 'attachment' : 'mentions',
    }));
    if (eventUrn) refs.push({ urn: eventUrn, rel: 'source' });
    return refs;
  }

  private async targetSpace(u: AuthUser, kind: PageKind, spaceId?: string): Promise<SpaceRow> {
    if (spaceId) {
      const s = await this.spaces.row(spaceId);
      if (!s) throw new NotFoundException('unknown space');
      return s;
    }
    if (kind !== 'quick') throw new BadRequestException('spaceId is required');
    return this.spaces.ensurePersonal(u.id);
  }

  private async readEvent(urn: string, token?: string): Promise<EventInfo> {
    const p = parseUrn(urn);
    if (p?.app !== 'mail' || p.type !== 'event')
      throw new BadRequestException('eventUrn is not a Mail event');
    if (!token || !this.peers.enabled('mail')) throw new ConflictException('Mail is not enabled');
    const res = await this.peers.call<MailEvent>('mail', token, 'GET', `/api/events/${p.id}`);
    if (!res) throw new ConflictException('Mail is not reachable');
    if (res.status === 403) throw new ForbiddenException('you may not see this event');
    if (res.status === 404 || !res.body) throw new NotFoundException('unknown event');
    const e = res.body;
    return {
      id: p.id,
      urn,
      title: e.title,
      description: e.description ?? null,
      start: e.start,
      end: e.end,
      participants: (e.attendees ?? []).map((a) => ({
        userId: a.userId ?? null,
        name: a.name ?? a.email ?? a.userId ?? '',
        email: a.email ?? null,
        // An invitee with no Tunako account is outside the organization.
        external: !a.userId,
      })),
    };
  }

  /** A page made by Notes itself (the arrival checklist): no caller, so no rights check, and "system" as author. */
  async createSystemPage(
    spaceId: string,
    title: string,
    markdown: string,
    relations: Array<{ urn: string; rel: string }>,
  ): Promise<PageRow> {
    const page = await this.db.tx(async (c) => {
      const { rows } = await c.query<PageRow>(
        `INSERT INTO pages (space_id, title, kind, position, markdown, author_id, last_editor_id, owner_id)
         VALUES ($1, $2, 'page', (SELECT COALESCE(max(position) + 1, 0) FROM pages WHERE space_id = $1 AND parent_id IS NULL), $3, 'system', 'system', 'system') RETURNING *`,
        [spaceId, title, markdown],
      );
      const p = rows[0];
      await this.content.firstVersion(c, p, 'system');
      for (const r of relations)
        await c.query(
          'INSERT INTO page_relations (page_id, urn, rel) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [p.id, r.urn, r.rel],
        );
      const urn = pageUrn(this.cfg.org, p.id);
      await this.outbox.add(c, 'app.tunako.notes.page.created', urn, {
        pageUrn: urn,
        spaceUrn: spaceUrn(this.cfg.org, spaceId),
        parentUrn: null,
        title,
        kind: 'page',
        authorId: 'system',
        eventUrn: null,
        textContent: markdown.slice(0, 8192),
        refs: await this.refsWith(c, p.id),
      });
      return p;
    });
    await this.rights.write(this.tuples(page).slice(0, 1));
    return page;
  }

  // ---- move, rename ----

  async update(
    u: AuthUser,
    id: string,
    patch: {
      title?: string;
      icon?: string | null;
      parentId?: string | null;
      spaceId?: string;
      position?: number;
      ownerId?: string;
    },
  ) {
    const { page, space } = await this.load(u, id, 'edit');
    if (page.deleted_at) throw new NotFoundException('the page is in the trash');
    if (patch.ownerId !== undefined) await this.rights.requireAdminister(u, page.space_id);
    const title = patch.title?.trim();
    if (patch.title !== undefined && (!title || title.length > 200))
      throw new BadRequestException('a title of 1 to 200 characters is required');

    const toSpaceId = patch.spaceId ?? page.space_id;
    const toParent =
      patch.parentId === undefined ? (toSpaceId === page.space_id ? page.parent_id : null) : patch.parentId;
    const movedSpace = toSpaceId !== page.space_id;
    const movedParent = toParent !== page.parent_id;
    if (movedSpace) {
      const t = await this.spaces.row(toSpaceId);
      if (!t) throw new NotFoundException('unknown space');
      await this.rights.require(u, 'edit', toSpaceId);
      // Opening a restricted space's page to everybody is the one move that needs the admin of the source.
      if (space.restricted && !t.restricted && !(await this.rights.canAdminister(u.id, page.space_id))) {
        throw new BadRequestException('would-widen-access');
      }
    }
    if (toParent) {
      const parent = UUID.test(toParent)
        ? (
            await this.db.query<PageRow>('SELECT * FROM pages WHERE id = $1 AND deleted_at IS NULL', [
              toParent,
            ])
          ).rows[0]
        : undefined;
      if (!parent) throw new NotFoundException('unknown parent');
      if (parent.space_id !== toSpaceId) throw new BadRequestException('the parent is in another space');
      const sub = await this.subtree(id);
      if (sub.includes(toParent))
        throw new BadRequestException('a page cannot move into itself or a descendant');
    }

    const changed: Array<'title' | 'parent' | 'space' | 'owner'> = [];
    if (title !== undefined && title !== page.title) changed.push('title');
    if (movedParent || patch.position !== undefined) changed.push('parent');
    if (movedSpace) changed.push('space');
    if (patch.ownerId !== undefined && patch.ownerId !== page.owner_id) changed.push('owner');

    const moved: string[] = [];
    const updated = await this.db.tx(async (c) => {
      if (movedSpace) {
        const sub = await this.subtree(id, c);
        await c.query('UPDATE pages SET space_id = $2 WHERE id = ANY($1)', [sub, toSpaceId]);
        moved.push(...sub);
      }
      let position = patch.position;
      if (position === undefined && movedParent) {
        position = (
          await c.query<{ n: number }>(
            'SELECT COALESCE(max(position) + 1, 0) AS n FROM pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL',
            [toSpaceId, toParent],
          )
        ).rows[0].n;
      }
      if (position !== undefined) {
        await c.query(
          'UPDATE pages SET position = position + 1 WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND position >= $3 AND id <> $4 AND deleted_at IS NULL',
          [toSpaceId, toParent, position, id],
        );
      }
      const { rows } = await c.query<PageRow>(
        `UPDATE pages SET title = COALESCE($2, title), icon = CASE WHEN $3 THEN $4 ELSE icon END, parent_id = $5, position = COALESCE($6, position),
           owner_id = COALESCE($7, owner_id), updated_at = now(), event_dirty = $8 OR event_dirty,
           event_changed = (SELECT array(SELECT DISTINCT unnest(event_changed || $9::text[]))),
           event_editors = (SELECT array(SELECT DISTINCT unnest(event_editors || ARRAY[$10])))
         WHERE id = $1 RETURNING *`,
        [
          id,
          title ?? null,
          'icon' in patch,
          patch.icon ?? null,
          toParent,
          position ?? null,
          patch.ownerId ?? null,
          changed.length > 0,
          changed,
          u.id,
        ],
      );
      if (movedSpace)
        await c.query('UPDATE spaces SET home_page_id = NULL WHERE id = $1 AND home_page_id = ANY($2)', [
          page.space_id,
          moved,
        ]);
      if (changed.length > 0) {
        await this.settings.audit(c, 'page.updated', u.id, {
          spaceId: toSpaceId,
          subject: pageUrn(this.cfg.org, id),
          detail: { changed },
        });
      }
      return rows[0];
    });
    if (movedSpace) {
      // The page takes its new space's rights: swap the `space` tuple of the page and of every sub-page.
      await this.rights.delete(
        moved.map((pid) => ({
          user: spaceObject(page.space_id),
          relation: 'space',
          object: pageObject(pid),
        })),
      );
      await this.rights.write(
        moved.map((pid) => ({ user: spaceObject(toSpaceId), relation: 'space', object: pageObject(pid) })),
      );
    }
    if (patch.ownerId && patch.ownerId !== page.owner_id) {
      await this.rights.delete([
        { user: `user:${page.owner_id}`, relation: 'author', object: pageObject(id) },
      ]);
      await this.rights.write([
        { user: `user:${patch.ownerId}`, relation: 'author', object: pageObject(id) },
      ]);
    }
    if (changed.length > 0) await this.content.flushEvents(id);
    return this.dto(u, updated);
  }

  /** The page and every page below it (not trashed). */
  async subtree(id: string, c?: PoolClient): Promise<string[]> {
    const runner = (c ?? this.db.pool) as Pick<PoolClient, 'query'>;
    const q = runner.query<{ id: string }>(
      `WITH RECURSIVE down AS (
         SELECT id FROM pages WHERE id = $1
         UNION SELECT p.id FROM pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
       ) SELECT id FROM down`,
      [id],
    );
    return (await q).rows.map((r) => r.id);
  }

  // ---- trash ----

  async trash(u: AuthUser, id: string): Promise<void> {
    const { page } = await this.load(u, id, 'edit');
    if (page.deleted_at) return;
    await this.db.tx(async (c) => {
      const sub = await this.subtree(id, c);
      await c.query(
        'UPDATE pages SET deleted_at = now(), deleted_by = $2, trash_root = $3 WHERE id = ANY($1) AND deleted_at IS NULL',
        [sub, u.id, id],
      );
      await c.query('UPDATE spaces SET home_page_id = NULL WHERE home_page_id = ANY($1)', [sub]);
      const urn = pageUrn(this.cfg.org, id);
      await this.outbox.add(
        c,
        'app.tunako.notes.page.trashed',
        urn,
        {
          pageUrn: urn,
          spaceUrn: spaceUrn(this.cfg.org, page.space_id),
          title: page.title,
          actorId: u.id,
          descendants: sub.length - 1,
          refs: [],
        },
        u.id,
      );
      await this.settings.audit(c, 'page.deleted', u.id, {
        spaceId: page.space_id,
        subject: urn,
        detail: { descendants: sub.length - 1 },
      });
    });
  }

  async restore(u: AuthUser, id: string) {
    const { page } = await this.load(u, id, 'view').catch(async (err) => {
      // An organization admin restores from the trash of any shared space, as the trash list says.
      const row = UUID.test(id)
        ? (await this.db.query<PageRow>('SELECT * FROM pages WHERE id = $1', [id])).rows[0]
        : undefined;
      const sp = row
        ? await this.db.query<{ kind: string }>('SELECT kind FROM spaces WHERE id = $1', [row.space_id])
        : null;
      if (row && sp?.rows[0] && sp.rows[0].kind !== 'personal' && (await this.rights.isAdmin(u.id)))
        return { page: row, space: null as never };
      throw err;
    });
    if (!page.deleted_at) return this.dto(u, page);
    if (!(await this.rights.can(u.id, 'edit', page.space_id)) && !(await this.rights.isAdmin(u.id)))
      throw new ForbiddenException('not allowed');
    const space = await this.spaces.row(page.space_id);
    if (!space) throw new ConflictException('the space was deleted');
    const root = page.trash_root ?? page.id;
    const restored = await this.db.tx(async (c) => {
      const group = await c.query<{ id: string }>(
        'UPDATE pages SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1 RETURNING id',
        [root],
      );
      // A parent that is gone, or still in the trash for another reason, leaves the page at the root of the space.
      await c.query(
        `UPDATE pages p SET parent_id = NULL WHERE p.id = $1 AND p.parent_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM pages q WHERE q.id = p.parent_id AND q.deleted_at IS NULL)`,
        [root],
      );
      const { rows } = await c.query<PageRow>('SELECT * FROM pages WHERE id = $1', [id]);
      const urn = pageUrn(this.cfg.org, root);
      const rootRow = (await c.query<PageRow>('SELECT * FROM pages WHERE id = $1', [root])).rows[0];
      await this.outbox.add(
        c,
        'app.tunako.notes.page.restored',
        urn,
        {
          pageUrn: urn,
          spaceUrn: spaceUrn(this.cfg.org, page.space_id),
          title: rootRow?.title ?? page.title,
          actorId: u.id,
          descendants: Math.max(0, group.rows.length - 1),
          refs: [],
        },
        u.id,
      );
      await this.settings.audit(c, 'page.restored', u.id, { spaceId: page.space_id, subject: urn });
      return rows[0];
    });
    return this.dto(u, restored);
  }

  async trashList(u: AuthUser, spaceId: string | undefined, limit: number, cursor?: string) {
    const settings = await this.settings.get();
    const admin = await this.rights.isAdmin(u.id);
    const { rows } = await this.db.query<PageRow & { space_name: string }>(
      `SELECT p.*, s.name AS space_name FROM pages p JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NOT NULL AND p.trash_root = p.id AND ($1::uuid IS NULL OR p.space_id = $1)
         AND ($2::timestamptz IS NULL OR p.deleted_at < $2) ORDER BY p.deleted_at DESC LIMIT 500`,
      [spaceId ?? null, cursor ? new Date(cursor) : null],
    );
    // Editor of the space, the author of a personal page, or an organization admin (names only: never a personal space).
    const spaceIds = [...new Set(rows.map((r) => r.space_id))];
    const canEdit = new Map<string, boolean>();
    for (const s of spaceIds) canEdit.set(s, await this.rights.can(u.id, 'edit', s));
    const personal = new Set(
      (
        await this.db.query<{ id: string }>(
          "SELECT id FROM spaces WHERE kind = 'personal' AND id = ANY($1)",
          [spaceIds],
        )
      ).rows.map((r) => r.id),
    );
    const visible = rows.filter((r) => canEdit.get(r.space_id) || (admin && !personal.has(r.space_id)));
    const items = visible.slice(0, limit).map((r) => ({
      page: this.summary(r),
      spaceName: r.space_name,
      deletedBy: r.deleted_by ?? '',
      deletedAt: (r.deleted_at as Date).toISOString(),
      daysLeft: Math.max(
        0,
        Math.ceil(
          settings.retention.trashDays - (Date.now() - (r.deleted_at as Date).getTime()) / 86_400_000,
        ),
      ),
    }));
    return { items, nextCursor: visible.length > limit ? items[items.length - 1].deletedAt : null };
  }

  /** The trash delay is over: the page is gone for good and the others are told. */
  async purge(trashDays: number): Promise<number> {
    const { rows } = await this.db.query<{ id: string; space_id: string }>(
      `SELECT id, space_id FROM pages WHERE deleted_at < now() - ($1 || ' days')::interval`,
      [String(trashDays)],
    );
    if (rows.length === 0) return 0;
    await this.db.tx(async (c) => {
      for (const p of rows) await this.outbox.addDeleted(c, pageUrn(this.cfg.org, p.id));
      await c.query('DELETE FROM pages WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    });
    await this.rights.delete(
      rows.map((p) => ({ user: spaceObject(p.space_id), relation: 'space', object: pageObject(p.id) })),
    );
    return rows.length;
  }

  // ---- listings ----

  async tree(u: AuthUser, spaceId: string, q?: string) {
    await this.spaces.viewable(u, spaceId);
    const search = q?.trim() ? tsquery(q) : null;
    const { rows } = await this.db.query<PageRow>(
      `SELECT id, space_id, parent_id, title, icon, kind, position, left(markdown, 600) AS markdown, author_id, last_editor_id, updated_at
       FROM pages WHERE space_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR search @@ to_tsquery('french', f_unaccent($2)))
       ORDER BY position, lower(title)`,
      [spaceId, search],
    );
    return rows.map((p) => this.summary(p));
  }

  async list(
    u: AuthUser,
    f: { linkedTo?: string; kind?: string; authorId?: string; limit: number; cursor?: string },
  ) {
    const spaces = [...(await this.rights.viewableSpaces(u.id))];
    const cur = f.cursor
      ? (JSON.parse(Buffer.from(f.cursor, 'base64url').toString()) as { at: string; id: string })
      : null;
    const { rows } = await this.db.query<PageRow>(
      `SELECT p.id, p.space_id, p.parent_id, p.title, p.icon, p.kind, p.position, left(p.markdown, 600) AS markdown, p.author_id, p.last_editor_id, p.updated_at
       FROM pages p JOIN spaces s ON s.id = p.space_id
       WHERE p.space_id = ANY($1) AND p.deleted_at IS NULL AND s.deleted_at IS NULL
         AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM page_relations r WHERE r.page_id = p.id AND r.urn = $2))
         AND ($3::text IS NULL OR p.kind = $3) AND ($4::text IS NULL OR p.author_id = $4)
         AND ($5::timestamptz IS NULL OR (p.updated_at, p.id) < ($5, $6::uuid))
       ORDER BY p.updated_at DESC, p.id DESC LIMIT $7`,
      [
        spaces,
        f.linkedTo ?? null,
        f.kind ?? null,
        f.authorId ?? null,
        cur?.at ?? null,
        cur?.id ?? null,
        f.limit + 1,
      ],
    );
    const items = rows.slice(0, f.limit).map((p) => this.summary(p));
    const last = rows[f.limit - 1];
    return {
      items,
      nextCursor:
        rows.length > f.limit && last
          ? Buffer.from(JSON.stringify({ at: last.updated_at.toISOString(), id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }

  async recents(u: AuthUser, limit: number) {
    const spaces = await this.rights.viewableSpaces(u.id);
    const { rows } = await this.db.query<PageRow>(
      `SELECT p.id, p.space_id, p.parent_id, p.title, p.icon, p.kind, p.position, left(p.markdown, 600) AS markdown, p.author_id, p.last_editor_id, p.updated_at
       FROM recents r JOIN pages p ON p.id = r.page_id WHERE r.user_id = $1 AND p.deleted_at IS NULL AND p.space_id = ANY($2)
       ORDER BY r.at DESC LIMIT $3`,
      [u.id, spaces, limit],
    );
    return rows.map((p) => this.summary(p));
  }

  async search(
    u: AuthUser,
    f: { q: string; spaceId?: string; authorId?: string; from?: string; to?: string; limit: number },
  ) {
    const query = tsquery(f.q);
    if (!query) return [];
    let spaces = await this.rights.viewableSpaces(u.id);
    if (f.spaceId) spaces = spaces.filter((s) => s === f.spaceId);
    const { rows } = await this.db.query<PageRow & { space_name: string; snippet: string }>(
      `SELECT p.id, p.space_id, p.title, p.updated_at, s.name AS space_name,
         ts_headline('french', f_unaccent(regexp_replace(p.markdown, '[#>*_|]', ' ', 'g')), to_tsquery('french', f_unaccent($1)),
           'StartSel=<mark>, StopSel=</mark>, MaxFragments=1, MaxWords=30, MinWords=12') AS snippet
       FROM pages p JOIN spaces s ON s.id = p.space_id
       WHERE p.space_id = ANY($2) AND p.deleted_at IS NULL AND s.deleted_at IS NULL AND p.search @@ to_tsquery('french', f_unaccent($1))
         AND ($3::text IS NULL OR p.author_id = $3) AND ($4::timestamptz IS NULL OR p.updated_at >= $4) AND ($5::timestamptz IS NULL OR p.updated_at <= $5)
       ORDER BY ts_rank(p.search, to_tsquery('french', f_unaccent($1))) DESC, p.updated_at DESC LIMIT $6`,
      [query, spaces, f.authorId ?? null, f.from ?? null, f.to ?? null, f.limit],
    );
    return rows.map((r) => ({
      pageId: r.id,
      urn: pageUrn(this.cfg.org, r.id),
      title: r.title,
      spaceId: r.space_id,
      spaceName: r.space_name,
      excerpt: r.snippet.slice(0, 280),
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  // ---- links ----

  async links(u: AuthUser, id: string) {
    const { page } = await this.load(u, id);
    const urn = pageUrn(this.cfg.org, id);
    const spaces = await this.rights.viewableSpaces(u.id);
    const back = await this.db.query<PageRow>(
      `SELECT DISTINCT ON (p.id) p.id, p.space_id, p.parent_id, p.title, p.icon, p.kind, p.position, left(p.markdown, 600) AS markdown, p.author_id, p.last_editor_id, p.updated_at
       FROM page_links l JOIN pages p ON p.id = l.page_id
       WHERE l.to_urn = $1 AND l.kind = 'link' AND p.deleted_at IS NULL AND p.space_id = ANY($2) AND p.id <> $3`,
      [urn, spaces, page.id],
    );
    const refs = await this.db.query<{ to_urn: string; kind: string }>(
      "SELECT to_urn, kind FROM page_links WHERE page_id = $1 AND NOT (kind = 'link' AND to_urn LIKE '%:notes:page:%') ORDER BY kind, to_urn",
      [id],
    );
    const relations = await this.db.query<{ urn: string; rel: string }>(
      'SELECT urn, rel FROM page_relations WHERE page_id = $1 ORDER BY rel, urn',
      [id],
    );
    return {
      backlinks: back.rows.map((p) => ({ ...this.summary(p), excerpt: excerptAround(p.markdown, urn) })),
      references: refs.rows.map((r) => ({ urn: r.to_urn, rel: r.kind === 'link' ? 'card' : r.kind })),
      relations: relations.rows,
    };
  }

  async setRelations(u: AuthUser, id: string, list: Array<{ urn: string; rel: string }>, token?: string) {
    const { page } = await this.load(u, id, 'edit');
    if (!Array.isArray(list) || list.length > 50) throw new BadRequestException('at most 50 relations');
    for (const r of list) {
      if (!parseUrn(r.urn) || !['account', 'project', 'event', 'source', 'other'].includes(r.rel))
        throw new BadRequestException('invalid relation');
      if (!(await this.mayView(u, r.urn, token))) throw new ForbiddenException('you may not see this object');
    }
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM page_relations WHERE page_id = $1', [id]);
      for (const r of list)
        await c.query(
          'INSERT INTO page_relations (page_id, urn, rel) VALUES ($1, $2, $3) ON CONFLICT (page_id, urn) DO UPDATE SET rel = EXCLUDED.rel',
          [id, r.urn, r.rel],
        );
      await c.query(
        `UPDATE pages SET event_dirty = true, event_changed = (SELECT array(SELECT DISTINCT unnest(event_changed || ARRAY['content']))), event_editors = (SELECT array(SELECT DISTINCT unnest(event_editors || ARRAY[$2]))) WHERE id = $1`,
        [id, u.id],
      );
    });
    await this.content.flushEvents(page.id);
    return (
      await this.db.query<{ urn: string; rel: string }>(
        'SELECT urn, rel FROM page_relations WHERE page_id = $1 ORDER BY rel, urn',
        [id],
      )
    ).rows;
  }

  /** May this person see the object a URN points to? OpenFGA when the model knows the type, else the owning app's card. */
  async mayView(u: AuthUser, urn: string, token?: string): Promise<boolean> {
    const p = parseUrn(urn);
    if (!p) return false;
    if (await this.fga.canView(u.id, urn)) return true;
    if (!token || p.app === 'notes') return false;
    const res = await this.peers.call(
      p.app as AppName,
      token,
      'GET',
      `/api/refs/describe?urn=${encodeURIComponent(urn)}`,
    );
    return res?.status === 200;
  }
}

interface MailEvent {
  title: string;
  description?: string | null;
  start: string;
  end: string;
  attendees?: Array<{ userId?: string; email?: string; name?: string }>;
}
interface EventInfo {
  id: string;
  urn: string;
  title: string;
  description: string | null;
  start: string;
  end: string;
  participants: NonNullable<MeetingInfo['participants']>;
}

/** Words of a search box as a Postgres prefix query: "remise fid" finds "remise fidélité". */
export function tsquery(q: string): string | null {
  const words = q.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length ? words.map((w) => `${w}:*`).join(' & ') : null;
}

/** The text around the link to `urn`, for the "Pages qui citent celle-ci" panel. */
function excerptAround(md: string, urn: string): string {
  const i = md.indexOf(urn);
  if (i < 0) return excerptOf(md, 120);
  return `…${plainText(md.slice(Math.max(0, i - 90), i + urn.length + 90)).slice(0, 140)}…`;
}

export type { Summary };
