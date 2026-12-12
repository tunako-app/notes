import { type Editor, Extension, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion';
import { type ReactNode, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
export const matches = (label: string, q: string) => fold(label).includes(fold(q));

function Menu<T>({
  items,
  selected,
  label,
  onPick,
  empty,
  title,
}: {
  items: T[];
  selected: number;
  label: (t: T, i: number) => ReactNode;
  onPick: (i: number) => void;
  empty: string;
  title: string;
}) {
  return (
    <div className="nt-pop" role="presentation">
      {items.length === 0 ? (
        <p className="nt-pop__empty tk-muted">{empty}</p>
      ) : (
        <div role="listbox" aria-label={title}>
          {items.map((item, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is rebuilt from the query at each keystroke
              key={i}
              role="option"
              tabIndex={-1}
              aria-selected={i === selected}
              className={i === selected ? 'is-selected' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(i);
              }}
            >
              {label(item, i)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A popup under the caret, driven by the suggestion plugin: arrows and Enter pick, Escape closes. */
function popup<T>(opts: { title: string; empty: string; label: (t: T, i: number) => ReactNode }) {
  return () => {
    let el: HTMLDivElement | null = null;
    let root: Root | null = null;
    let selected = 0;
    let props: SuggestionProps<T> | null = null;
    const draw = () => {
      if (!el || !root || !props) return;
      const rect = props.clientRect?.();
      if (rect) {
        el.style.left = `${rect.left + window.scrollX}px`;
        el.style.top = `${rect.bottom + window.scrollY + 4}px`;
      }
      const p = props;
      root.render(
        <StrictMode>
          <Menu
            items={p.items}
            selected={selected}
            label={opts.label}
            empty={opts.empty}
            title={opts.title}
            onPick={(i) => p.items[i] !== undefined && p.command(p.items[i])}
          />
        </StrictMode>,
      );
    };
    return {
      onStart(p: SuggestionProps<T>) {
        props = p;
        selected = 0;
        el = document.createElement('div');
        el.className = 'nt-pop-anchor';
        document.body.appendChild(el);
        root = createRoot(el);
        draw();
      },
      onUpdate(p: SuggestionProps<T>) {
        props = p;
        selected = Math.min(selected, Math.max(0, p.items.length - 1));
        draw();
      },
      onKeyDown({ event }: SuggestionKeyDownProps) {
        if (!props) return false;
        const n = props.items.length;
        if (event.key === 'ArrowDown') selected = n ? (selected + 1) % n : 0;
        else if (event.key === 'ArrowUp') selected = n ? (selected + n - 1) % n : 0;
        else if (event.key === 'Enter' && n) {
          props.command(props.items[selected]);
          return true;
        } else if (event.key === 'Escape') {
          el?.remove();
          return true;
        } else return false;
        draw();
        return true;
      },
      onExit() {
        root?.unmount();
        el?.remove();
        el = null;
        root = null;
      },
    };
  };
}

function suggestion<T>(opts: {
  name: string;
  char: string;
  allowSpaces?: boolean;
  startOfLine?: boolean;
  items: (query: string) => T[] | Promise<T[]>;
  label: (t: T, i: number) => ReactNode;
  empty: string;
  title: string;
  command: (editor: Editor, range: Range, item: T) => void;
}) {
  return Extension.create({
    name: opts.name,
    addProseMirrorPlugins() {
      return [
        Suggestion<T, T>({
          editor: this.editor,
          pluginKey: new PluginKey(opts.name),
          char: opts.char,
          allowSpaces: opts.allowSpaces,
          startOfLine: opts.startOfLine,
          items: ({ query }) => opts.items(query),
          command: ({ editor, range, props }) => opts.command(editor, range, props),
          render: popup<T>({ title: opts.title, empty: opts.empty, label: opts.label }),
        }),
      ];
    },
  });
}

// ---- the "/" menu ----

export interface SlashItem {
  group: 'Blocs' | 'Objets';
  label: string;
  hint?: string;
  v2?: boolean;
  run: (editor: Editor, range: Range) => void;
}

export function slashItems(extra: {
  pickObject: (editor: Editor, range: Range) => void;
  tasksAvailable: boolean;
}): SlashItem[] {
  const block = (
    label: string,
    run: (c: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>,
  ): SlashItem => ({
    group: 'Blocs',
    label,
    run: (editor, range) => {
      run(editor.chain().focus().deleteRange(range)).run();
    },
  });
  return [
    block('Titre 1', (c) => c.setNode('heading', { level: 1 })),
    block('Titre 2', (c) => c.setNode('heading', { level: 2 })),
    block('Titre 3', (c) => c.setNode('heading', { level: 3 })),
    block('Liste à puces', (c) => c.toggleBulletList()),
    block('Liste numérotée', (c) => c.toggleOrderedList()),
    block('Cases à cocher', (c) => c.toggleTaskList()),
    block('Citation', (c) => c.toggleBlockquote()),
    block('Bloc de code', (c) => c.toggleCodeBlock()),
    block('Tableau', (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true })),
    block('Appel (info)', (c) =>
      c.insertContent({ type: 'callout', attrs: { kind: 'INFO' }, content: [{ type: 'paragraph' }] }),
    ),
    block('Appel (alerte)', (c) =>
      c.insertContent({ type: 'callout', attrs: { kind: 'WARNING' }, content: [{ type: 'paragraph' }] }),
    ),
    block('Séparateur', (c) => c.setHorizontalRule()),
    ...(extra.tasksAvailable
      ? [
          {
            group: 'Objets' as const,
            label: 'Tâche',
            hint: 'Une case à cocher, à envoyer vers Tasks',
            run: (editor: Editor, range: Range) => {
              editor.chain().focus().deleteRange(range).toggleTaskList().run();
            },
          },
        ]
      : []),
    {
      group: 'Objets',
      label: "Carte d'un objet",
      hint: 'Fichier Drive, tâche, page, mail…',
      run: extra.pickObject,
    },
    { group: 'Objets', label: 'Facture', v2: true, run: () => undefined },
  ];
}

export const SlashCommand = (items: SlashItem[]) =>
  suggestion<SlashItem>({
    name: 'slashCommand',
    char: '/',
    startOfLine: false,
    title: 'Insérer un bloc',
    empty: 'Aucun bloc ne porte ce nom.',
    items: (q) => items.filter((i) => matches(i.label, q)),
    label: (i) => (
      <>
        <span className="nt-pop__group">{i.group}</span> {i.label}{' '}
        {i.v2 && <span className="nt-pill nt-pill--v2">V2</span>}
        {i.hint && <small className="tk-muted"> {i.hint}</small>}
      </>
    ),
    command: (editor, range, item) => {
      if (!item.v2) item.run(editor, range);
    },
  });

// ---- "[[" links to pages ----

export interface PageRef {
  id: string;
  urn: string;
  title: string;
  spaceName?: string;
}

export const PageLink = (find: (q: string) => Promise<PageRef[]>) =>
  suggestion<PageRef>({
    name: 'pageLink',
    char: '[[',
    allowSpaces: true,
    title: 'Lier une page',
    empty: 'Aucune page ne porte ce nom.',
    items: (q) => find(q),
    label: (p) => (
      <>
        {p.title} {p.spaceName && <small className="tk-muted">{p.spaceName}</small>}
      </>
    ),
    command: (editor, range, p) => {
      // The link is a Markdown link to the page URN: it follows a rename or a move because the id never changes.
      editor
        .chain()
        .focus()
        .insertContentAt(range, [
          { type: 'text', text: p.title, marks: [{ type: 'link', attrs: { href: p.urn } }] },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
  });

// ---- "@" mentions ----

export interface PersonRef {
  id: string;
  name: string;
}

export const MentionPicker = (people: () => PersonRef[]) =>
  suggestion<PersonRef>({
    name: 'mentionPicker',
    char: '@',
    title: 'Mentionner une personne',
    empty: 'Personne ne porte ce nom.',
    items: (q) =>
      people()
        .filter((p) => matches(p.name, q))
        .slice(0, 8),
    label: (p) => p.name,
    command: (editor, range, p) => {
      editor
        .chain()
        .focus()
        .insertContentAt(range, [
          { type: 'mention', attrs: { id: p.id } },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
  });
