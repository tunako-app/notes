import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthUser,
  type Card,
  type CardProvider,
  Db,
  Fga,
  ForbiddenRefError,
  MissingRefError,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';
import { excerptOf } from './analysis';
import { UUID } from './model';

/**
 * Cards for `notes:space` and `notes:page`. Built by the kit module, so it only injects kit providers. OpenFGA
 * answers FIRST: a person who may not view the object gets a restricted card (no title, no preview) whether it
 * exists or not. Not even an organization admin reads a restricted space through here.
 */
@Injectable()
export class NotesCards implements CardProvider {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async describe(urn: string, user: AuthUser): Promise<Card> {
    const p = parseUrn(urn);
    if (!p || (p.type !== 'page' && p.type !== 'space')) throw new MissingRefError();
    if (!(await this.fga.check(`user:${user.id}`, 'viewer', `${p.type}:${p.id}`)))
      throw new ForbiddenRefError();
    if (!UUID.test(p.id)) throw new MissingRefError();
    const url = `${this.cfg.appUrls.notes}/r/${urn}`;
    if (p.type === 'space') {
      const { rows } = await this.db.query<{ name: string; kind: string; deleted_at: Date | null }>(
        'SELECT name, kind, deleted_at FROM spaces WHERE id = $1',
        [p.id],
      );
      if (!rows[0]) throw new MissingRefError();
      return {
        urn,
        app: 'notes',
        type: 'space',
        title: rows[0].name,
        url,
        subtitle: 'Espace',
        state: rows[0].deleted_at ? 'deleted' : 'available',
      };
    }
    const { rows } = await this.db.query<{
      title: string;
      markdown: string;
      deleted_at: Date | null;
      space_name: string;
      kind: string;
    }>(
      'SELECT p.title, left(p.markdown, 2000) AS markdown, p.deleted_at, s.name AS space_name, p.kind FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id = $1',
      [p.id],
    );
    const page = rows[0];
    if (!page) throw new MissingRefError();
    // A trashed page answers 200 with state `deleted`: the card says "page supprimée" and offers the restore.
    return {
      urn,
      app: 'notes',
      type: 'page',
      title: page.title,
      url,
      subtitle: page.kind === 'meeting' ? `Note de réunion, ${page.space_name}` : page.space_name,
      state: page.deleted_at ? 'deleted' : 'available',
      ...(page.deleted_at ? {} : { preview: excerptOf(page.markdown, 280) }),
    };
  }
}
