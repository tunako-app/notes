import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { employee, startNotes, type TestNotes, team, waitFor } from './helpers';

let n: TestNotes;
beforeAll(async () => {
  n = await startNotes();
  await n.member('alice', { admin: true });
  await n.member('bob');
  await n.member('carol');
});
afterAll(() => n.stop());

type Space = {
  id: string;
  name: string;
  kind: string;
  role: string;
  restricted: boolean;
  pageCount: number;
  ownerId: string | null;
};

describe('spaces made from events', () => {
  it('has the company space from the first boot, readable by every member', async () => {
    const r = await n.get<Space[]>('bob', '/api/spaces');
    expect(r.status).toBe(200);
    expect(r.body.map((s) => [s.kind, s.name, s.role])).toEqual([['company', 'Entreprise', 'reader']]);
  });

  it('makes a team space when a People group appears, and not for a manual group', async () => {
    await n.publish('app.tunako.id.team.created', team('commerce'), {
      teamUrn: team('commerce'),
      name: 'Commerce',
      origin: 'people',
      peopleTeamUrn: null,
      refs: [],
    } as never);
    await n.publish('app.tunako.id.team.created', team('book'), {
      teamUrn: team('book'),
      name: 'Club de lecture',
      origin: 'manual',
      refs: [],
    } as never);
    await n.inTeam('bob', 'commerce');
    const r = await n.get<Space[]>('bob', '/api/spaces');
    expect(r.body.map((s) => [s.kind, s.name, s.role])).toEqual([
      ['company', 'Entreprise', 'reader'],
      ['team', 'Commerce', 'editor'],
    ]);
    // Idempotent: the same event again changes nothing.
    await n.publish('app.tunako.id.team.created', team('commerce'), {
      teamUrn: team('commerce'),
      name: 'Commerce',
      origin: 'people',
      peopleTeamUrn: null,
      refs: [],
    } as never);
    expect((await n.get<Space[]>('bob', '/api/spaces')).body).toHaveLength(2);
    const created = await n.outbox('app.tunako.notes.space.created');
    expect(created.map((e) => e.envelope.data.name)).toEqual(['Entreprise', 'Commerce']);
    expect(created[1].envelope.data.teamUrn).toBe(team('commerce'));
  });

  it('makes a personal space on arrival, reports it to People, and nobody else sees it', async () => {
    await n.publish('app.tunako.people.employee.joined', employee('e1'), {
      employeeUrn: employee('e1'),
      userId: 'carol',
      name: 'Carol',
      jobTitle: 'Dev',
      teamUrn: null,
      managerId: null,
      startDate: '2026-12-14',
      refs: [],
    } as never);
    const mine = await n.get<Space[]>('carol', '/api/spaces');
    expect(mine.body[0]).toMatchObject({
      kind: 'personal',
      name: 'Mes notes',
      role: 'admin',
      ownerId: 'carol',
    });
    expect((await n.get<Space[]>('bob', '/api/spaces')).body.some((s) => s.kind === 'personal')).toBe(false);
    const rep = await n.outbox('app.tunako.notes.lifecycle.reported');
    expect(rep[0].envelope.data).toMatchObject({
      employeeUrn: employee('e1'),
      phase: 'arrival',
      status: 'done',
    });
    expect(rep[0].envelope.data.urns.personalSpace).toBe(`urn:tunako:acme:notes:space:${mine.body[0].id}`);
    // `all=true` is an admin's, and never lists someone's personal space.
    expect((await n.get('bob', '/api/spaces?all=true')).status).toBe(403);
    expect(
      (await n.get<Space[]>('alice', '/api/spaces?all=true')).body.some((s) => s.kind === 'personal'),
    ).toBe(false);
  });
});

describe('an arrival whose account ID makes afterwards', () => {
  it('makes the personal space from the account event, as People validates before the account exists', async () => {
    await n.publish('app.tunako.people.employee.joined', employee('e9'), {
      employeeUrn: employee('e9'),
      userId: null,
      name: 'Dora',
      jobTitle: 'Dev',
      teamUrn: null,
      managerId: null,
      startDate: '2026-12-14',
      refs: [],
    } as never);
    // Nothing yet: no user to make the space for, and nothing reported.
    expect((await n.outbox('app.tunako.notes.lifecycle.reported')).filter(isArrival('e9'))).toHaveLength(0);
    await n.publish('app.tunako.id.user.created', employee('e9'), {
      userUrn: 'urn:tunako:acme:id:user:dora',
      userId: 'dora',
      name: 'Dora',
      email: 'dora@acme.test',
      kind: 'person',
      status: 'planned',
      employeeUrn: employee('e9'),
      refs: [],
    } as never);
    const mine = await n.get<Space[]>('dora', '/api/spaces');
    expect(mine.body.some((s) => s.kind === 'personal' && s.ownerId === 'dora')).toBe(true);
    const rep = (await n.outbox('app.tunako.notes.lifecycle.reported')).filter(isArrival('e9'));
    expect(rep).toHaveLength(1);
    expect(rep[0].envelope.data).toMatchObject({ phase: 'arrival', status: 'done' });
  });
});

const isArrival = (id: string) => (e: { envelope: { data: { employeeUrn: string } } }) =>
  e.envelope.data.employeeUrn.endsWith(id);

describe('creating a space and its rights', () => {
  let id: string;
  it('refuses a member when only admins may create, lets an admin, and gives the creator ownership', async () => {
    await n.put('alice', '/api/admin/settings', {
      ...(await n.get<object>('alice', '/api/admin/settings')).body,
      spaceCreation: 'admins',
    });
    expect((await n.post('bob', '/api/spaces', { name: 'Atelier', kind: 'team' })).status).toBe(403);
    const r = await n.post<Space>('alice', '/api/spaces', {
      name: 'Direction',
      kind: 'team',
      teamId: 'direction',
      restricted: true,
    });
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.body).toMatchObject({ restricted: true, ownerId: 'alice', role: 'admin' });
    expect((await n.post('alice', '/api/spaces', { name: 'direction', kind: 'team' })).status).toBe(409);
  });

  it('keeps a restricted space invisible to the organization, 403 with no title for a stranger', async () => {
    expect((await n.get('bob', `/api/spaces/${id}`)).status).toBe(403);
    expect((await n.get('bob', `/api/spaces/${id}/pages`)).status).toBe(403);
    expect((await n.get<Space[]>('bob', '/api/spaces')).body.some((s) => s.id === id)).toBe(false);
    // Even an organization admin who is not in the space sees only name and counts, and only with all=true.
    await n.member('dave', { admin: true });
    expect((await n.get('dave', `/api/spaces/${id}`)).status).toBe(403);
    const all = await n.get<Space[]>('dave', '/api/spaces?all=true');
    expect(all.body.find((s) => s.id === id)).toMatchObject({ name: 'Direction', restricted: true });
  });

  it('refuses the organization on a restricted space, and writes and removes tuples with the list', async () => {
    const bad = await n.put('alice', `/api/spaces/${id}/permissions`, {
      restricted: true,
      grants: [{ subjectType: 'organization', subjectId: 'acme', role: 'reader' }],
    });
    expect(bad.status).toBe(400);
    await n.inTeam('bob', 'direction');
    const ok = await n.put<{ restricted: boolean; grants: Array<{ subjectId: string; role: string }> }>(
      'alice',
      `/api/spaces/${id}/permissions`,
      {
        restricted: true,
        grants: [{ subjectType: 'team', subjectId: 'direction', role: 'reader' }],
      },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.grants).toMatchObject([{ subjectId: 'direction', role: 'reader' }]);
    expect((await n.get<Space>('bob', `/api/spaces/${id}`)).body.role).toBe('reader');
    const ev = (await n.outbox('app.tunako.notes.space.permissions.changed')).pop();
    expect(ev?.envelope.data).toMatchObject({
      restricted: true,
      grants: [{ subjectType: 'team', subjectId: 'direction', role: 'reader' }],
      previousGrants: [{ subjectType: 'team', subjectId: 'direction', role: 'editor' }],
    });
    // Take the group away again: bob loses the space.
    await n.put('alice', `/api/spaces/${id}/permissions`, { restricted: true, grants: [] });
    expect((await n.get('bob', `/api/spaces/${id}`)).status).toBe(403);
    await waitFor(async () => (await n.get('alice', `/api/spaces/${id}`)).status === 200);
  });

  it('refuses a personal space in the create call, and a personal space cannot be deleted', async () => {
    expect((await n.post('alice', '/api/spaces', { name: 'x', kind: 'personal' })).status).toBe(400);
    const mine = (await n.get<Space[]>('carol', '/api/spaces')).body[0];
    expect((await n.del('carol', `/api/spaces/${mine.id}`)).status).toBe(400);
  });
});

describe('departure', () => {
  it('archives the personal space, hands the wiki pages to the successor and reports', async () => {
    const company = (await n.get<Space[]>('alice', '/api/spaces')).body.find(
      (s) => s.kind === 'company',
    ) as Space;
    await n.put('alice', `/api/spaces/${company.id}/permissions`, {
      restricted: false,
      grants: [
        { subjectType: 'user', subjectId: 'carol', role: 'editor' },
        { subjectType: 'organization', subjectId: 'acme', role: 'reader' },
        { subjectType: 'user', subjectId: 'alice', role: 'admin' },
      ],
    });
    await waitFor(
      async () =>
        (await n.post('carol', '/api/pages', { kind: 'page', spaceId: company.id, title: 'Guide' }))
          .status === 201,
    );
    const page = (
      await n.get<{ items: Array<{ id: string; title: string }> }>('carol', '/api/pages')
    ).body.items.find((p) => p.title === 'Guide') as { id: string };
    await n.publish('app.tunako.people.employee.left', employee('e1'), {
      employeeUrn: employee('e1'),
      userId: 'carol',
      endDate: '2026-12-01',
      immediate: true,
      successors: { notes: 'bob' },
      refs: [],
    } as never);
    const mine = (await n.get<Space[]>('carol', '/api/spaces')).body;
    expect(mine.some((s) => s.kind === 'personal')).toBe(false);
    const row = await n.pool.query('SELECT owner_id FROM pages WHERE id = $1', [page.id]);
    expect(row.rows[0].owner_id).toBe('bob');
    const arch = await n.pool.query("SELECT archived FROM spaces WHERE kind = 'personal'");
    expect(arch.rows[0].archived).toBe(true);
    // The successor can read the archived notes, nobody can write them.
    const personal = (await n.get<Space[]>('bob', '/api/spaces')).body.find(
      (s) => s.kind === 'personal',
    ) as Space;
    expect(personal.role).toBe('reader');
    const rep = (await n.outbox('app.tunako.notes.lifecycle.reported')).pop();
    expect(rep?.envelope.data).toMatchObject({ phase: 'departure', status: 'done' });
  });
});
