// Markdown <-> Yjs, with no browser. The Yjs state of a page is a cache of its Markdown (see collab.ts):
// these two functions are the whole bridge, and they use the same extensions as the editor.
import { getSchema } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { prosemirrorJSONToYDoc, updateYFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { dialectExtensions } from './extensions';

/** The Yjs fragment TipTap's Collaboration extension uses by default. */
export const FRAGMENT = 'default';

const extensions = dialectExtensions({ collab: true });
const schema = getSchema(extensions);
const manager = new MarkdownManager({ extensions });

export function markdownToJson(markdown: string) {
  return manager.parse(markdown);
}

/** The serializer leaves two blank lines around a table or a card: one is enough, except inside a code block. */
function tidy(md: string): string {
  return md
    .split(/(```[\s\S]*?```)/g)
    .map((part, i) => (i % 2 ? part : part.replace(/\n{3,}/g, '\n\n')))
    .join('')
    .trim();
}

export function jsonToMarkdown(json: Parameters<MarkdownManager['serialize']>[0]): string {
  return tidy(manager.serialize(json));
}

export function markdownToYDoc(markdown: string): Y.Doc {
  return prosemirrorJSONToYDoc(schema, markdownToJson(markdown), FRAGMENT);
}

export function yDocToMarkdown(doc: Y.Doc): string {
  return jsonToMarkdown(yDocToProsemirrorJSON(doc, FRAGMENT));
}

/** Parse then serialize: what the editor would store for this text. Used to compare, never to rewrite silently. */
export function normalize(markdown: string): string {
  return jsonToMarkdown(markdownToJson(markdown));
}

/** Replaces what is in a live document by the nodes of `markdown`, as a diff (what did not change keeps its Yjs identity). */
export function replaceInDoc(doc: Y.Doc, markdown: string): void {
  const node = schema.nodeFromJSON(markdownToJson(markdown));
  updateYFragment(doc, doc.getXmlFragment(FRAGMENT), node, { mapping: new Map(), isOMark: new Map() });
}
