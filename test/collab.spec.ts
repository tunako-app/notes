import { HocuspocusProvider } from '@hocuspocus/provider';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { yDocToMarkdown } from '../src/dialect/markdown';
import { startNotes, type TestNotes, team, waitFor } from './helpers';

let n: TestNotes;
let space: string;
beforeAll(async () => {
  n = await startNotes();
  for (const u of ['bob', 'carol', 'eve']) await n.member(u);
  await n.member('alice', { admin: true });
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
  // carol reads (organization reader); eve is kept out of a restricted space below.
});
afterAll(() => n.stop());

type Page = {
  id: string;
  version: number;
  markdown: string;
  collab: { active: boolean; editorIds: string[] };
};

/** A client like the web's: a Yjs document and a Hocuspocus provider with the user's token. */
async function open(user: string, pageId: string, token?: string) {
  const doc = new Y.Doc();
  const events: string[] = [];
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${n.port}/collab`,
    name: pageId,
    document: doc,
    token: token ?? (await n.token(user)),
    WebSocketPolyfill: WebSocket as never,
  });
  provider.on('authenticationFailed', (d: { reason: string }) => events.push(`denied:${d.reason}`));
  provider.on('authenticated', (d: { scope: string }) => events.push(`scope:${d.scope}`));
  // The awareness timer of a destroyed provider would fire into nothing: stop it first.
  return {
    doc,
    provider,
    events,
    close: () => {
      provider.awareness?.destroy();
      provider.destroy();
    },
  };
}

const fragmentText = (doc: Y.Doc) => yDocToMarkdown(doc);

describe('live editing', () => {
  it('builds the Yjs state from the Markdown, merges two editors, and writes Markdown back', async () => {
    const p = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Co-édition',
        markdown: '# Plan\n\nPremier paragraphe.\n',
      })
    ).body;
    const a = await open('alice', p.id);
    const b = await open('bob', p.id);
    await waitFor(
      () =>
        fragmentText(a.doc).includes('Premier paragraphe') &&
        fragmentText(b.doc).includes('Premier paragraphe'),
    );
    expect(a.events).toContain('scope:read-write');
    // The page says who is editing.
    await waitFor(
      async () => (await n.get<Page>('alice', `/api/pages/${p.id}`)).body.collab.editorIds.length === 2,
    );
    expect((await n.get<Page>('alice', `/api/pages/${p.id}`)).body.collab.active).toBe(true);

    // Both type at the same time, in different places.
    const fragA = a.doc.getXmlFragment('default');
    const para = fragA.get(1) as Y.XmlElement;
    a.doc.transact(() => para.get(0) && (para.get(0) as Y.XmlText).insert(0, 'Alice: '));
    const fragB = b.doc.getXmlFragment('default');
    b.doc.transact(() => {
      const el = new Y.XmlElement('paragraph');
      el.insert(0, [new Y.XmlText('Ajout de Bob.')]);
      fragB.insert(fragB.length, [el]);
    });
    await waitFor(
      () =>
        fragmentText(a.doc) === fragmentText(b.doc) &&
        fragmentText(a.doc).includes('Ajout de Bob.') &&
        fragmentText(a.doc).includes('Alice: Premier'),
    );

    // The Markdown is what is stored, after the debounce.
    await waitFor(async () =>
      (await n.get<Page>('carol', `/api/pages/${p.id}`)).body.markdown.includes('Ajout de Bob.'),
    );
    const stored = (await n.get<Page>('carol', `/api/pages/${p.id}`)).body;
    expect(stored.markdown).toContain('Alice: Premier paragraphe.');
    expect(stored.markdown.startsWith('# Plan')).toBe(true);
    a.close();
    b.close();
    await waitFor(async () => !(await n.get<Page>('alice', `/api/pages/${p.id}`)).body.collab.active);
    const ev = (await n.outbox('app.tunako.notes.page.updated')).at(-1);
    expect(ev?.envelope.data.changed).toEqual(['content']);
  });

  it('connects a reader read only, and refuses a stranger and a bad token', async () => {
    const hidden = await n.post<{ id: string }>('alice', '/api/spaces', {
      name: 'Privé',
      kind: 'team',
      restricted: true,
    });
    const page = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: hidden.body.id,
        title: 'Privée',
        markdown: 'Texte.',
      })
    ).body;
    const stranger = await open('eve', page.id);
    await waitFor(() => stranger.events.some((e) => e.startsWith('denied')));
    stranger.close();
    const nobody = await open('eve', page.id, 'not-a-token');
    await waitFor(() => nobody.events.some((e) => e.startsWith('denied')));
    nobody.close();

    const open1 = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Lecture',
        markdown: 'Lisible.',
      })
    ).body;
    const reader = await open('carol', open1.id);
    await waitFor(() => reader.events.includes('scope:readonly'));
    await waitFor(() => fragmentText(reader.doc).includes('Lisible.'));
    // Whatever a reader types is not kept.
    const frag = reader.doc.getXmlFragment('default');
    reader.doc.transact(() => {
      const el = new Y.XmlElement('paragraph');
      el.insert(0, [new Y.XmlText('Intrus.')]);
      frag.insert(frag.length, [el]);
    });
    await new Promise((r) => setTimeout(r, 600));
    expect((await n.get<Page>('alice', `/api/pages/${open1.id}`)).body.markdown).toBe('Lisible.');
    // A reader is not "modifying" the page.
    expect((await n.get<Page>('alice', `/api/pages/${open1.id}`)).body.collab.active).toBe(false);
    reader.close();
  });

  it('applies PUT /content as a Yjs transaction while somebody is editing, and ignores the base version', async () => {
    const p = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Script',
        markdown: 'Avant.',
      })
    ).body;
    const a = await open('alice', p.id);
    await waitFor(() => fragmentText(a.doc).includes('Avant.'));
    await waitFor(async () => (await n.get<Page>('alice', `/api/pages/${p.id}`)).body.collab.active);
    const r = await n.put<Page>('bob', `/api/pages/${p.id}/content`, {
      markdown: 'Après le script.',
      baseVersion: 1,
    });
    expect(r.status).toBe(200);
    await waitFor(() => fragmentText(a.doc).includes('Après le script.'));
    expect(fragmentText(a.doc)).not.toContain('Avant.');
    a.close();
  });

  it('refuses a page in the trash', async () => {
    const p = (
      await n.post<Page>('alice', '/api/pages', {
        kind: 'page',
        spaceId: space,
        title: 'Corbeille',
        markdown: 'Bye.',
      })
    ).body;
    await n.del('alice', `/api/pages/${p.id}`);
    const a = await open('alice', p.id);
    await waitFor(() => a.events.some((e) => e.startsWith('denied')));
    a.close();
  });
});
