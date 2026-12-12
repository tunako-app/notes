import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { markdownToYDoc, normalize, replaceInDoc, yDocToMarkdown } from './markdown';

const MD = `# Titre

Un paragraphe avec **gras**, *italique*, [une page](urn:tunako:acme:notes:page:p42) et <@alice>.

- [ ] Relancer Verdier urn:tunako:acme:tasks:task:t7
- [x] Fait

> [!INFO] **À savoir.** Les devis de plus de 15 000 € passent par la direction.

| Montant | Remise |
| --- | --- |
| 5 000 | 0 % |

urn:tunako:acme:tasks:task:t7

1. un
2. deux

> Une citation

\`\`\`ts
const a = 1;


const b = 2;
\`\`\`

---

Fin`;

describe('the Markdown dialect', () => {
  it('keeps every convention of the contract through the Yjs state, and is stable', () => {
    const once = normalize(MD);
    expect(normalize(once)).toBe(once);
    expect(yDocToMarkdown(markdownToYDoc(MD))).toBe(once);
    for (const must of [
      '<@alice>',
      '[une page](urn:tunako:acme:notes:page:p42)',
      '- [ ] Relancer Verdier urn:tunako:acme:tasks:task:t7',
      '- [x] Fait',
      '> [!INFO]',
      '| Montant',
      '\nurn:tunako:acme:tasks:task:t7\n',
      '```ts',
      'const a = 1;\n\n\nconst b = 2;',
    ]) {
      expect(once).toContain(must);
    }
  });

  it('shows a callout, a mention and a card as nodes, not as text', () => {
    const doc = markdownToYDoc('> [!WARNING] Attention\n\nurn:tunako:acme:drive:file:f1\n\nSalut <@bob>');
    const xml = doc.getXmlFragment('default').toString();
    expect(xml).toContain('<callout kind="WARNING">');
    expect(xml).toContain('<refcard urn="urn:tunako:acme:drive:file:f1">');
    expect(xml).toContain('<mention id="bob">');
  });

  it('replaces the content of a live document as a diff', () => {
    const doc = markdownToYDoc('Un.\n\nDeux.');
    const before = doc.getXmlFragment('default').get(0);
    replaceInDoc(doc, 'Un.\n\nDeux.\n\nTrois.');
    expect(yDocToMarkdown(doc)).toBe('Un.\n\nDeux.\n\nTrois.');
    // What did not change keeps its identity: a cursor in the first paragraph stays where it was.
    expect(doc.getXmlFragment('default').get(0)).toBe(before);
    expect(doc).toBeInstanceOf(Y.Doc);
  });
});
