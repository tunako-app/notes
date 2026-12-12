// The Markdown dialect of a Notes page, as TipTap extensions. This file is shared by the server (which builds
// the Yjs state from a page's Markdown and writes it back) and by the web editor, so both sides agree on what
// every construct is. The conventions are the ones of the contract (openapi/notes.yaml): an internal link is a
// Markdown link to the page URN, a card is a URN alone in its paragraph, a mention is `<@userId>`, a callout is
// a blockquote starting with `> [!INFO]`, `> [!WARNING]` or `> [!NOTE]`, a task checkbox line may carry a URN.
import { type AnyExtension, mergeAttributes, Node } from '@tiptap/core';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import { Markdown } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';

/** The part of a DOM element these extensions read: the server has no DOM types. */
type El = { dataset: Record<string, string | undefined> };

const URN = 'urn:tunako:[a-z0-9-]+:[a-z]+:[a-z]+:[A-Za-z0-9_-]+';
const CARD_LINE = new RegExp(`^<?(${URN})>?[ \\t]*(?:\\n|$)`);
const MENTION = /^<@([A-Za-z0-9_.-]+)>/;
const CALLOUT = /^> \[!(INFO|WARNING|NOTE)\][ \t]*([^\n]*)(?:\n|$)((?:>[^\n]*(?:\n|$))*)/;

export type CalloutKind = 'INFO' | 'WARNING' | 'NOTE';

/** `> [!INFO] text` : a blockquote with a kind. Its body is ordinary blocks. */
export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { kind: { default: 'INFO' } };
  },
  parseHTML() {
    return [{ tag: 'div[data-callout]', getAttrs: (el) => ({ kind: (el as El).dataset.callout }) }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-callout': node.attrs.kind, class: 'nt-callout' }),
      0,
    ];
  },
  markdownTokenName: 'callout',
  markdownTokenizer: {
    name: 'callout',
    level: 'block',
    start: (src) => src.search(/^> \[!(INFO|WARNING|NOTE)\]/m),
    tokenize(src, _tokens, lexer) {
      const m = CALLOUT.exec(src);
      if (!m) return undefined;
      const body = [m[2], ...m[3].split('\n')]
        .map((l) => l.replace(/^> ?/, ''))
        .join('\n')
        .trim();
      return { type: 'callout', raw: m[0], kind: m[1], tokens: lexer.blockTokens(body) } as never;
    },
  },
  parseMarkdown: (token, h) =>
    h.createNode(
      'callout',
      { kind: (token as unknown as { kind: string }).kind },
      h.parseChildren(token.tokens ?? []),
    ),
  renderMarkdown: (node, h) => {
    const inner = h.renderChildren(node.content ?? [], '\n\n');
    const lines = inner.split('\n').map((l) => (l ? `> ${l}` : '>'));
    return [`> [!${node.attrs?.kind ?? 'INFO'}]`, ...lines].join('\n');
  },
});

/** `<@userId>` : a person, notified when written in a comment or a page. */
export const Mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { id: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'span[data-mention]', getAttrs: (el) => ({ id: (el as El).dataset.mention }) }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, { 'data-mention': node.attrs.id, class: 'nt-mention' }),
      `@${node.attrs.id}`,
    ];
  },
  markdownTokenName: 'mention',
  markdownTokenizer: {
    name: 'mention',
    level: 'inline',
    start: (src) => src.indexOf('<@'),
    tokenize(src) {
      const m = MENTION.exec(src);
      return m ? ({ type: 'mention', raw: m[0], id: m[1] } as never) : undefined;
    },
  },
  parseMarkdown: (token, h) => h.createNode('mention', { id: (token as unknown as { id: string }).id }),
  renderMarkdown: (node) => `<@${node.attrs?.id}>`,
});

/** A URN alone in its paragraph: the web shows the object as a live card, Markdown keeps the bare URN. */
export const RefCard = Node.create({
  name: 'refCard',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { urn: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'div[data-card]', getAttrs: (el) => ({ urn: (el as El).dataset.card }) }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-card': node.attrs.urn, class: 'nt-card' }),
      node.attrs.urn,
    ];
  },
  markdownTokenName: 'refCard',
  markdownTokenizer: {
    name: 'refCard',
    level: 'block',
    // A card starts a line: a URN inside a sentence stays text.
    start: (src) => src.search(new RegExp(`^<?${URN}`, 'm')),
    tokenize(src) {
      const m = CARD_LINE.exec(src);
      return m ? ({ type: 'refCard', raw: m[0], urn: m[1] } as never) : undefined;
    },
  },
  parseMarkdown: (token, h) => h.createNode('refCard', { urn: (token as unknown as { urn: string }).urn }),
  renderMarkdown: (node) => String(node.attrs?.urn ?? ''),
});

/**
 * The extensions of the editor and of the server-side converter. `collab` drops the editor's own undo stack (the
 * Yjs one replaces it). The web gives the mention and the card a node view of its own: same schema, a nicer face.
 */
export function dialectExtensions(
  opts: { collab?: boolean; mention?: AnyExtension; refCard?: AnyExtension } = {},
): AnyExtension[] {
  return [
    StarterKit.configure({
      ...(opts.collab ? { undoRedo: false } : {}),
      link: { openOnClick: false, protocols: ['urn'] },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false } }),
    Callout,
    opts.mention ?? Mention,
    opts.refCard ?? RefCard,
    Markdown,
  ];
}
