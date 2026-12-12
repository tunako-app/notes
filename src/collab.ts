import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus } from '@hocuspocus/server';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Db, Revocations, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { WebSocketServer } from 'ws';
import { NOTES_CONFIG, type NotesConfig } from './config';
import { Content } from './content';
import { markdownToYDoc, replaceInDoc, yDocToMarkdown } from './dialect/markdown';
import { LiveSessions } from './live';
import { UUID } from './model';
import { Rights } from './rights';

interface Ctx {
  userId: string;
  token: string;
}

/**
 * Live editing: a Hocuspocus server on `/collab`, one Yjs document per page. The Yjs state is only a session
 * cache. It is built from the page's Markdown when the first editor connects, and written back as Markdown (a
 * new version, through `Content.write`) shortly after the last keystroke and whenever the session ends. So the
 * Markdown is always the truth: a page can be read, searched and exported with no Yjs at all.
 */
@Injectable()
export class Collab implements OnModuleInit, OnModuleDestroy {
  private readonly jwks;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  readonly hocuspocus: Hocuspocus<Ctx>;
  /** Connections per (page, user), to know when somebody has really left. */
  private readonly open = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly rights: Rights,
    private readonly content: Content,
    private readonly live: LiveSessions,
    private readonly revocations: Revocations,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
    @Inject(NOTES_CONFIG) notes: NotesConfig,
  ) {
    this.jwks = createRemoteJWKSet(new URL(cfg.oidcJwksUrl));
    this.hocuspocus = new Hocuspocus<Ctx>({
      quiet: true,
      debounce: notes.collabDebounceMs,
      maxDebounce: notes.collabMaxDebounceMs,
      onAuthenticate: (d) => this.authenticate(d.token, d.documentName, d.connectionConfig),
      onTokenSync: async (d) => {
        // A token that is about to expire is replaced by the provider: check the new one like the first.
        await this.authenticate(d.token, d.documentName, d.connectionConfig);
      },
      onLoadDocument: async (d) => {
        const { rows } = await this.db.query<{ markdown: string }>(
          'SELECT markdown FROM pages WHERE id = $1',
          [d.documentName],
        );
        return markdownToYDoc(rows[0]?.markdown ?? '');
      },
      onStoreDocument: async (d) => {
        const ctx = d.lastContext as Ctx | undefined;
        await this.content.write({
          pageId: d.documentName,
          markdown: yDocToMarkdown(d.document),
          editorId: ctx?.userId ?? 'system',
          token: ctx?.token,
          fromLive: true,
        });
      },
      connected: async (d) => {
        const ctx = d.context as Ctx;
        const key = `${d.documentName}:${ctx.userId}`;
        this.open.set(key, (this.open.get(key) ?? 0) + 1);
        // Somebody who only reads is not "modifying" the page.
        if (!d.connectionConfig.readOnly) this.live.join(d.documentName, ctx.userId);
      },
      onDisconnect: async (d) => {
        const ctx = d.context as Ctx;
        const key = `${d.documentName}:${ctx.userId}`;
        const left = (this.open.get(key) ?? 1) - 1;
        if (left <= 0) this.open.delete(key);
        else this.open.set(key, left);
        this.live.leave(d.documentName, ctx.userId, left > 0);
      },
    });
  }

  onModuleInit(): void {
    this.live.setApplier((pageId, markdown, userId) => this.apply(pageId, markdown, userId));
  }

  async onModuleDestroy(): Promise<void> {
    this.hocuspocus.flushPendingStores();
    this.hocuspocus.closeConnections();
    // An upgraded socket keeps the HTTP server open: end every one before it closes.
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }

  /** Takes the WebSocket upgrades of `/collab` on the HTTP server Nest listens with. */
  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!(req.url ?? '').startsWith('/collab')) return;
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        // Hocuspocus 4 does not read the socket itself: the transport hands it each message and the close.
        const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, {
          headers: req.headers as Record<string, string>,
        });
        const connection = this.hocuspocus.handleConnection(ws as never, request);
        ws.on('message', (data: Buffer) => connection.handleMessage(new Uint8Array(data)));
        ws.on('pong', () => connection.touch());
        const ping = setInterval(() => ws.ping(), 15_000);
        ws.on('close', (code: number, reason: Buffer) => {
          clearInterval(ping);
          connection.handleClose({ code, reason: reason.toString() });
        });
      });
    });
  }

  /** Who is this, and may they open this page? A reader gets a read only connection. */
  private async authenticate(token: string, pageId: string, config: { readOnly: boolean }): Promise<Ctx> {
    let sub: string;
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.cfg.oidcIssuer,
        audience: this.cfg.oidcResource,
      });
      if (!payload.sub) throw new Error('no sub');
      if (
        this.revocations.isRevoked(
          payload.sub,
          typeof payload.sid === 'string' ? payload.sid : undefined,
          payload.iat,
        )
      )
        throw new Error('revoked');
      sub = payload.sub;
    } catch {
      throw new Error('unauthorized');
    }
    const { rows } = UUID.test(pageId)
      ? await this.db.query<{ space_id: string; deleted_at: Date | null; archived: boolean }>(
          'SELECT p.space_id, p.deleted_at, s.archived FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id = $1',
          [pageId],
        )
      : { rows: [] };
    const page = rows[0];
    if (!page || !(await this.rights.can(sub, 'view', page.space_id))) throw new Error('forbidden');
    // A page in the trash, or in the archived space of somebody who left, is not edited any more.
    if (page.deleted_at || page.archived) throw new Error('gone');
    config.readOnly = !(await this.rights.can(sub, 'edit', page.space_id));
    return { userId: sub, token };
  }

  /** `PUT /content` and a restore while somebody is editing: one Yjs transaction, merged for everybody. */
  async apply(pageId: string, markdown: string, userId: string): Promise<boolean> {
    if (!this.hocuspocus.documents.has(pageId)) return false;
    const direct = await this.hocuspocus.openDirectConnection(pageId, { userId, token: '' });
    try {
      await direct.transact((doc) => replaceInDoc(doc, markdown));
    } finally {
      await direct.disconnect();
    }
    return true;
  }
}
