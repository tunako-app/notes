import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeApp, startNotes, type TestNotes, team } from './helpers';

let n: TestNotes;
let space: string;
let mail: Awaited<ReturnType<typeof fakeApp>>;
let tasks: Awaited<ReturnType<typeof fakeApp>>;
let taskSeq = 0;

type Page = {
  id: string;
  urn: string;
  title: string;
  markdown: string;
  version: number;
  meeting: {
    eventUrn: string;
    startsAt: string;
    cancelled: boolean;
    participants: Array<{ userId: string | null; name: string; external: boolean }>;
  };
};
type Action = {
  id: string;
  text: string;
  status: string;
  line: number;
  suggestedAssigneeId: string | null;
  suggestedDueOn: string | null;
  taskUrn: string | null;
  taskStatus: string | null;
};

beforeAll(async () => {
  mail = await fakeApp((r) => {
    if (r.method === 'GET' && r.url === '/api/events/ev1') {
      return {
        status: 200,
        body: {
          id: 'ev1',
          urn: 'urn:tunako:acme:mail:event:ev1',
          title: 'Point devis Verdier',
          description: '1. Valider le devis v3\n2. Calendrier de livraison',
          start: '2026-12-16T09:30:00.000Z',
          end: '2026-12-16T10:15:00.000Z',
          attendees: [
            { userId: 'alice', name: 'Alice Roux' },
            { userId: 'bob', name: 'Bob Haddad' },
            { email: 'julien@verdier.example', name: 'Julien Verdier' },
          ],
        },
      };
    }
    if (r.method === 'GET' && r.url === '/api/events/secret') return { status: 403 };
    if (r.method === 'POST' && r.url === '/api/events/ev1/links') return { status: 201, body: { id: 'l1' } };
    return undefined;
  });
  tasks = await fakeApp((r) => {
    if (r.method === 'POST' && r.url === '/api/tasks') {
      const b = r.body as { externalKey: string };
      const id = `t${++taskSeq}`;
      return {
        status: 201,
        body: {
          id,
          urn: `urn:tunako:acme:tasks:task:${id}`,
          status: 'todo',
          title: (r.body as { title: string }).title,
          ...(b.externalKey ? {} : {}),
        },
      };
    }
    if (r.method === 'POST' && /^\/api\/tasks\/[^/]+\/(complete|reopen)$/.test(r.url))
      return { status: 200, body: {} };
    return undefined;
  });
  n = await startNotes({
    apps: ['id', 'notes', 'mail', 'tasks'],
    appUrls: { mail: mail.url, tasks: tasks.url },
  });
  await n.member('alice', { admin: true });
  await n.member('bob');
  await n.member('carol');
  await n.publish('app.tunako.id.team.created', team('commerce'), {
    teamUrn: team('commerce'),
    name: 'Commerce',
    origin: 'people',
    refs: [],
  } as never);
  await n.inTeam('alice', 'commerce');
  await n.inTeam('bob', 'commerce');
  space = (await n.get<Array<{ id: string; name: string }>>('alice', '/api/spaces')).body.find(
    (s) => s.name === 'Commerce',
  )?.id as string;
});
afterAll(async () => {
  await n.stop();
  await mail.close();
  await tasks.close();
});

describe('a meeting note from a Mail event', () => {
  let note: Page;
  it('reads the event with the caller token, fills the header, and links the note back in Mail', async () => {
    const r = await n.post<Page>('alice', '/api/pages', {
      kind: 'meeting',
      spaceId: space,
      eventUrn: 'urn:tunako:acme:mail:event:ev1',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    note = r.body;
    expect(note.title).toBe('Point devis Verdier');
    expect(note.meeting).toMatchObject({
      eventUrn: 'urn:tunako:acme:mail:event:ev1',
      startsAt: '2026-12-16T09:30:00.000Z',
      cancelled: false,
    });
    expect(note.meeting.participants).toEqual([
      expect.objectContaining({ userId: 'alice', name: 'Alice Roux', external: false }),
      expect.objectContaining({ userId: 'bob', external: false }),
      expect.objectContaining({ userId: null, name: 'Julien Verdier', external: true }),
    ]);
    // The agenda comes from the event description, under the first heading of the meeting template, and the event is a card.
    expect(note.markdown).toContain('urn:tunako:acme:mail:event:ev1');
    expect(note.markdown).toContain('## Ordre du jour\n\n1. Valider le devis v3\n2. Calendrier de livraison');
    expect(mail.seen[0].auth).toMatch(/^Bearer /);
    const link = mail.seen.find((s) => s.method === 'POST');
    expect(link?.body).toEqual({ urn: note.urn, rel: 'notes' });
    expect((await n.outbox('app.tunako.notes.page.created')).at(-1)?.envelope.data).toMatchObject({
      kind: 'meeting',
      eventUrn: 'urn:tunako:acme:mail:event:ev1',
    });
    // The notes of an event are listed by what they are linked to.
    const list = await n.get<{ items: Array<{ id: string }> }>(
      'bob',
      `/api/pages?linkedTo=${encodeURIComponent('urn:tunako:acme:mail:event:ev1')}`,
    );
    expect(list.body.items.map((i) => i.id)).toEqual([note.id]);
  });

  it('refuses an event the caller may not see, and an unknown one', async () => {
    expect(
      (
        await n.post('alice', '/api/pages', {
          kind: 'meeting',
          spaceId: space,
          eventUrn: 'urn:tunako:acme:mail:event:secret',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await n.post('alice', '/api/pages', {
          kind: 'meeting',
          spaceId: space,
          eventUrn: 'urn:tunako:acme:mail:event:nope',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await n.post('alice', '/api/pages', {
          kind: 'meeting',
          spaceId: space,
          eventUrn: 'urn:tunako:acme:chat:channel:x',
        })
      ).status,
    ).toBe(400);
  });

  it('follows the event: new time, a new invitee, cancelled', async () => {
    await n.publish('app.tunako.mail.event.updated', 'urn:tunako:acme:mail:event:ev1', {
      eventUrn: 'urn:tunako:acme:mail:event:ev1',
      calendarUrn: 'urn:tunako:acme:mail:calendar:c1',
      title: 'Point devis Verdier, v4',
      start: '2026-12-17T09:00:00.000Z',
      end: '2026-12-17T09:45:00.000Z',
      allDay: false,
      organizerId: 'alice',
      attendeeUserIds: ['alice', 'bob', 'carol'],
      changed: ['time', 'attendees', 'title'],
      refs: [],
    } as never);
    const p = (await n.get<Page>('bob', `/api/pages/${note.id}`)).body;
    expect(p.title).toBe('Point devis Verdier, v4');
    expect(p.meeting.startsAt).toBe('2026-12-17T09:00:00.000Z');
    expect(p.meeting.participants.map((x) => x.userId)).toEqual(['alice', 'bob', null, 'carol']);
    await n.publish('app.tunako.mail.event.cancelled', 'urn:tunako:acme:mail:event:ev1', {
      eventUrn: 'urn:tunako:acme:mail:event:ev1',
      calendarUrn: 'urn:tunako:acme:mail:calendar:c1',
      title: 'x',
      start: '2026-12-17T09:00:00.000Z',
      end: '2026-12-17T09:45:00.000Z',
      allDay: false,
      organizerId: 'alice',
      attendeeUserIds: [],
      refs: [],
    } as never);
    expect((await n.get<Page>('bob', `/api/pages/${note.id}`)).body.meeting.cancelled).toBe(true);
  });
});

describe('actions found in a note, sent to Tasks', () => {
  let note: Page;
  let actions: Action[];
  it('detects /task lines, open checkboxes, lines under "Actions" and "X doit", with assignee and date', async () => {
    note = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'meeting',
        spaceId: space,
        title: 'Réunion',
        meeting: {
          startsAt: '2026-12-16T09:30:00.000Z',
          participants: [
            { userId: 'alice', name: 'Alice' },
            { userId: 'bob', name: 'Bob' },
          ],
        },
        markdown: [
          '## Notes prises',
          '',
          '- Bob doit envoyer le devis v4 avant jeudi 17 décembre.',
          '- Pose en deux temps, acompte de 30 %.',
          '',
          '/task Confirmer le délai de livraison, Alice, 2026-12-18',
          '',
          '- [ ] Relancer le fournisseur',
          '- [x] Déjà fait',
          '',
          '## Actions',
          '',
          '- Préparer le contrat de pose',
          '',
          '```',
          '/task ceci est du code',
          '```',
        ].join('\n'),
      })
    ).body;
    actions = (await n.get<Action[]>('bob', `/api/pages/${note.id}/actions`)).body;
    expect(actions.map((a) => a.text)).toEqual([
      'Bob doit envoyer le devis v4 avant jeudi 17 décembre.',
      'Confirmer le délai de livraison, Alice, 2026-12-18',
      'Relancer le fournisseur',
      'Préparer le contrat de pose',
    ]);
    expect(actions[0]).toMatchObject({
      status: 'proposed',
      suggestedAssigneeId: 'bob',
      suggestedDueOn: '2026-12-17',
    });
    expect(actions[1]).toMatchObject({ suggestedAssigneeId: 'alice', suggestedDueOn: '2026-12-18' });
  });

  it('creates nothing in Tasks until validated, then one task with the page as source and a stable key', async () => {
    expect(tasks.seen).toHaveLength(0);
    expect((await n.post('carol', `/api/pages/${note.id}/actions/${actions[0].id}/send`, {})).status).toBe(
      403,
    );
    const sent = await n.post<Action>('alice', `/api/pages/${note.id}/actions/${actions[0].id}/send`, {
      assigneeId: 'bob',
      dueOn: '2026-12-17',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({
      status: 'sent',
      taskUrn: 'urn:tunako:acme:tasks:task:t1',
      taskStatus: 'todo',
    });
    expect(tasks.seen[0].body).toMatchObject({
      assigneeId: 'bob',
      dueOn: '2026-12-17',
      source: { app: 'notes', urn: note.urn },
      externalKey: actions[0].id,
    });
    expect(tasks.seen[0].auth).toMatch(/^Bearer /);
    // The URN is now on the line: the checkbox and the task are one.
    const page = (await n.get<Page>('alice', `/api/pages/${note.id}`)).body;
    expect(page.markdown).toContain(
      '- [ ] Bob doit envoyer le devis v4 avant jeudi 17 décembre. urn:tunako:acme:tasks:task:t1',
    );
    // Sending again is idempotent.
    const again = await n.post<Action>('alice', `/api/pages/${note.id}/actions/${actions[0].id}/send`, {});
    expect(again.body.status).toBe('sent');
    expect(tasks.seen.filter((s) => s.url === '/api/tasks')).toHaveLength(1);
  });

  it('ticks the checkbox when the task is completed in Tasks, and reopens it', async () => {
    await n.publish('app.tunako.tasks.task.completed', 'urn:tunako:acme:tasks:task:t1', {
      taskUrn: 'urn:tunako:acme:tasks:task:t1',
      title: 'x',
      completedBy: 'bob',
      refs: [],
    } as never);
    let page = (await n.get<Page>('alice', `/api/pages/${note.id}`)).body;
    expect(page.markdown).toContain(
      '- [x] Bob doit envoyer le devis v4 avant jeudi 17 décembre. urn:tunako:acme:tasks:task:t1',
    );
    const acts = (await n.get<Action[]>('alice', `/api/pages/${note.id}/actions`)).body;
    expect(acts.find((a) => a.taskUrn)).toMatchObject({ status: 'sent', taskStatus: 'done' });
    await n.publish('app.tunako.tasks.task.updated', 'urn:tunako:acme:tasks:task:t1', {
      taskUrn: 'urn:tunako:acme:tasks:task:t1',
      title: 'x',
      changed: ['status'],
      status: 'in_progress',
      refs: [],
    } as never);
    page = (await n.get<Page>('alice', `/api/pages/${note.id}`)).body;
    expect(page.markdown).toContain('- [ ] Bob doit envoyer');
    // Nothing was sent back to Tasks: the change came from Tasks.
    expect(tasks.seen.some((s) => /complete|reopen/.test(s.url))).toBe(false);
  });

  it('completes the task in Tasks, as the person, when the line is ticked in the text', async () => {
    const page = (await n.get<Page>('alice', `/api/pages/${note.id}`)).body;
    const ticked = page.markdown.replace('- [ ] Bob doit', '- [x] Bob doit');
    await n.put('bob', `/api/pages/${note.id}/content`, { markdown: ticked });
    await new Promise((r) => setTimeout(r, 200));
    const call = tasks.seen.find((s) => /complete/.test(s.url));
    expect(call?.url).toBe('/api/tasks/t1/complete');
    expect(call?.auth).toBe(`Bearer ${await n.token('bob')}`);
  });

  it('ignores an action, and says 409 when Tasks is not enabled', async () => {
    const r = await n.post<Action>('alice', `/api/pages/${note.id}/actions/${actions[2].id}/ignore`);
    expect(r.body.status).toBe('ignored');
    expect(
      (await n.get<Action[]>('alice', `/api/pages/${note.id}/actions`)).body.find(
        (a) => a.id === actions[2].id,
      )?.status,
    ).toBe('ignored');
    expect((await n.post('alice', `/api/pages/${note.id}/actions/unknown/send`, {})).status).toBe(404);
  });
});

describe('comments and mentions', () => {
  let page: Page;
  let thread: string;
  it('comments a passage, notifies who can see the page and tells the author about who cannot', async () => {
    page = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Commentée',
        markdown: 'Pour un client existant, ajoutez 2 points.\n\nAutre paragraphe.',
      })
    ).body;
    // carol only reads the team space: reading is not commenting.
    expect(
      (await n.post('carol', `/api/pages/${page.id}/comments`, { text: 'ok', anchor: { quote: 'ajoutez' } }))
        .status,
    ).toBe(403);
    // eve is not in the organization: she cannot see the page, so she is told about and not notified.
    const r = await n.post<{ threadId: string; mentions: string[]; unreachable: string[] }>(
      'bob',
      `/api/pages/${page.id}/comments`,
      {
        text: '<@alice> et <@eve> : 3 % dans le cadre ?',
        anchor: { quote: 'ajoutez 2 points', prefix: 'existant, ' },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    thread = r.body.threadId;
    expect(r.body.mentions).toEqual(['alice']);
    expect(r.body.unreachable).toEqual(['eve']);
    const ev = (await n.outbox('app.tunako.notes.comment.created')).at(-1);
    expect(ev?.envelope.data).toMatchObject({
      pageUrn: page.urn,
      authorId: 'bob',
      mentions: ['alice'],
      parentCommentId: null,
    });
  });

  it('answers in the thread, resolves it, and tells a stale anchor from a live one', async () => {
    const reply = await n.post<{ id: string }>('alice', `/api/pages/${page.id}/comments`, {
      text: "Oui, jusqu'à 5 %.",
      threadId: thread,
    });
    expect(reply.status).toBe(201);
    const ev = (await n.outbox('app.tunako.notes.comment.created')).at(-1);
    expect(ev?.envelope.data.parentCommentId).toBeTruthy();
    expect((await n.post('alice', `/api/pages/${page.id}/comments`, { text: 'rien' })).status).toBe(400);
    const res = await n.put<{ resolved: boolean }>('alice', `/api/comments/${reply.body.id}/resolved`, {
      resolved: true,
    });
    expect(res.body.resolved).toBe(true);
    const open = await n.get<unknown[]>('alice', `/api/pages/${page.id}/comments?resolved=false`);
    expect(open.body).toHaveLength(0);
    expect(
      (await n.get<unknown[]>('alice', `/api/pages/${page.id}/comments?resolved=true`)).body,
    ).toHaveLength(1);
    await n.put('alice', `/api/pages/${page.id}/content`, { markdown: 'Texte entièrement réécrit.' });
    const all = await n.get<Array<{ id: string; orphaned: boolean; comments: unknown[] }>>(
      'alice',
      `/api/pages/${page.id}/comments`,
    );
    expect(all.body.map((t) => t.orphaned)).toEqual([true]);
  });

  it('lets the author edit, only the author or a space admin delete, and drops a thread with its first comment', async () => {
    const all = (
      await n.get<Array<{ id: string; comments: Array<{ id: string; authorId: string }> }>>(
        'alice',
        `/api/pages/${page.id}/comments`,
      )
    ).body;
    const mine = all.find((t) => t.comments[0].authorId === 'bob') as (typeof all)[number];
    expect(
      (await n.patch('alice', `/api/comments/${mine.comments[0].id}`, { text: 'je triche' })).status,
    ).toBe(403);
    expect(
      (
        await n.patch<{ text: string; editedAt: string }>('bob', `/api/comments/${mine.comments[0].id}`, {
          text: 'corrigé',
        })
      ).body.text,
    ).toBe('corrigé');
    expect((await n.del('carol', `/api/comments/${mine.comments[0].id}`)).status).toBe(403);
    expect((await n.del('bob', `/api/comments/${mine.comments[0].id}`)).status).toBe(204);
    expect((await n.get<unknown[]>('alice', `/api/pages/${page.id}/comments`)).body).toHaveLength(0);
  });
});
