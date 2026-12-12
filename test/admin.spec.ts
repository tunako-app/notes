import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { employee, startNotes, type TestNotes, team, waitFor } from './helpers';

let n: TestNotes;
let space: string;

beforeAll(async () => {
  n = await startNotes();
  await n.member('root', { admin: true });
  for (const u of ['alice', 'bob']) await n.member(u);
  await n.publish('app.tunako.id.team.created', team('commerce'), {
    teamUrn: team('commerce'),
    name: 'Commerce',
    origin: 'people',
    refs: [],
  } as never);
  await n.inTeam('alice', 'commerce');
  space = (await n.get<Array<{ id: string; name: string }>>('alice', '/api/spaces')).body.find(
    (s) => s.name === 'Commerce',
  )?.id as string;
});
afterAll(() => n.stop());

type Page = { id: string; urn: string; title: string; markdown: string; spaceId: string };
// biome-ignore lint/suspicious/noExplicitAny: the settings are read field by field in the assertions
type Settings = Record<string, any>;

describe('templates and quick notes', () => {
  it('has the five built-in templates, fills the placeholders, and counts the use', async () => {
    const list = await n.get<Array<{ id: string; kind: string; builtin: boolean; usedCount: number }>>(
      'bob',
      '/api/templates',
    );
    expect(list.body.map((t) => t.kind).sort()).toEqual([
      'client-meeting',
      'incident',
      'meeting',
      'one-to-one',
      'retrospective',
    ]);
    const tpl = list.body.find((t) => t.kind === 'one-to-one') as { id: string };
    const page = await n.post<Page>('alice', '/api/pages', {
      kind: 'meeting',
      spaceId: space,
      title: 'Un à un avec Bob',
      templateId: tpl.id,
      meeting: { participants: [{ userId: 'bob', name: 'Bob' }] },
    });
    expect(page.body.markdown).toContain('## Points depuis la dernière fois');
    expect(
      (await n.get<Array<{ id: string; usedCount: number }>>('alice', '/api/templates')).body.find(
        (t) => t.id === tpl.id,
      )?.usedCount,
    ).toBe(1);
    expect(
      (
        await n.post('alice', '/api/pages', {
          kind: 'page',
          spaceId: space,
          templateId: '00000000-0000-4000-8000-000000000000',
        })
      ).status,
    ).toBe(400);
  });

  it('files a quick note in "Mes notes" with no space given', async () => {
    await n.publish('app.tunako.people.employee.joined', employee('e2'), {
      employeeUrn: employee('e2'),
      userId: 'bob',
      name: 'Bob',
      jobTitle: 'x',
      teamUrn: null,
      managerId: null,
      startDate: '2026-12-14',
      refs: [],
    } as never);
    const note = await n.post<Page & { kind: string }>('bob', '/api/pages', {
      kind: 'quick',
      markdown: 'Penser à rappeler Verdier.',
    });
    expect(note.status).toBe(201);
    expect(note.body.kind).toBe('quick');
    const mine = (await n.get<Array<{ id: string; kind: string }>>('bob', '/api/spaces')).body.find(
      (s) => s.kind === 'personal',
    );
    expect(note.body.spaceId).toBe(mine?.id);
    expect((await n.get('alice', `/api/pages/${note.body.id}`)).status).toBe(403);
    expect((await n.get<{ items: unknown[] }>('bob', '/api/pages?kind=quick')).body.items).toHaveLength(1);
  });
});

describe('the arrival checklist', () => {
  it('makes a Bienvenue page of the company space from an arrival project, whose lines are its tasks', async () => {
    const project = 'urn:tunako:acme:tasks:project:pr1';
    await n.publish('app.tunako.tasks.project.created', project, {
      projectUrn: project,
      name: 'Arrivée de Carol',
      kind: 'project',
      ownerId: 'alice',
      purpose: 'arrival',
      refs: [],
    } as never);
    await n.publish('app.tunako.tasks.project.created', project, {
      projectUrn: project,
      name: 'Arrivée de Carol',
      kind: 'project',
      ownerId: 'alice',
      purpose: 'arrival',
      refs: [],
    } as never);
    const company = (await n.get<Array<{ id: string; kind: string }>>('bob', '/api/spaces')).body.find(
      (s) => s.kind === 'company',
    ) as { id: string };
    const pages = (
      await n.get<Array<{ id: string; title: string }>>('bob', `/api/spaces/${company.id}/pages`)
    ).body;
    expect(pages.map((p) => p.title)).toEqual(['Bienvenue : Arrivée de Carol']);
    await n.publish('app.tunako.tasks.task.created', 'urn:tunako:acme:tasks:task:a1', {
      taskUrn: 'urn:tunako:acme:tasks:task:a1',
      title: 'Préparer le poste',
      createdBy: 'people',
      projectUrn: project,
      refs: [],
    } as never);
    const page = (await n.get<Page>('bob', `/api/pages/${pages[0].id}`)).body;
    expect(page.markdown).toContain(project);
    expect(page.markdown).toContain('- [ ] Préparer le poste urn:tunako:acme:tasks:task:a1');
    await n.publish('app.tunako.tasks.task.completed', 'urn:tunako:acme:tasks:task:a1', {
      taskUrn: 'urn:tunako:acme:tasks:task:a1',
      title: 'x',
      completedBy: 'alice',
      refs: [],
    } as never);
    expect((await n.get<Page>('bob', `/api/pages/${pages[0].id}`)).body.markdown).toContain(
      '- [x] Préparer le poste',
    );
  });
});

describe('admin settings, templates and journal', () => {
  it('keeps the screens to admins', async () => {
    for (const [m, p] of [
      ['get', '/api/admin/settings'],
      ['get', '/api/admin/audit'],
    ] as const)
      expect((await n[m]('bob', p)).status).toBe(403);
    expect(
      (await n.post('bob', '/api/admin/templates', { name: 'x', kind: 'custom', markdown: 'x' })).status,
    ).toBe(403);
    expect((await n.get('bob', '/api/templates?all=true')).status).toBe(403);
  });

  it('validates and saves the settings, and journals the change', async () => {
    const cur = (await n.get<Settings>('root', '/api/admin/settings')).body;
    expect(cur).toMatchObject({
      spaceCreation: 'leads',
      retention: { trashDays: 30, versionMonths: 12, archivedPages: 'space' },
      defaultRights: { teamOwnerGroup: 'editor', teamEveryone: 'reader', companyEveryone: 'reader' },
    });
    expect(
      (await n.put('root', '/api/admin/settings', { ...cur, retention: { ...cur.retention, trashDays: 0 } }))
        .status,
    ).toBe(400);
    expect((await n.put('root', '/api/admin/settings', { ...cur, maxAttachmentBytes: -1 })).status).toBe(400);
    const saved = await n.put<Settings>('root', '/api/admin/settings', {
      ...cur,
      spaceCreation: 'everyone',
      retention: { ...cur.retention, trashDays: 7 },
    });
    expect(saved.body.retention.trashDays).toBe(7);
    expect(
      (await n.get<{ trashDays: number; canCreateSpace: boolean }>('bob', '/api/config')).body,
    ).toMatchObject({ trashDays: 7, canCreateSpace: true });
    const audit = await n.get<{ items: Array<{ type: string; actorId: string }> }>(
      'root',
      '/api/admin/audit?type=settings.changed',
    );
    expect(audit.body.items[0]).toMatchObject({ type: 'settings.changed', actorId: 'root' });
    // Back to a sensible rule for the rest.
    await n.put('root', '/api/admin/settings', { ...cur });
  });

  it('adds, edits, switches off and deletes a template, and refuses to delete a built-in one', async () => {
    const made = await n.post<{ id: string; builtin: boolean }>('root', '/api/admin/templates', {
      name: 'Visite chantier',
      kind: 'custom',
      markdown: '## {{title}}\n\n{{participants}}',
    });
    expect(made.status).toBe(201);
    const page = await n.post<Page>('alice', '/api/pages', {
      kind: 'page',
      spaceId: space,
      title: 'Chantier Morel',
      templateId: made.body.id,
    });
    expect(page.body.markdown).toBe('## Chantier Morel\n\n');
    await n.put('root', `/api/admin/templates/${made.body.id}`, {
      name: 'Visite chantier',
      kind: 'custom',
      markdown: 'x',
      active: false,
    });
    expect(
      (await n.get<Array<{ id: string }>>('bob', '/api/templates')).body.some((t) => t.id === made.body.id),
    ).toBe(false);
    expect(
      (await n.get<Array<{ id: string }>>('root', '/api/templates?all=true')).body.some(
        (t) => t.id === made.body.id,
      ),
    ).toBe(true);
    expect((await n.del('root', `/api/admin/templates/${made.body.id}`)).status).toBe(204);
    const builtin = (await n.get<Array<{ id: string; builtin: boolean }>>('bob', '/api/templates')).body.find(
      (t) => t.builtin,
    ) as { id: string };
    expect((await n.del('root', `/api/admin/templates/${builtin.id}`)).status).toBe(400);
    const types = (
      await n.get<{ items: Array<{ type: string }> }>('root', '/api/admin/audit?type=template')
    ).body.items.map((i) => i.type);
    expect(types).toContain('template.changed');
  });
});

describe('export as Markdown', () => {
  it('zips the pages like the tree, turns page links into relative paths, and keeps out what the caller cannot read', async () => {
    const doc = (await n.post<{ id: string }>('root', '/api/spaces', { name: 'Documentation', kind: 'team' }))
      .body.id;
    await n.put('root', `/api/spaces/${doc}/permissions`, {
      restricted: false,
      grants: [
        { subjectType: 'user', subjectId: 'alice', role: 'editor' },
        { subjectType: 'organization', subjectId: 'acme', role: 'reader' },
        { subjectType: 'user', subjectId: 'root', role: 'admin' },
      ],
    });
    space = doc;
    const guide = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Guide',
        markdown: 'Bienvenue.',
      })
    ).body;
    const cond = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Conditions',
        parentId: guide.id,
        markdown: `Voir [le guide](${guide.urn}) et [ailleurs](urn:tunako:acme:notes:page:00000000-0000-4000-8000-000000000000).`,
      })
    ).body;
    expect(cond.id).toBeTruthy();
    expect((await n.post('bob', '/api/exports', { spaceId: space })).status).toBe(202); // bob reads the space
    expect((await n.post('bob', '/api/exports', { all: true })).status).toBe(403);
    expect((await n.post('alice', '/api/exports', {})).status).toBe(400);
    expect((await n.post('alice', '/api/exports', { all: true, spaceId: space })).status).toBe(400);
    const job = await n.post<{ id: string }>('alice', '/api/exports', { spaceId: space });
    expect(job.status).toBe(202);
    await waitFor(
      async () =>
        (await n.get<{ status: string }>('alice', `/api/exports/${job.body.id}`)).body.status === 'done',
    );
    const done = (
      await n.get<{ pageCount: number; downloadUrl: string; fileUrn: string | null }>(
        'alice',
        `/api/exports/${job.body.id}`,
      )
    ).body;
    expect(done).toMatchObject({ pageCount: 2, fileUrn: null });
    expect((await n.get('bob', `/api/exports/${job.body.id}`)).status).toBe(403);
    const dl = await n.get<Buffer>('alice', `/api/exports/${job.body.id}/download`);
    expect(dl.status).toBe(200);
    const files = unzipSync(new Uint8Array(dl.body));
    expect(Object.keys(files).sort()).toEqual(['Guide.md', 'Guide/Conditions.md']);
    const text = (name: string) => new TextDecoder().decode(files[name]);
    expect(text('Guide.md')).toBe('# Guide\n\nBienvenue.\n');
    // From Guide/Conditions.md the guide is one level up; a page that is not in the export keeps its label.
    expect(text('Guide/Conditions.md')).toBe('# Conditions\n\nVoir [le guide](../Guide.md) et ailleurs.\n');
    const audit = (await n.get<{ items: Array<{ type: string }> }>('root', '/api/admin/audit?type=export'))
      .body.items;
    expect(audit.length).toBeGreaterThan(0);
  });

  it('exports every space for an admin and never a personal one', async () => {
    const job = await n.post<{ id: string }>('root', '/api/exports', { all: true });
    await waitFor(
      async () =>
        (await n.get<{ status: string }>('root', `/api/exports/${job.body.id}`)).body.status === 'done',
    );
    const dl = await n.get<Buffer>('root', `/api/exports/${job.body.id}/download`);
    const names = Object.keys(unzipSync(new Uint8Array(dl.body)));
    expect(names.some((x) => x.startsWith('Commerce/'))).toBe(true);
    expect(names.some((x) => x.includes('Mes notes'))).toBe(false);
  });
});
