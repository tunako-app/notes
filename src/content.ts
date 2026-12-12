import { ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { lineDiff, mentionsIn, refsIn, summarize, taskStates } from './analysis';
import { NOTES_CONFIG, type NotesConfig } from './config';
import { LiveSessions } from './live';
import type { PageRow } from './model';
import { Peers } from './peers';
import { pageUrn, spaceUrn } from './urns';

export const MAX_MARKDOWN = 1_048_576;

export interface WriteInput {
  pageId: string;
  markdown: string;
  editorId: string;
  /** The editor's token: ticking a task line in the text then ticks the task in Tasks, as them. */
  token?: string;
  title?: string;
  /** A restore always makes a history entry of its own. */
  forceVersion?: boolean;
  /** The write comes from the live session itself: nothing to hand back to it. */
  fromLive?: boolean;
}

const rel = (kind: string) => (kind === 'attachment' ? 'attachment' : 'mentions');

/**
 * The one place the Markdown of a page is written: the API, a live session, a restore and the actions panel all
 * come through here, so versions, links, mentions, task checkboxes and the page.updated event are always in step.
 */
@Injectable()
export class Content {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly live: LiveSessions,
    private readonly peers: Peers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
    @Inject(NOTES_CONFIG) private readonly notes: NotesConfig,
  ) {}

  /** What the text cites, stored so backlinks and "which pages cite this task" are one indexed query. */
  async replaceLinks(c: PoolClient, pageId: string, markdown: string): Promise<void> {
    await c.query('DELETE FROM page_links WHERE page_id = $1', [pageId]);
    for (const r of refsIn(markdown, this.cfg.org)) {
      await c.query(
        'INSERT INTO page_links (page_id, to_urn, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [pageId, r.urn, r.kind],
      );
    }
  }

  /** Refs of an event: every object the page cites, plus what it was set to be about. */
  async refsOf(pageId: string): Promise<Array<{ urn: string; rel: 'mentions' | 'source' | 'attachment' }>> {
    const links = await this.db.query<{ to_urn: string; kind: string }>(
      'SELECT to_urn, kind FROM page_links WHERE page_id = $1',
      [pageId],
    );
    const relations = await this.db.query<{ urn: string; rel: string }>(
      'SELECT urn, rel FROM page_relations WHERE page_id = $1',
      [pageId],
    );
    const out = new Map<string, { urn: string; rel: 'mentions' | 'source' | 'attachment' }>();
    for (const l of links.rows)
      out.set(l.to_urn, { urn: l.to_urn, rel: rel(l.kind) as 'mentions' | 'attachment' });
    for (const r of relations.rows)
      out.set(r.urn, { urn: r.urn, rel: r.rel === 'event' ? 'source' : 'mentions' });
    return [...out.values()];
  }

  /** Writes the new Markdown. Returns the page, unchanged when the text is the same. */
  async write(input: WriteInput): Promise<PageRow> {
    const { page, changed, before } = await this.db.tx(async (c) => {
      const cur = await c.query<PageRow>('SELECT * FROM pages WHERE id = $1 FOR UPDATE', [input.pageId]);
      const old = cur.rows[0];
      if (!old) throw new NotFoundException('unknown page');
      const titleChanged = input.title !== undefined && input.title !== old.title;
      if (input.markdown === old.markdown && !titleChanged)
        return { page: old, changed: false, before: old.markdown };
      const mentions = mentionsIn(input.markdown).filter((m) => !mentionsIn(old.markdown).includes(m));
      const textChanged = input.markdown !== old.markdown;
      const { rows } = await c.query<PageRow>(
        `UPDATE pages SET markdown = $2, title = COALESCE($3, title), version = version + $4, last_editor_id = $5, updated_at = now(),
           event_dirty = true,
           event_editors = (SELECT array(SELECT DISTINCT unnest(event_editors || ARRAY[$5]))),
           event_changed = (SELECT array(SELECT DISTINCT unnest(event_changed || $6::text[]))),
           event_mentions = (SELECT array(SELECT DISTINCT unnest(event_mentions || $7::text[])))
         WHERE id = $1 RETURNING *`,
        [
          input.pageId,
          input.markdown,
          titleChanged ? input.title : null,
          textChanged ? 1 : 0,
          input.editorId,
          [...(textChanged ? ['content'] : []), ...(titleChanged ? ['title'] : [])],
          mentions,
        ],
      );
      const page = rows[0];
      if (textChanged) {
        await this.snapshot(c, page, old.markdown, input);
        await this.replaceLinks(c, page.id, page.markdown);
      }
      await c.query(
        'INSERT INTO recents (user_id, page_id) VALUES ($1, $2) ON CONFLICT (user_id, page_id) DO UPDATE SET at = now()',
        [input.editorId, page.id],
      );
      return { page, changed: true, before: old.markdown };
    });
    if (!changed) return page;
    if (!input.fromLive) await this.live.apply(page.id, page.markdown, input.editorId).catch(() => false);
    if (input.token) void this.syncTasks(before, page.markdown, input.token);
    await this.flushEvents(page.id);
    return page;
  }

  /**
   * History: one entry per run of edits less than `snapshotMs` apart, so a session of typing is one version. The
   * entry takes the new number, which keeps `pages.version` and the newest entry equal.
   */
  private async snapshot(c: PoolClient, page: PageRow, before: string, input: WriteInput): Promise<void> {
    const { rows } = await c.query<{
      version: number;
      markdown: string;
      updated_at: Date;
      author_ids: string[];
    }>(
      'SELECT version, markdown, updated_at, author_ids FROM page_versions WHERE page_id = $1 ORDER BY version DESC LIMIT 1',
      [page.id],
    );
    const latest = rows[0];
    // The creation entry (version 1) is never folded into: "Création de la page" stays as the starting point.
    if (
      latest &&
      latest.version > 1 &&
      !input.forceVersion &&
      Date.now() - latest.updated_at.getTime() < this.notes.snapshotMs
    ) {
      const base = await c.query<{ markdown: string }>(
        'SELECT markdown FROM page_versions WHERE page_id = $1 AND version < $2 ORDER BY version DESC LIMIT 1',
        [page.id, latest.version],
      );
      await c.query(
        `UPDATE page_versions SET version = $3, title = $4, markdown = $5, updated_at = now(), summary = $6,
           author_ids = (SELECT array(SELECT DISTINCT unnest(author_ids || ARRAY[$7]))) WHERE page_id = $1 AND version = $2`,
        [
          page.id,
          latest.version,
          page.version,
          page.title,
          page.markdown,
          summarize(base.rows[0]?.markdown ?? '', page.markdown),
          input.editorId,
        ],
      );
      return;
    }
    await c.query(
      'INSERT INTO page_versions (page_id, version, title, markdown, author_ids, summary) VALUES ($1, $2, $3, $4, $5, $6)',
      [page.id, page.version, page.title, page.markdown, [input.editorId], summarize(before, page.markdown)],
    );
  }

  /** The first version of a page (called inside the creating transaction). */
  async firstVersion(c: PoolClient, page: PageRow, authorId: string): Promise<void> {
    await c.query(
      'INSERT INTO page_versions (page_id, version, title, markdown, author_ids, summary) VALUES ($1, $2, $3, $4, $5, $6)',
      [page.id, page.version, page.title, page.markdown, [authorId], 'Création de la page'],
    );
    await this.replaceLinks(c, page.id, page.markdown);
  }

  /** A checkbox that carries a task URN is the task: ticking it in the text completes (or reopens) it in Tasks. */
  private async syncTasks(before: string, after: string, token: string): Promise<void> {
    const was = taskStates(before);
    for (const [urn, done] of taskStates(after)) {
      if (was.get(urn) === undefined || was.get(urn) === done) continue;
      const id = urn.split(':').pop();
      await this.peers.call('tasks', token, 'POST', `/api/tasks/${id}/${done ? 'complete' : 'reopen'}`, {});
    }
  }

  // ---- page.updated, at most once a minute per page ----

  /** Publishes the held-back updates that are due. With `pageId`, only that page (right after a write). */
  async flushEvents(pageId?: string): Promise<number> {
    const { rows } = await this.db.query<
      PageRow & { event_editors: string[]; event_changed: string[]; event_mentions: string[] }
    >(
      `SELECT * FROM pages WHERE event_dirty AND deleted_at IS NULL AND ($1::uuid IS NULL OR id = $1)
         AND (last_event_at IS NULL OR last_event_at < now() - ($2 || ' milliseconds')::interval) ORDER BY updated_at`,
      [pageId ?? null, String(this.notes.eventMs)],
    );
    for (const p of rows) {
      const refs = await this.refsOf(p.id);
      await this.db.tx(async (c) => {
        const fresh = await c.query(
          "UPDATE pages SET event_dirty = false, event_editors = '{}', event_changed = '{}', event_mentions = '{}', last_event_at = now() WHERE id = $1 AND event_dirty RETURNING 1",
          [p.id],
        );
        if (!fresh.rows[0]) return;
        const urn = pageUrn(this.cfg.org, p.id);
        await this.outbox.add(
          c,
          'app.tunako.notes.page.updated',
          urn,
          {
            pageUrn: urn,
            spaceUrn: spaceUrn(this.cfg.org, p.space_id),
            title: p.title,
            changed: (p.event_changed.length ? p.event_changed : ['content']) as ['content'],
            editorIds: p.event_editors,
            version: p.version,
            ...(p.event_mentions.length ? { mentions: p.event_mentions } : {}),
            ...(p.event_changed.includes('content') || p.event_changed.length === 0
              ? { textContent: p.markdown.slice(0, 8192) }
              : {}),
            refs,
          },
          p.last_editor_id,
        );
      });
    }
    return rows.length;
  }

  // ---- versions ----

  async list(pageId: string, limit: number, cursor?: string) {
    const page = (
      await this.db.query<{ version: number }>('SELECT version FROM pages WHERE id = $1', [pageId])
    ).rows[0];
    const before = cursor ? Number(cursor) : 2147483647;
    const { rows } = await this.db.query<{
      version: number;
      created_at: Date;
      updated_at: Date;
      author_ids: string[];
      summary: string | null;
    }>(
      'SELECT version, created_at, updated_at, author_ids, summary FROM page_versions WHERE page_id = $1 AND version < $2 ORDER BY version DESC LIMIT $3',
      [pageId, before, limit + 1],
    );
    const items = rows.slice(0, limit).map((v) => ({
      version: v.version,
      createdAt: v.updated_at.toISOString(),
      authorIds: v.author_ids,
      summary: v.summary,
      current: v.version === page.version,
    }));
    return { items, nextCursor: rows.length > limit ? String(items[items.length - 1].version) : null };
  }

  async get(pageId: string, version: number) {
    const { rows } = await this.db.query<{
      version: number;
      title: string;
      markdown: string;
      updated_at: Date;
      author_ids: string[];
    }>(
      'SELECT version, title, markdown, updated_at, author_ids FROM page_versions WHERE page_id = $1 AND version = $2',
      [pageId, version],
    );
    if (!rows[0]) throw new NotFoundException('unknown or pruned version');
    const v = rows[0];
    return {
      version: v.version,
      title: v.title,
      markdown: v.markdown,
      createdAt: v.updated_at.toISOString(),
      authorIds: v.author_ids,
    };
  }

  async diff(pageId: string, version: number, against?: number) {
    const page = (
      await this.db.query<{ version: number }>('SELECT version FROM pages WHERE id = $1', [pageId])
    ).rows[0];
    const to = against ?? page.version;
    const [a, b] = await Promise.all([this.get(pageId, version), this.get(pageId, to)]);
    return { from: version, to, hunks: lineDiff(a.markdown, b.markdown) };
  }

  async restoreVersion(pageId: string, version: number, editorId: string, token?: string): Promise<PageRow> {
    const v = await this.get(pageId, version);
    return this.write({ pageId, markdown: v.markdown, title: v.title, editorId, token, forceVersion: true });
  }

  /** Nightly: history older than the retention goes, except the newest entry of each page. */
  async pruneVersions(months: number | null): Promise<number> {
    if (months === null) return 0;
    const { rowCount } = await this.db.query(
      `DELETE FROM page_versions v WHERE v.updated_at < now() - ($1 || ' months')::interval
         AND v.version < (SELECT max(version) FROM page_versions WHERE page_id = v.page_id)`,
      [String(months)],
    );
    return rowCount ?? 0;
  }

  /** 409 with the current version, for a script that wrote over a stale copy. */
  stale(version: number): HttpException {
    return new ConflictException({ error: 'stale', version });
  }
}
