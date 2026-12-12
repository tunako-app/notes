import { describe, expect, it } from 'vitest';
import {
  dateIn,
  detectActions,
  excerptOf,
  lineDiff,
  mapPageLinks,
  mentionsIn,
  plainText,
  refsIn,
  setTaskChecked,
  stampTaskUrn,
  taskStates,
} from './analysis';

const PAGE = 'urn:tunako:acme:notes:page:3f2b1c9e-0000-4000-8000-000000000001';
const TASK = 'urn:tunako:acme:tasks:task:t7';
const FILE = 'urn:tunako:acme:drive:file:f1';

describe('refsIn', () => {
  it('tells a link, a card, a task line, an attachment and a mention apart, and ignores code', () => {
    const md = [
      `Voir [la page](${PAGE}) et <@alice>.`,
      '',
      'urn:tunako:acme:mail:event:e1',
      '',
      `- [ ] Relancer ${TASK}`,
      '',
      `![plan](${FILE})`,
      '',
      '```',
      `[x](${PAGE}) <@mallory>`,
      '```',
      'et `<@zed>` en ligne',
    ].join('\n');
    expect(refsIn(md, 'acme')).toEqual([
      { urn: PAGE, kind: 'link' },
      { urn: 'urn:tunako:acme:mail:event:e1', kind: 'card' },
      { urn: TASK, kind: 'task' },
      { urn: FILE, kind: 'attachment' },
      { urn: 'urn:tunako:acme:id:user:alice', kind: 'mention' },
    ]);
    expect(mentionsIn(md)).toEqual(['alice']);
  });

  it('does not take a URN inside a sentence for a card', () => {
    expect(refsIn(`Le ticket ${TASK} est ouvert.`, 'acme')).toEqual([]);
  });
});

describe('text helpers', () => {
  it('rewrites page links and leaves the label when the target is gone', () => {
    const md = `a [un](${PAGE}) b [deux](urn:tunako:acme:notes:page:other) c [x](${TASK})`;
    expect(mapPageLinks(md, (u) => (u === PAGE ? '../un.md' : null))).toBe(
      `a [un](../un.md) b deux c [x](${TASK})`,
    );
  });

  it('makes a plain excerpt', () => {
    expect(
      plainText('# Titre\n\n- **gras** et [lien](urn:tunako:acme:notes:page:p1) <@bob>\n> [!INFO] note'),
    ).toBe('Titre gras et lien @bob note');
    expect(excerptOf('x'.repeat(300), 50)).toHaveLength(50);
  });

  it('reads dates', () => {
    const ref = new Date('2026-12-16T09:30:00Z');
    expect(dateIn('avant jeudi 17 décembre', ref)).toBe('2026-12-17');
    expect(dateIn('le 3 janvier', ref)).toBe('2027-01-03');
    expect(dateIn('le 21/12/2026', ref)).toBe('2026-12-21');
    expect(dateIn('le 1er février 2027', ref)).toBe('2027-02-01');
    expect(dateIn('rien', ref)).toBeUndefined();
  });
});

describe('task lines', () => {
  it('stamps a URN on a line and keeps the checkbox', () => {
    expect(stampTaskUrn('- Faire ceci', 1, TASK)).toBe(`- [ ] Faire ceci ${TASK}`);
    expect(stampTaskUrn('/task Faire cela', 1, TASK)).toBe(`- [ ] Faire cela ${TASK}`);
    expect(stampTaskUrn('- [ ] Déjà une case', 1, TASK)).toBe(`- [ ] Déjà une case ${TASK}`);
    expect(stampTaskUrn(`- [ ] Déjà ${TASK}`, 1, TASK)).toBe(`- [ ] Déjà ${TASK}`);
  });

  it('ticks and reads the state of a line by task URN', () => {
    const md = `- [ ] A ${TASK}\n- [x] B urn:tunako:acme:tasks:task:t8`;
    expect(setTaskChecked(md, TASK, true)).toEqual({
      markdown: `- [x] A ${TASK}\n- [x] B urn:tunako:acme:tasks:task:t8`,
      changed: true,
    });
    expect(setTaskChecked(md, 'urn:tunako:acme:tasks:task:nope', true).changed).toBe(false);
    expect([...taskStates(md)]).toEqual([
      [TASK, false],
      ['urn:tunako:acme:tasks:task:t8', true],
    ]);
  });

  it('knows an invitee by first name or full name, and gives the assignee and the date', () => {
    const names = ['Karim Haddad', 'Thomas Girard'];
    const md =
      '- Karim doit envoyer le devis v4 avant jeudi 17 décembre.\n- Thomas Girard doit confirmer le délai.\n- Karimou doit rien.';
    const found = detectActions(md, names, new Date('2026-12-16T09:00:00Z'));
    expect(found.map((a) => [a.assigneeName, a.dueOn])).toEqual([
      ['Karim Haddad', '2026-12-17'],
      ['Thomas Girard', undefined],
    ]);
  });

  it('finds an action once, however many ways point at it', () => {
    const md = ['## Actions', '- [ ] Envoyer le devis', '/task Envoyer le devis'].join('\n');
    expect(detectActions(md, [], new Date()).map((a) => a.text)).toEqual(['Envoyer le devis']);
  });
});

describe('lineDiff', () => {
  it('numbers the lines of each side', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { op: 'equal', text: 'a', fromLine: 1, toLine: 1 },
      { op: 'remove', text: 'b', fromLine: 2 },
      { op: 'equal', text: 'c', fromLine: 3, toLine: 2 },
      { op: 'add', text: 'd', toLine: 3 },
    ]);
  });
});
