import {
  BadRequestException,
  Body,
  Controller,
  createParamDecorator,
  Delete,
  type ExecutionContext,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { Apps, type AuthUser, CurrentUser, Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { Response } from 'express';
import { Actions } from './actions';
import { Comments } from './comments';
import { Content, MAX_MARKDOWN } from './content';
import { Exports } from './exports';
import { LiveSessions } from './live';
import type { Settings } from './model';
import { type PageCreate, Pages } from './pages';
import { Rights } from './rights';
import { SettingsStore } from './settings';
import { type Grant, Spaces } from './spaces';
import { type TemplateInput, Templates } from './templates';

/** The raw bearer token of the request, for the calls Notes makes to other apps as the caller. */
const Token = createParamDecorator((_d: unknown, ctx: ExecutionContext): string => {
  const h =
    ctx.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>().headers.authorization ??
    '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
});

const int = (v: string | undefined, def: number, min: number, max: number) => {
  const n = v === undefined ? def : Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new BadRequestException(`expected an integer from ${min} to ${max}`);
  return n;
};

const ver = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new BadRequestException('version must be a positive integer');
  return n;
};

/** Routes only: every rule lives in the services. */
@Controller()
export class NotesController {
  constructor(
    private readonly db: Db,
    private readonly apps: Apps,
    private readonly rights: Rights,
    private readonly spaces: Spaces,
    private readonly pages: Pages,
    private readonly content: Content,
    private readonly comments: Comments,
    private readonly actions: Actions,
    private readonly templates: Templates,
    private readonly settings: SettingsStore,
    private readonly exports: Exports,
    private readonly live: LiveSessions,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  @Get('config')
  async config(@CurrentUser() u: AuthUser) {
    const s = await this.settings.get();
    return {
      canCreateSpace: await this.spaces.canCreate(u),
      driveAvailable: this.apps.isEnabled('drive'),
      maxAttachmentBytes: s.maxAttachmentBytes,
      trashDays: s.retention.trashDays,
      collabUrl: `${this.cfg.appUrls.notes.replace(/^http/, 'ws')}/collab`,
      tasksAvailable: this.apps.isEnabled('tasks'),
      mailAvailable: this.apps.isEnabled('mail'),
    };
  }

  // ---- spaces ----

  @Get('spaces')
  listSpaces(@CurrentUser() u: AuthUser, @Query('all') all?: string) {
    return this.spaces.list(u, all === 'true');
  }

  @Post('spaces')
  createSpace(@CurrentUser() u: AuthUser, @Body() b: Parameters<Spaces['create']>[1]) {
    return this.spaces.create(u, b);
  }

  @Get('spaces/:id')
  getSpace(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.spaces.get(u, id);
  }

  @Patch('spaces/:id')
  updateSpace(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: Parameters<Spaces['update']>[2],
  ) {
    return this.spaces.update(u, id, b);
  }

  @Delete('spaces/:id')
  @HttpCode(204)
  async deleteSpace(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.spaces.remove(u, id);
  }

  @Get('spaces/:id/permissions')
  getPermissions(@CurrentUser() u: AuthUser, @Param('id') id: string, @Token() t: string) {
    return this.spaces.permissions(u, id, t);
  }

  @Put('spaces/:id/permissions')
  setPermissions(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: { restricted: boolean; grants: Grant[] },
    @Token() t: string,
  ) {
    return this.spaces.setPermissions(u, id, b, t);
  }

  @Get('spaces/:id/pages')
  spacePages(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('q') q?: string) {
    return this.pages.tree(u, id, q);
  }

  // ---- pages ----

  @Get('pages')
  listPages(
    @CurrentUser() u: AuthUser,
    @Query('linkedTo') linkedTo?: string,
    @Query('kind') kind?: string,
    @Query('authorId') authorId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (kind && !['page', 'meeting', 'quick'].includes(kind)) throw new BadRequestException('unknown kind');
    return this.pages.list(u, { linkedTo, kind, authorId, limit: int(limit, 30, 1, 100), cursor });
  }

  @Post('pages')
  createPage(@CurrentUser() u: AuthUser, @Body() b: PageCreate, @Token() t: string) {
    return this.pages.create(u, b, t);
  }

  @Get('pages/:id')
  async getPage(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Headers('if-none-match') inm: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const page = await this.pages.get(u, id);
    const etag = `"${page.version}"`;
    res.setHeader('ETag', etag);
    // The version is the validator: a client that already has it is told so, not sent the text again.
    if (inm === etag || inm === String(page.version)) {
      res.status(304);
      return;
    }
    return page;
  }

  @Patch('pages/:id')
  updatePage(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: Parameters<Pages['update']>[2]) {
    return this.pages.update(u, id, b);
  }

  @Delete('pages/:id')
  @HttpCode(204)
  async trashPage(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.pages.trash(u, id);
  }

  @Put('pages/:id/content')
  async putContent(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: { markdown: string; baseVersion?: number },
    @Token() t: string,
  ) {
    if (typeof b?.markdown !== 'string') throw new BadRequestException('markdown is required');
    if (b.markdown.length > MAX_MARKDOWN) throw new BadRequestException({ error: 'too large', status: 413 });
    const { page } = await this.pages.load(u, id, 'edit');
    if (page.deleted_at) throw new BadRequestException('the page is in the trash');
    // Somebody is editing live: the text is merged into their session, so a stale base version does not matter.
    const live = this.live.active(id);
    if (!live && b.baseVersion !== undefined && b.baseVersion !== page.version)
      throw this.content.stale(page.version);
    await this.content.write({ pageId: id, markdown: b.markdown, editorId: u.id, token: t });
    return this.pages.get(u, id);
  }

  @Post('pages/:id/restore')
  @HttpCode(200)
  restorePage(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.pages.restore(u, id);
  }

  @Get('trash')
  trash(
    @CurrentUser() u: AuthUser,
    @Query('spaceId') spaceId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.pages.trashList(u, spaceId, int(limit, 50, 1, 100), cursor);
  }

  @Get('pages/:id/links')
  links(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.pages.links(u, id);
  }

  @Put('pages/:id/relations')
  relations(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: Array<{ urn: string; rel: string }>,
    @Token() t: string,
  ) {
    return this.pages.setRelations(u, id, b, t);
  }

  // ---- comments ----

  @Get('pages/:id/comments')
  listComments(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('resolved') resolved?: string) {
    return this.comments.list(u, id, resolved === undefined ? undefined : resolved === 'true');
  }

  @Post('pages/:id/comments')
  addComment(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: Parameters<Comments['add']>[2]) {
    return this.comments.add(u, id, b);
  }

  @Patch('comments/:id')
  editComment(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { text: string }) {
    return this.comments.edit(u, id, b?.text);
  }

  @Delete('comments/:id')
  @HttpCode(204)
  async deleteComment(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.comments.remove(u, id);
  }

  @Put('comments/:id/resolved')
  resolve(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { resolved: boolean }) {
    return this.comments.resolve(u, id, b?.resolved === true);
  }

  // ---- versions ----

  @Get('pages/:id/versions')
  async versions(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.pages.load(u, id);
    return this.content.list(id, int(limit, 50, 1, 200), cursor);
  }

  @Get('pages/:id/versions/:version')
  async version(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('version') v: string) {
    await this.pages.load(u, id);
    return this.content.get(id, ver(v));
  }

  @Get('pages/:id/versions/:version/diff')
  async diff(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('version') v: string,
    @Query('against') against?: string,
  ) {
    await this.pages.load(u, id);
    return this.content.diff(id, ver(v), against === undefined ? undefined : ver(against));
  }

  @Post('pages/:id/versions/:version/restore')
  @HttpCode(200)
  async restoreVersion(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('version') v: string,
    @Token() t: string,
  ) {
    await this.pages.load(u, id, 'edit');
    await this.content.restoreVersion(id, ver(v), u.id, t);
    return this.pages.get(u, id);
  }

  // ---- actions ----

  @Get('pages/:id/actions')
  listActions(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.actions.list(u, id);
  }

  @Post('pages/:id/actions/:actionId/send')
  @HttpCode(200)
  sendAction(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('actionId') a: string,
    @Body() b: Parameters<Actions['send']>[3],
    @Token() t: string,
  ) {
    return this.actions.send(u, id, a, b ?? {}, t);
  }

  @Post('pages/:id/actions/:actionId/ignore')
  @HttpCode(200)
  ignoreAction(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('actionId') a: string) {
    return this.actions.ignore(u, id, a);
  }

  // ---- around the pages ----

  @Get('me/recents')
  recents(@CurrentUser() u: AuthUser, @Query('limit') limit?: string) {
    return this.pages.recents(u, int(limit, 20, 1, 50));
  }

  @Get('templates')
  async listTemplates(@CurrentUser() u: AuthUser, @Query('all') all?: string) {
    // `all` shows the switched-off ones too, for the admin screen that has to be able to switch them back on.
    if (all === 'true') await this.rights.requireAdmin(u);
    return this.templates.list(all === 'true');
  }

  @Get('search')
  search(
    @CurrentUser() u: AuthUser,
    @Query('q') q: string,
    @Query('spaceId') spaceId?: string,
    @Query('authorId') authorId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    if (!q?.trim()) throw new BadRequestException('q is required');
    for (const d of [from, to])
      if (d && Number.isNaN(Date.parse(d))) throw new BadRequestException('invalid date');
    return this.pages.search(u, { q, spaceId, authorId, from, to, limit: int(limit, 20, 1, 100) });
  }

  // ---- export ----

  @Post('exports')
  @HttpCode(202)
  startExport(
    @CurrentUser() u: AuthUser,
    @Body() b: { spaceId?: string; all?: boolean },
    @Token() t: string,
  ) {
    return this.exports.start(u, b ?? {}, t);
  }

  @Get('exports/:id')
  getExport(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.exports.get(u, id);
  }

  /** The ZIP of an export made without Drive (what `downloadUrl` points to). */
  @Get('exports/:id/download')
  async download(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { name, zip } = await this.exports.download(u, id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    return new StreamableFile(zip);
  }

  // ---- admin ----

  @Get('admin/settings')
  async getSettings(@CurrentUser() u: AuthUser) {
    await this.rights.requireAdmin(u);
    return this.settings.get();
  }

  @Put('admin/settings')
  async setSettings(@CurrentUser() u: AuthUser, @Body() b: Settings) {
    await this.rights.requireAdmin(u);
    return this.settings.set(b, u.id);
  }

  @Post('admin/templates')
  async createTemplate(@CurrentUser() u: AuthUser, @Body() b: TemplateInput) {
    await this.rights.requireAdmin(u);
    return this.templates.create(u.id, b);
  }

  @Put('admin/templates/:id')
  async updateTemplate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: TemplateInput) {
    await this.rights.requireAdmin(u);
    return this.templates.update(u.id, id, b);
  }

  @Delete('admin/templates/:id')
  @HttpCode(204)
  async deleteTemplate(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.rights.requireAdmin(u);
    await this.templates.remove(u.id, id);
  }

  @Get('admin/audit')
  async audit(
    @CurrentUser() u: AuthUser,
    @Query('type') type?: string,
    @Query('actorId') actorId?: string,
    @Query('spaceId') spaceId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.rights.requireAdmin(u);
    const n = int(limit, 50, 1, 200);
    const before = cursor ? JSON.parse(Buffer.from(cursor, 'base64url').toString()) : null;
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      type: string;
      actor_id: string;
      subject: string | null;
      detail: object;
    }>(
      `SELECT id, at, type, actor_id, subject, detail FROM audit
       WHERE ($1::text IS NULL OR type = $1 OR type LIKE $1 || '.%') AND ($2::text IS NULL OR actor_id = $2) AND ($3::text IS NULL OR space_id::text = $3)
         AND ($4::timestamptz IS NULL OR at >= $4) AND ($5::timestamptz IS NULL OR at <= $5)
         AND ($6::timestamptz IS NULL OR (at, id) < ($6, $7::uuid))
       ORDER BY at DESC, id DESC LIMIT $8`,
      [
        type ?? null,
        actorId ?? null,
        spaceId ?? null,
        from ?? null,
        to ?? null,
        before?.at ?? null,
        before?.id ?? null,
        n + 1,
      ],
    );
    const items = rows.slice(0, n).map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      type: r.type,
      actorId: r.actor_id,
      subject: r.subject,
      detail: r.detail,
    }));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        rows.length > n && last
          ? Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString('base64url')
          : null,
    };
  }
}
