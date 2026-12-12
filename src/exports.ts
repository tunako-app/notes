import { posix } from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { type AuthUser, Db, parseUrn, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import archiver from 'archiver';
import { mapPageLinks, URN_SRC } from './analysis';
import { type PageRow, UUID } from './model';
import { Peers } from './peers';
import { Rights } from './rights';
import { SettingsStore } from './settings';
import { spaceUrn } from './urns';

interface Job {
  id: string;
  status: 'running' | 'done' | 'failed';
  created_at: Date;
  space_id: string | null;
  page_count: number;
  attachment_count: number;
  file_urn: string | null;
  expires_at: Date | null;
  user_id: string;
  has_zip: boolean;
}

const safe = (s: string) =>
  s
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'Sans titre';

/** Export as Markdown (NOT-054): the pages are already Markdown, the ZIP is them laid out like the tree. */
@Injectable()
export class Exports {
  private readonly log = new Logger('Exports');
  constructor(
    private readonly db: Db,
    private readonly rights: Rights,
    private readonly peers: Peers,
    private readonly settings: SettingsStore,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private dto(j: Job) {
    return {
      id: j.id,
      status: j.status,
      createdAt: j.created_at.toISOString(),
      spaceId: j.space_id,
      pageCount: j.page_count,
      attachmentCount: j.attachment_count,
      fileUrn: j.file_urn,
      // Without Drive the ZIP waits in Notes for a day; the web downloads it with the token.
      downloadUrl: j.has_zip ? `${this.cfg.appUrls.notes}/api/exports/${j.id}/download` : null,
    };
  }

  async start(u: AuthUser, input: { spaceId?: string; all?: boolean }, token: string) {
    if (Boolean(input.spaceId) === Boolean(input.all))
      throw new BadRequestException('give either spaceId or all');
    if (input.all) await this.rights.requireAdmin(u);
    else if (
      !input.spaceId ||
      !UUID.test(input.spaceId) ||
      !(await this.rights.can(u.id, 'view', input.spaceId))
    )
      throw new ForbiddenException('not allowed');
    const { rows } = await this.db.query<Job>(
      `INSERT INTO exports (user_id, space_id) VALUES ($1, $2) RETURNING *, false AS has_zip`,
      [u.id, input.spaceId ?? null],
    );
    await this.settings.audit(this.db, 'export.started', u.id, {
      spaceId: input.spaceId ?? null,
      subject: input.spaceId ? spaceUrn(this.cfg.org, input.spaceId) : null,
      detail: { all: Boolean(input.all) },
    });
    // The job runs in the background; the caller polls it.
    void this.run(rows[0].id, u, Boolean(input.all), input.spaceId, token).catch(async (err) => {
      this.log.error(`export ${rows[0].id} failed: ${(err as Error).message}`);
      await this.db.query("UPDATE exports SET status = 'failed' WHERE id = $1", [rows[0].id]);
    });
    return this.dto(rows[0]);
  }

  async get(u: AuthUser, id: string) {
    const { rows } = UUID.test(id)
      ? await this.db.query<Job>('SELECT *, zip IS NOT NULL AS has_zip FROM exports WHERE id = $1', [id])
      : { rows: [] };
    if (!rows[0]) throw new NotFoundException('unknown export');
    if (rows[0].user_id !== u.id && !(await this.rights.isAdmin(u.id)))
      throw new ForbiddenException('not allowed');
    return this.dto(rows[0]);
  }

  async download(u: AuthUser, id: string): Promise<{ name: string; zip: Buffer }> {
    await this.get(u, id);
    const { rows } = await this.db.query<{ zip: Buffer | null; expires_at: Date | null }>(
      'SELECT zip, expires_at FROM exports WHERE id = $1',
      [id],
    );
    if (!rows[0]?.zip || (rows[0].expires_at && rows[0].expires_at < new Date()))
      throw new NotFoundException('the export is gone');
    return { name: `notes-${id.slice(0, 8)}.zip`, zip: rows[0].zip };
  }

  /** Nightly: a ZIP kept for download is deleted after its day. */
  purge(): Promise<unknown> {
    return this.db.query('UPDATE exports SET zip = NULL WHERE zip IS NOT NULL AND expires_at < now()');
  }

  private async run(
    jobId: string,
    u: AuthUser,
    all: boolean,
    spaceId: string | undefined,
    token: string,
  ): Promise<void> {
    const spaces = await this.spacesToExport(u, all, spaceId);
    const files = new Map<string, string>(); // page id -> path in the ZIP
    const pages: Array<{ p: PageRow; path: string }> = [];
    for (const s of spaces) {
      const { rows } = await this.db.query<PageRow>(
        'SELECT * FROM pages WHERE space_id = $1 AND deleted_at IS NULL ORDER BY position, lower(title)',
        [s.id],
      );
      const used = new Set<string>();
      const place = (p: PageRow, dir: string): void => {
        let name = safe(p.title);
        while (used.has(`${dir}/${name}`.toLowerCase())) name = `${name} (${p.id.slice(0, 4)})`;
        used.add(`${dir}/${name}`.toLowerCase());
        const path = `${dir}/${name}.md`;
        files.set(p.id, path);
        pages.push({ p, path });
        for (const child of rows.filter((r) => r.parent_id === p.id)) place(child, `${dir}/${name}`);
      };
      const ids = new Set(rows.map((r) => r.id));
      // A page whose parent is not in the export (rights, trash) is placed at the root of its space.
      for (const root of rows.filter((r) => !r.parent_id || !ids.has(r.parent_id)))
        place(root, all ? safe(s.name) : '');
    }
    const attachments = new Map<string, string>(); // drive file urn -> path in the ZIP
    const zipBuf = await new Promise<Buffer>((resolve, reject) => {
      const archive = archiver('zip', { zlib: { level: 6 } });
      const chunks: Buffer[] = [];
      archive.on('data', (d: Buffer) => chunks.push(d));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', reject);
      void (async () => {
        for (const { p, path } of pages) {
          let md = mapPageLinks(p.markdown, (urn) => {
            const target = files.get(urn.split(':').pop() as string);
            // A link to a page that is not in the export keeps its label as plain text.
            return target
              ? posix.relative(posix.dirname(path), target).split('/').map(encodeURIComponent).join('/')
              : null;
          });
          md = await this.copyAttachments(md, path, attachments, token, archive);
          archive.append(`# ${p.title}\n\n${md}\n`, { name: path });
        }
        await archive.finalize();
      })().catch(reject);
    });
    const name = `notes-${all ? 'tout' : safe(spaces[0]?.name ?? 'espace')}-${new Date().toISOString().slice(0, 10)}.zip`;
    const fileUrn = await this.toDrive(zipBuf, name, token);
    await this.db.query(
      `UPDATE exports SET status = 'done', page_count = $2, attachment_count = $3, file_urn = $4,
         zip = CASE WHEN $4::text IS NULL THEN $5::bytea ELSE NULL END, expires_at = now() + interval '1 day' WHERE id = $1`,
      [jobId, pages.length, attachments.size, fileUrn, zipBuf],
    );
  }

  private async spacesToExport(u: AuthUser, all: boolean, spaceId?: string) {
    const { rows } = await this.db.query<{ id: string; name: string; kind: string }>(
      'SELECT id, name, kind FROM spaces WHERE deleted_at IS NULL AND ($1::uuid IS NULL OR id = $1) ORDER BY lower(name)',
      [all ? null : spaceId],
    );
    // A whole-Notes export skips what is nobody's to read: personal spaces, and whatever the admin may not view.
    return all
      ? (
          await Promise.all(
            rows
              .filter((s) => s.kind !== 'personal')
              .map(async (s) => ((await this.rights.can(u.id, 'view', s.id)) ? s : null)),
          )
        ).filter((s) => s !== null)
      : rows;
  }

  /** Copies each Drive image or file the page cites into `pieces-jointes/` and points the text at the copy. */
  private async copyAttachments(
    md: string,
    from: string,
    seen: Map<string, string>,
    token: string,
    archive: archiver.Archiver,
  ): Promise<string> {
    const re = new RegExp(`(!?\\[[^\\]]*\\]\\()(${URN_SRC})(\\))`, 'g');
    const found = [...md.matchAll(re)].filter(
      (m) => parseUrn(m[2])?.app === 'drive' && parseUrn(m[2])?.type === 'file',
    );
    for (const m of found) {
      const urn = m[2];
      if (!seen.has(urn)) {
        const id = parseUrn(urn)?.id as string;
        const res = await this.peers.raw('drive', token, `/api/files/${id}/download`);
        if (!res?.ok) continue;
        const ext =
          /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${id}`;
        const path = `pieces-jointes/${id.slice(0, 8)}-${safe(ext)}`;
        archive.append(Buffer.from(await res.arrayBuffer()), { name: path });
        seen.set(urn, path);
      }
    }
    return md.replace(re, (whole, a: string, urn: string, b: string) => {
      const path = seen.get(urn);
      return path ? `${a}${posix.relative(posix.dirname(from), path)}${b}` : whole;
    });
  }

  /** The ZIP in the caller's Drive under "Exports"; null when Drive is off or says no (the job then keeps the file). */
  private async toDrive(zip: Buffer, name: string, token: string): Promise<string | null> {
    if (!this.peers.enabled('drive')) return null;
    const roots = await this.peers.call<Array<{ id: string; spaceKind?: string }>>(
      'drive',
      token,
      'GET',
      '/api/folders',
    );
    const personal = roots?.body?.find((f) => f.spaceKind === 'personal');
    if (!personal) return null;
    const inside = await this.peers.call<Array<{ id: string; name: string }>>(
      'drive',
      token,
      'GET',
      `/api/folders?parentId=${personal.id}`,
    );
    let folderId = inside?.body?.find((f) => f.name === 'Exports')?.id;
    if (!folderId) {
      const made = await this.peers.call<{ id: string }>('drive', token, 'POST', '/api/folders', {
        name: 'Exports',
        parentId: personal.id,
      });
      folderId = made?.body?.id;
    }
    if (!folderId) return null;
    const form = new FormData();
    form.append('name', name);
    form.append('folderId', folderId);
    form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), name);
    const res = await this.peers.raw('drive', token, '/api/files/upload', { method: 'POST', body: form });
    if (res?.status !== 201) return null;
    return ((await res.json()) as { urn?: string }).urn ?? null;
  }
}
