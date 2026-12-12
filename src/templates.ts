import { BadRequestException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { UUID } from './model';
import { SettingsStore } from './settings';

export interface TemplateInput {
  name: string;
  kind: 'meeting' | 'one-to-one' | 'retrospective' | 'client-meeting' | 'incident' | 'custom';
  description?: string;
  markdown: string;
  active?: boolean;
}

interface TemplateRow {
  id: string;
  name: string;
  kind: string;
  description: string;
  markdown: string;
  builtin: boolean;
  active: boolean;
  used_count: number;
}

const BUILTIN: TemplateInput[] = [
  {
    name: 'Réunion',
    kind: 'meeting',
    description: 'Ordre du jour, décisions, actions',
    markdown:
      '## Ordre du jour\n\n{{agenda}}\n\n## Notes prises\n\n- \n\n## Décisions\n\n> [!INFO] **Décision.** \n\n## Actions\n\n- [ ] \n',
  },
  {
    name: 'Un à un',
    kind: 'one-to-one',
    description: 'Points précédents, sujets, actions',
    markdown:
      '## Points depuis la dernière fois\n\n- \n\n## Sujets du jour\n\n{{agenda}}\n\n## Actions\n\n- [ ] \n',
  },
  {
    name: 'Rétrospective',
    kind: 'retrospective',
    description: 'Ce qui a marché, à améliorer, actions',
    markdown: '## Ce qui a bien marché\n\n- \n\n## Ce qui est à améliorer\n\n- \n\n## Actions\n\n- [ ] \n',
  },
  {
    name: 'Rendez-vous client',
    kind: 'client-meeting',
    description: 'Contexte, besoins, suites, compte CRM lié',
    markdown: '## Contexte\n\n{{agenda}}\n\n## Besoins exprimés\n\n- \n\n## Suites à donner\n\n- [ ] \n',
  },
  {
    name: 'Incident',
    kind: 'incident',
    description: 'Chronologie, cause, correctif, prévention',
    markdown: '## Chronologie\n\n- \n\n## Cause\n\n\n\n## Correctif\n\n\n\n## Prévention\n\n- [ ] \n',
  },
];

/** `{{title}}`, `{{date}}`, `{{participants}}` and `{{agenda}}` are the only placeholders of a template. */
export function fill(
  markdown: string,
  v: { title: string; date: string; participants: string; agenda: string },
): string {
  return markdown
    .replaceAll('{{title}}', v.title)
    .replaceAll('{{date}}', v.date)
    .replaceAll('{{participants}}', v.participants)
    .replaceAll('{{agenda}}', v.agenda);
}

@Injectable()
export class Templates implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
  ) {}

  /** The built-in templates exist from the first boot; one the admin edited or switched off is left alone. */
  async onModuleInit(): Promise<void> {
    await this.db.ready();
    for (const t of BUILTIN) {
      await this.db.query(
        `INSERT INTO templates (name, kind, description, markdown, builtin)
         SELECT $1, $2, $3, $4, true WHERE NOT EXISTS (SELECT 1 FROM templates WHERE builtin AND kind = $2)`,
        [t.name, t.kind, t.description, t.markdown],
      );
    }
  }

  private dto(t: TemplateRow) {
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      description: t.description,
      markdown: t.markdown,
      active: t.active,
      builtin: t.builtin,
      usedCount: t.used_count,
    };
  }

  async list(includeInactive = false) {
    const { rows } = await this.db.query<TemplateRow>(
      'SELECT * FROM templates WHERE active OR $1 ORDER BY builtin DESC, name',
      [includeInactive],
    );
    return rows.map((t) => this.dto(t));
  }

  async find(id: string): Promise<TemplateRow> {
    const { rows } = UUID.test(id)
      ? await this.db.query<TemplateRow>('SELECT * FROM templates WHERE id = $1 AND active', [id])
      : { rows: [] };
    if (!rows[0]) throw new BadRequestException('unknown template');
    return rows[0];
  }

  markUsed(id: string) {
    return this.db.query('UPDATE templates SET used_count = used_count + 1 WHERE id = $1', [id]);
  }

  private check(input: TemplateInput) {
    if (!input?.name?.trim() || typeof input.markdown !== 'string')
      throw new BadRequestException('a name and a text are required');
    if (input.markdown.length > 65536) throw new BadRequestException('the template is too long');
  }

  async create(actorId: string, input: TemplateInput) {
    this.check(input);
    const { rows } = await this.db.query<TemplateRow>(
      'INSERT INTO templates (name, kind, description, markdown, active) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [
        input.name.trim(),
        input.kind ?? 'custom',
        input.description ?? '',
        input.markdown,
        input.active ?? true,
      ],
    );
    await this.settings.audit(this.db, 'template.changed', actorId, {
      subject: rows[0].id,
      detail: { name: rows[0].name, change: 'created' },
    });
    return this.dto(rows[0]);
  }

  async update(actorId: string, id: string, input: TemplateInput) {
    this.check(input);
    const { rows } = UUID.test(id)
      ? await this.db.query<TemplateRow>(
          'UPDATE templates SET name = $2, description = $3, markdown = $4, active = $5, kind = CASE WHEN builtin THEN kind ELSE $6 END WHERE id = $1 RETURNING *',
          [
            id,
            input.name.trim(),
            input.description ?? '',
            input.markdown,
            input.active ?? true,
            input.kind ?? 'custom',
          ],
        )
      : { rows: [] };
    if (!rows[0]) throw new NotFoundException('unknown template');
    await this.settings.audit(this.db, 'template.changed', actorId, {
      subject: id,
      detail: { name: rows[0].name, change: 'updated' },
    });
    return this.dto(rows[0]);
  }

  async remove(actorId: string, id: string): Promise<void> {
    const { rows } = UUID.test(id)
      ? await this.db.query<TemplateRow>('SELECT * FROM templates WHERE id = $1', [id])
      : { rows: [] };
    if (!rows[0]) throw new NotFoundException('unknown template');
    if (rows[0].builtin)
      throw new BadRequestException('a built-in template can be switched off, not deleted');
    await this.db.query('DELETE FROM templates WHERE id = $1', [id]);
    await this.settings.audit(this.db, 'template.changed', actorId, {
      subject: id,
      detail: { name: rows[0].name, change: 'deleted' },
    });
  }
}
