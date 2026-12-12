import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startNotes, type TestNotes, team } from './helpers';

let n: TestNotes;
let commerce: string;
let secret: string;
beforeAll(async () => {
  n = await startNotes({ config: { snapshotMs: 300 } });
  for (const u of ['alice', 'bob', 'carol']) await n.member(u);
  await n.member('root', { admin: true });
  await n.publish('app.tunako.id.team.created', team('commerce'), {
    teamUrn: team('commerce'),
    name: 'Commerce',
    origin: 'people',
    refs: [],
  } as never);
  await n.inTeam('alice', 'commerce');
  const sp = await n.get<Array<{ id: string; name: string }>>('alice', '/api/spaces');
  commerce = sp.body.find((s) => s.name === 'Commerce')?.id as string;
  // bob only reads the team space (organization reader), carol is in nothing special.
  secret = (
    await n.post<{ id: string }>('root', '/api/spaces', { name: 'Direction', kind: 'team', restricted: true })
  ).body.id;
});
afterAll(() => n.stop());

type Page = {
  id: string;
  urn: string;
  title: string;
  version: number;
  markdown: string;
  parentId: string | null;
  spaceId: string;
  can: { edit: boolean; comment: boolean; admin: boolean };
  path: Array<{ title: string }>;
  position: number;
  deletedAt: string | null;
};

const mk = async (user: string, body: object) => {
  const r = await n.post<Page>(user, '/api/pages', { kind: 'page', spaceId: commerce, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};

describe('pages and the tree', () => {
  it('creates a page, refuses a reader, and fills the breadcrumb of a sub-page', async () => {
    const proc = await mk('alice', { title: 'Procédures', markdown: 'Le dossier des procédures.' });
    expect(proc).toMatchObject({
      title: 'Procédures',
      version: 1,
      can: { edit: true, comment: true, admin: false },
    });
    expect(
      (await n.post('bob', '/api/pages', { kind: 'page', spaceId: commerce, title: 'Non' })).status,
    ).toBe(403);
    const devis = await mk('alice', { title: 'Devis', parentId: proc.id });
    expect(devis.path.map((p) => p.title)).toEqual(['Procédures', 'Devis']);
    const bobView = await n.get<Page>('bob', `/api/pages/${devis.id}`);
    expect(bobView.body.can).toEqual({ comment: false, edit: false, admin: false });
    expect(
      (
        await n.post('alice', '/api/pages', {
          kind: 'page',
          spaceId: commerce,
          parentId: '00000000-0000-4000-8000-000000000000',
        })
      ).status,
    ).toBe(404);
    const ev = await n.outbox('app.tunako.notes.page.created');
    expect(ev.at(-1)?.envelope.data).toMatchObject({
      title: 'Devis',
      kind: 'page',
      parentUrn: proc.urn,
      authorId: 'alice',
    });
  });

  it('moves a page, keeps its id, and refuses a move into itself or a descendant', async () => {
    const a = await mk('alice', { title: 'A' });
    const b = await mk('alice', { title: 'B', parentId: a.id });
    const c = await mk('alice', { title: 'C', parentId: b.id });
    expect((await n.patch('alice', `/api/pages/${a.id}`, { parentId: c.id })).status).toBe(400);
    expect((await n.patch('alice', `/api/pages/${b.id}`, { parentId: b.id })).status).toBe(400);
    const moved = await n.patch<Page>('alice', `/api/pages/${c.id}`, { parentId: null, position: 0 });
    expect(moved.body).toMatchObject({ id: c.id, parentId: null, position: 0 });
    const tree = await n.get<Page[]>('alice', `/api/spaces/${commerce}/pages`);
    expect(tree.body.find((p) => p.id === c.id)?.parentId).toBeNull();
    const upd = (await n.outbox('app.tunako.notes.page.updated')).at(-1);
    expect(upd?.envelope.data.changed).toContain('parent');
  });

  it('refuses to open a restricted page to everybody, and moving to another space swaps the rights', async () => {
    const p = await mk('alice', { title: 'Mobile' });
    // alice is no editor of Direction (root created it), so the move is refused for rights.
    expect((await n.patch('alice', `/api/pages/${p.id}`, { spaceId: secret })).status).toBe(403);
    await n.put('root', `/api/spaces/${secret}/permissions`, {
      restricted: true,
      grants: [
        { subjectType: 'user', subjectId: 'alice', role: 'editor' },
        { subjectType: 'user', subjectId: 'root', role: 'admin' },
      ],
    });
    const into = await n.patch<Page>('alice', `/api/pages/${p.id}`, { spaceId: secret });
    expect(into.status, JSON.stringify(into.body)).toBe(200);
    expect((await n.get('bob', `/api/pages/${p.id}`)).status).toBe(403);
    // Back out into an open space: only the admin of the source may widen the access.
    const out = await n.patch('alice', `/api/pages/${p.id}`, { spaceId: commerce });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain('would-widen-access');
    expect((await n.patch('root', `/api/pages/${p.id}`, { spaceId: commerce })).status).toBe(403);
  });
});

describe('content, versions and links', () => {
  let page: Page;
  let other: Page;
  it('writes the Markdown, refuses a stale base version, and answers 304 to the current one', async () => {
    page = await mk('alice', {
      title: 'Conditions de remise',
      markdown: '# Conditions\n\nRemise 5 000 €.\n',
    });
    other = await mk('alice', { title: 'Devis v2' });
    const r = await n.put<Page>('alice', `/api/pages/${page.id}/content`, {
      markdown: '# Conditions\n\nRemise 8 000 €.\n',
      baseVersion: page.version,
    });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(2);
    const stale = await n.put<{ error: string; version: number }>('alice', `/api/pages/${page.id}/content`, {
      markdown: 'x',
      baseVersion: 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'stale', version: 2 });
    expect((await n.put('bob', `/api/pages/${page.id}/content`, { markdown: 'x' })).status).toBe(403);
    expect((await n.get('alice', `/api/pages/${page.id}`, { 'if-none-match': '"2"' })).status).toBe(304);
    expect((await n.get('alice', `/api/pages/${page.id}`, { 'if-none-match': '"1"' })).status).toBe(200);
  });

  it('keeps one history entry for edits close together, and a new one after the window', async () => {
    let v = (
      await n.get<{ items: Array<{ version: number; current?: boolean }> }>(
        'alice',
        `/api/pages/${page.id}/versions`,
      )
    ).body;
    expect(v.items.map((i) => i.version)).toEqual([2, 1]);
    await new Promise((r) => setTimeout(r, 400));
    await n.put('alice', `/api/pages/${page.id}/content`, {
      markdown: '# Conditions\n\nRemise 8 000 €.\n\nFidélité 4 %.\n',
    });
    v = (await n.get('alice', `/api/pages/${page.id}/versions`)).body as typeof v;
    expect(v.items.map((i) => i.version)).toEqual([3, 2, 1]);
    expect(v.items[0].current).toBe(true);
  });

  it('diffs two versions line by line and restores an old one as a new version', async () => {
    const d = await n.get<{ hunks: Array<{ op: string; text: string }> }>(
      'alice',
      `/api/pages/${page.id}/versions/1/diff`,
    );
    expect(d.body.hunks.filter((h) => h.op !== 'equal').map((h) => `${h.op}:${h.text}`)).toEqual([
      'remove:Remise 5 000 €.',
      'add:Remise 8 000 €.',
      'add:Fidélité 4 %.',
      'add:',
    ]);
    const r = await n.post<Page>('alice', `/api/pages/${page.id}/versions/1/restore`);
    expect(r.status).toBe(200);
    expect(r.body.markdown).toContain('5 000');
    expect(r.body.version).toBe(4);
    const v = await n.get<{ items: Array<{ version: number }> }>('alice', `/api/pages/${page.id}/versions`);
    expect(v.body.items.map((i) => i.version)).toEqual([4, 3, 2, 1]);
    expect((await n.get('alice', `/api/pages/${page.id}/versions/99`)).status).toBe(404);
  });

  it('lists backlinks to people who may view them only, and a rename does not break the link', async () => {
    await n.put('alice', `/api/pages/${other.id}/content`, {
      markdown: `Voir [les conditions](${page.urn}) et ${page.urn.replace('notes:page', 'tasks:task')}.\n\n- [ ] Relancer ${page.urn.replace('notes:page', 'tasks:task')}\n`,
    });
    const links = await n.get<{
      backlinks: Array<{ id: string; title: string; excerpt: string }>;
      references: Array<{ urn: string; rel: string }>;
    }>('bob', `/api/pages/${page.id}/links`);
    expect(links.body.backlinks.map((b) => b.title)).toEqual(['Devis v2']);
    expect(links.body.backlinks[0].excerpt).toContain('les conditions');
    await n.patch('alice', `/api/pages/${page.id}`, { title: 'Conditions de remise 2027' });
    expect(
      (await n.get<{ backlinks: unknown[] }>('bob', `/api/pages/${page.id}/links`)).body.backlinks,
    ).toHaveLength(1);
    const mine = await n.get<{ references: Array<{ urn: string; rel: string }> }>(
      'alice',
      `/api/pages/${other.id}/links`,
    );
    expect(mine.body.references).toEqual([
      { urn: page.urn.replace('notes:page', 'tasks:task'), rel: 'task' },
    ]);
    // A restricted page that cites this one does not show to bob.
    const hidden = (
      await n.post<Page>('root', '/api/pages', {
        kind: 'page',
        spaceId: secret,
        title: 'Secret',
        markdown: `[x](${page.urn})`,
      })
    ).body;
    expect(hidden.id).toBeTruthy();
    expect(
      (
        await n.get<{ backlinks: Array<{ title: string }> }>('bob', `/api/pages/${page.id}/links`)
      ).body.backlinks.map((b) => b.title),
    ).toEqual(['Devis v2']);
    expect(
      (
        await n.get<{ backlinks: Array<{ title: string }> }>('root', `/api/pages/${page.id}/links`)
      ).body.backlinks
        .map((b) => b.title)
        .sort(),
    ).toEqual(['Devis v2', 'Secret']);
  });

  it('publishes page.updated at most once a minute, with the newly mentioned people', async () => {
    const p = await mk('alice', { title: 'Mention' });
    const before = (await n.outbox('app.tunako.notes.page.updated')).length;
    await n.put('alice', `/api/pages/${p.id}/content`, { markdown: 'Salut <@bob>' });
    await n.put('alice', `/api/pages/${p.id}/content`, { markdown: 'Salut <@bob> et <@carol>' });
    const events = (await n.outbox('app.tunako.notes.page.updated')).slice(before);
    // The first write is published, the second is held back for the minute.
    expect(events).toHaveLength(1);
    expect(events[0].envelope.data).toMatchObject({
      mentions: ['bob'],
      editorIds: ['alice'],
      changed: ['content'],
    });
    expect(events[0].envelope.data.textContent).toBe('Salut <@bob>');
    const dirty = await n.pool.query('SELECT event_dirty, event_mentions FROM pages WHERE id = $1', [p.id]);
    expect(dirty.rows[0]).toMatchObject({ event_dirty: true, event_mentions: ['carol'] });
  });
});

describe('search, relations, recents', () => {
  it('finds by title and text with the rights of the caller, never a restricted or trashed page', async () => {
    const a = await mk('alice', { title: 'Grille tarifaire', markdown: 'Les prix de la fenêtre bois-alu.' });
    await n.post('root', '/api/pages', {
      kind: 'page',
      spaceId: secret,
      title: 'Salaires',
      markdown: 'Grille des fenêtres secrète',
    });
    const r = await n.get<Array<{ title: string; excerpt: string; spaceName: string }>>(
      'bob',
      '/api/search?q=fenetre',
    );
    expect(r.body.map((h) => h.title)).toEqual(['Grille tarifaire']);
    expect(r.body[0].excerpt).toContain('<mark>');
    expect((await n.get<unknown[]>('root', '/api/search?q=fenetre')).body).toHaveLength(2);
    expect(
      (await n.get<Array<{ title: string }>>('bob', '/api/search?q=gril')).body.map((h) => h.title),
    ).toEqual(['Grille tarifaire']);
    await n.del('alice', `/api/pages/${a.id}`);
    expect((await n.get<unknown[]>('bob', '/api/search?q=fenetre')).body).toHaveLength(0);
    const inSpace = await n.get<Array<{ title: string }>>('alice', `/api/spaces/${commerce}/pages?q=grille`);
    expect(inSpace.body).toHaveLength(0);
  });

  it('relates a page to another object and lists pages by what they are linked to', async () => {
    const p = await mk('alice', { title: 'RDV Verdier', kind: 'meeting' });
    const urn = 'urn:tunako:acme:drive:file:5f0c9a1e-77d2-4b8e-9c01-aaaaaaaaaaaa';
    // An object the caller cannot be shown to view is refused: no Drive here to ask.
    expect((await n.put('alice', `/api/pages/${p.id}/relations`, [{ urn, rel: 'account' }])).status).toBe(
      403,
    );
    await n.grant([
      { user: 'user:alice', relation: 'owner', object: 'file:5f0c9a1e-77d2-4b8e-9c01-aaaaaaaaaaaa' },
    ]);
    const ok = await n.put<Array<{ urn: string; rel: string }>>('alice', `/api/pages/${p.id}/relations`, [
      { urn, rel: 'account' },
    ]);
    expect(ok.body).toEqual([{ urn, rel: 'account' }]);
    const list = await n.get<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      'bob',
      `/api/pages?linkedTo=${encodeURIComponent(urn)}`,
    );
    expect(list.body.items.map((i) => i.id)).toEqual([p.id]);
    expect((await n.get<{ items: unknown[] }>('bob', `/api/pages?kind=quick`)).body.items).toHaveLength(0);
    const first = await n.get<{ items: Array<{ id: string }>; nextCursor: string }>(
      'bob',
      '/api/pages?limit=2',
    );
    expect(first.body.items).toHaveLength(2);
    const next = await n.get<{ items: Array<{ id: string }> }>(
      'bob',
      `/api/pages?limit=2&cursor=${first.body.nextCursor}`,
    );
    expect(next.body.items.every((i) => !first.body.items.some((f) => f.id === i.id))).toBe(true);
  });

  it('lists the pages the caller opened or edited lately, latest first', async () => {
    const x = await mk('alice', { title: 'Récent 1' });
    const y = await mk('alice', { title: 'Récent 2' });
    await n.get('alice', `/api/pages/${x.id}`);
    const r = await n.get<Array<{ id: string }>>('alice', '/api/me/recents?limit=2');
    expect(r.body.map((p) => p.id)).toEqual([x.id, y.id]);
  });
});

describe('trash', () => {
  it('trashes a page with its sub-pages, lists it with days left, restores the group, and purges after the delay', async () => {
    const p = await mk('alice', { title: 'À jeter' });
    const c = await mk('alice', { title: 'Enfant', parentId: p.id });
    expect((await n.del('bob', `/api/pages/${p.id}`)).status).toBe(403);
    expect((await n.del('alice', `/api/pages/${p.id}`)).status).toBe(204);
    const gone = await n.get<Page>('alice', `/api/pages/${c.id}`);
    expect(gone.body.deletedAt).toBeTruthy();
    expect(
      (await n.get<Page[]>('alice', `/api/spaces/${commerce}/pages`)).body.some(
        (x) => x.id === p.id || x.id === c.id,
      ),
    ).toBe(false);
    const t = await n.get<{ items: Array<{ page: { id: string }; daysLeft: number; deletedBy: string }> }>(
      'alice',
      '/api/trash',
    );
    expect(t.body.items.filter((i) => i.page.id === p.id)).toMatchObject([
      { daysLeft: 30, deletedBy: 'alice' },
    ]);
    expect(t.body.items.some((i) => i.page.id === c.id)).toBe(false);
    expect((await n.get<{ items: unknown[] }>('bob', '/api/trash')).body.items).toHaveLength(0);
    const ev = (await n.outbox('app.tunako.notes.page.trashed')).at(-1);
    expect(ev?.envelope.data).toMatchObject({ title: 'À jeter', descendants: 1, actorId: 'alice' });
    expect((await n.post('bob', `/api/pages/${p.id}/restore`)).status).toBe(403);
    const back = await n.post<Page>('alice', `/api/pages/${p.id}/restore`);
    expect(back.body.deletedAt).toBeNull();
    expect((await n.get<Page>('alice', `/api/pages/${c.id}`)).body.deletedAt).toBeNull();
    expect((await n.post('alice', `/api/pages/${p.id}/restore`)).status).toBe(200);
    // Trash again, then let the delay run out.
    await n.del('alice', `/api/pages/${p.id}`);
    await n.pool.query("UPDATE pages SET deleted_at = now() - interval '31 days' WHERE id = ANY($1)", [
      [p.id, c.id],
    ]);
    await n.app.get((await import('../src/maintenance')).Maintenance).tick();
    expect((await n.get('alice', `/api/pages/${p.id}`)).status).toBe(403);
    expect((await n.outbox('app.tunako.notes.page.deleted')).map((e) => e.subject)).toContain(p.urn);
  });

  it('puts a restored sub-page at the root when its parent is gone', async () => {
    const parent = await mk('alice', { title: 'Parent' });
    const child = await mk('alice', { title: 'Enfant seul', parentId: parent.id });
    await n.del('alice', `/api/pages/${child.id}`);
    await n.del('alice', `/api/pages/${parent.id}`);
    await n.post('alice', `/api/pages/${child.id}/restore`);
    expect((await n.get<Page>('alice', `/api/pages/${child.id}`)).body.parentId).toBeNull();
  });
});

describe('cards and config', () => {
  it('describes a page to people who may view it, restricted to the others, and a trashed one as deleted', async () => {
    const p = await mk('alice', {
      title: 'Carte',
      markdown: 'Premier paragraphe de la **page**.\n\nSecond.',
    });
    const card = await n.get<{
      title: string;
      preview: string;
      state: string;
      subtitle: string;
      url: string;
    }>('bob', `/api/refs/describe?urn=${encodeURIComponent(p.urn)}`);
    expect(card.status).toBe(200);
    expect(card.body).toMatchObject({
      title: 'Carte',
      state: 'available',
      subtitle: 'Commerce',
      url: `http://127.0.0.1:5109/r/${p.urn}`,
    });
    expect(card.body.preview).toContain('Premier paragraphe de la page');
    const hidden = (
      await n.post<Page>('root', '/api/pages', { kind: 'page', spaceId: secret, title: 'Interdit' })
    ).body;
    const no = await n.get<{ restricted: boolean; title?: string }>(
      'bob',
      `/api/refs/describe?urn=${encodeURIComponent(hidden.urn)}`,
    );
    expect(no.status).toBe(403);
    expect(no.body).toEqual({ urn: hidden.urn, restricted: true });
    await n.del('alice', `/api/pages/${p.id}`);
    expect(
      (await n.get<{ state: string }>('bob', `/api/refs/describe?urn=${encodeURIComponent(p.urn)}`)).body
        .state,
    ).toBe('deleted');
    const space = await n.get<{ title: string }>(
      'bob',
      `/api/refs/describe?urn=${encodeURIComponent(`urn:tunako:acme:notes:space:${commerce}`)}`,
    );
    expect(space.body.title).toBe('Commerce');
  });

  it('tells the web what it needs to know', async () => {
    const c = await n.get<Record<string, unknown>>('bob', '/api/config');
    expect(c.body).toMatchObject({
      driveAvailable: false,
      tasksAvailable: false,
      mailAvailable: false,
      trashDays: 30,
    });
    expect(String(c.body.collabUrl)).toMatch(/^ws:\/\/.*\/collab$/);
  });
});
