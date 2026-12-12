import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type AuthUser, Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { mentionsIn, plainText } from './analysis';
import { UUID } from './model';
import { Pages } from './pages';
import { Rights } from './rights';
import { pageUrn } from './urns';

interface CommentRow {
  id: string;
  thread_id: string;
  page_id: string;
  author_id: string;
  text: string;
  mentions: string[];
  unreachable: string[];
  edited_at: Date | null;
  created_at: Date;
}
interface ThreadRow {
  id: string;
  page_id: string;
  anchor: { quote: string; prefix?: string; suffix?: string } | null;
  resolved: boolean;
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Comments on a passage of a page, answers in the same thread, @mentions. */
@Injectable()
export class Comments {
  constructor(
    private readonly db: Db,
    private readonly pages: Pages,
    private readonly rights: Rights,
    private readonly outbox: Outbox,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private dto(c: CommentRow, former = false) {
    return {
      id: c.id,
      threadId: c.thread_id,
      pageId: c.page_id,
      authorId: c.author_id,
      ...(former ? { former: true } : {}),
      text: c.text,
      mentions: c.mentions,
      unreachable: c.unreachable,
      editedAt: c.edited_at ? c.edited_at.toISOString() : null,
      createdAt: c.created_at.toISOString(),
    };
  }

  async list(u: AuthUser, pageId: string, resolved?: boolean) {
    const { page } = await this.pages.load(u, pageId);
    const threads = await this.db.query<ThreadRow>(
      'SELECT id, page_id, anchor, resolved FROM comment_threads WHERE page_id = $1 AND ($2::boolean IS NULL OR resolved = $2) ORDER BY created_at',
      [pageId, resolved ?? null],
    );
    const comments = await this.db.query<CommentRow>(
      'SELECT * FROM comments WHERE page_id = $1 ORDER BY created_at',
      [pageId],
    );
    const text = flat(plainText(page.markdown));
    const out = threads.rows.map((t) => {
      const quote = t.anchor?.quote ? flat(plainText(t.anchor.quote)) : '';
      const at = quote ? text.indexOf(quote) : -1;
      return {
        at,
        thread: {
          id: t.id,
          pageId: t.page_id,
          ...(t.anchor ? { anchor: t.anchor } : {}),
          resolved: t.resolved,
          orphaned: Boolean(quote) && at < 0,
          comments: comments.rows.filter((c) => c.thread_id === t.id).map((c) => this.dto(c)),
        },
      };
    });
    // In the order of the anchors in the text; a passage that is gone goes last.
    return out
      .sort((a, b) => (a.at < 0 ? Infinity : a.at) - (b.at < 0 ? Infinity : b.at))
      .map((x) => x.thread);
  }

  async add(
    u: AuthUser,
    pageId: string,
    input: { text: string; threadId?: string; anchor?: { quote: string; prefix?: string; suffix?: string } },
  ) {
    const { page } = await this.pages.load(u, pageId, 'comment');
    if (page.deleted_at) throw new NotFoundException('the page is in the trash');
    const text = input.text?.trim();
    if (!text || text.length > 4000)
      throw new BadRequestException('a comment of 1 to 4000 characters is required');
    if (!input.threadId && !input.anchor) throw new BadRequestException('neither an anchor nor a thread');
    const mentioned = mentionsIn(text);
    const reachable: string[] = [];
    const unreachable: string[] = [];
    for (const m of mentioned)
      ((await this.rights.can(m, 'view', page.space_id)) ? reachable : unreachable).push(m);

    const comment = await this.db.tx(async (c) => {
      let threadId = input.threadId;
      let parent: string | null = null;
      if (threadId) {
        const t = UUID.test(threadId)
          ? await c.query<{ id: string }>('SELECT id FROM comment_threads WHERE id = $1 AND page_id = $2', [
              threadId,
              pageId,
            ])
          : { rows: [] };
        if (!t.rows[0]) throw new NotFoundException('unknown thread');
        parent =
          (
            await c.query<{ id: string }>(
              'SELECT id FROM comments WHERE thread_id = $1 ORDER BY created_at LIMIT 1',
              [threadId],
            )
          ).rows[0]?.id ?? null;
      } else {
        threadId = (
          await c.query<{ id: string }>(
            'INSERT INTO comment_threads (page_id, anchor) VALUES ($1, $2) RETURNING id',
            [pageId, JSON.stringify(input.anchor)],
          )
        ).rows[0].id;
      }
      const { rows } = await c.query<CommentRow>(
        'INSERT INTO comments (thread_id, page_id, author_id, text, mentions, unreachable) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [threadId, pageId, u.id, text, reachable, unreachable],
      );
      const urn = pageUrn(this.cfg.org, pageId);
      await this.outbox.add(
        c,
        'app.tunako.notes.comment.created',
        urn,
        {
          pageUrn: urn,
          commentId: rows[0].id,
          parentCommentId: parent,
          authorId: u.id,
          text,
          mentions: reachable,
          refs: [],
        },
        u.id,
      );
      return rows[0];
    });
    return this.dto(comment);
  }

  private async mine(commentId: string): Promise<{ c: CommentRow; spaceId: string }> {
    const { rows } = UUID.test(commentId)
      ? await this.db.query<CommentRow & { space_id: string }>(
          'SELECT c.*, p.space_id FROM comments c JOIN pages p ON p.id = c.page_id WHERE c.id = $1',
          [commentId],
        )
      : { rows: [] };
    if (!rows[0]) throw new ForbiddenException('not allowed');
    return { c: rows[0], spaceId: rows[0].space_id };
  }

  async edit(u: AuthUser, commentId: string, text: string) {
    const { c } = await this.mine(commentId);
    if (c.author_id !== u.id) throw new ForbiddenException('only the author may edit a comment');
    const body = text?.trim();
    if (!body || body.length > 4000)
      throw new BadRequestException('a comment of 1 to 4000 characters is required');
    const { rows } = await this.db.query<CommentRow>(
      'UPDATE comments SET text = $2, mentions = $3, edited_at = now() WHERE id = $1 RETURNING *',
      [commentId, body, mentionsIn(body).filter((m) => c.mentions.includes(m))],
    );
    return this.dto(rows[0]);
  }

  async remove(u: AuthUser, commentId: string): Promise<void> {
    const { c, spaceId } = await this.mine(commentId);
    if (c.author_id !== u.id && !(await this.rights.can(u.id, 'admin', spaceId)))
      throw new ForbiddenException('not allowed');
    const first = (
      await this.db.query<{ id: string }>(
        'SELECT id FROM comments WHERE thread_id = $1 ORDER BY created_at LIMIT 1',
        [c.thread_id],
      )
    ).rows[0];
    // The first comment is the thread: without it the answers have nothing to answer.
    if (first?.id === commentId)
      await this.db.query('DELETE FROM comment_threads WHERE id = $1', [c.thread_id]);
    else await this.db.query('DELETE FROM comments WHERE id = $1', [commentId]);
  }

  async resolve(u: AuthUser, commentId: string, resolved: boolean) {
    const { c, spaceId } = await this.mine(commentId);
    await this.rights.require(u, 'comment', spaceId);
    await this.db.query('UPDATE comment_threads SET resolved = $2 WHERE id = $1', [c.thread_id, resolved]);
    const all = await this.list(u, c.page_id);
    return all.find((t) => t.id === c.thread_id);
  }
}
