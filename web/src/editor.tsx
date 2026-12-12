import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import Placeholder from '@tiptap/extension-placeholder';
import {
  EditorContent,
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  useEditorState,
} from '@tiptap/react';
import { RefCard as TunakoCard, useApps, useConfig, useDirectory, useUser } from '@tunako/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import * as Y from 'yjs';
import { dialectExtensions, Mention, RefCard } from '../../src/dialect/extensions';
import { useNotes, useTokenReader } from './api';
import { colorOf, idOf } from './format';
import { useNotesConfig } from './queries';
import { MentionPicker, PageLink, type PageRef, SlashCommand, slashItems } from './suggestions';
import type { Page, SearchHit } from './types';

function CardView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper className="nt-cardnode" contentEditable={false}>
      <TunakoCard urn={String(node.attrs.urn)} />
    </NodeViewWrapper>
  );
}

function MentionView({ node }: NodeViewProps) {
  const { nameOf } = useDirectory();
  return (
    <NodeViewWrapper as="span" className="nt-mention">
      @{nameOf(String(node.attrs.id))}
    </NodeViewWrapper>
  );
}

const WebMention = Mention.extend({ addNodeView: () => ReactNodeViewRenderer(MentionView) });
const WebCard = RefCard.extend({ addNodeView: () => ReactNodeViewRenderer(CardView) });

export interface Presence {
  id: string;
  color: string;
}

/**
 * The editor of a page: TipTap on a Yjs document that a Hocuspocus provider shares through `/collab`. The Markdown
 * is not here: the server builds this document from it when the first editor connects and writes it back after
 * the last edit. A reader gets the same view without the right to type.
 */
export function PageEditor({
  page,
  onEditor,
  onPresence,
  onSession,
}: {
  page: Page;
  onEditor: (e: Editor | null) => void;
  onPresence: (p: Presence[]) => void;
  onSession: (s: 'connecting' | 'live' | 'offline' | 'denied') => void;
}) {
  const config = useNotesConfig().data;
  const notes = useNotes();
  const user = useUser();
  const navigate = useNavigate();
  const readToken = useTokenReader();
  const { people, nameOf } = useDirectory();
  const { isEnabled } = useApps();
  const peopleRef = useRef(people);
  peopleRef.current = people;
  const nameRef = useRef(nameOf);
  nameRef.current = nameOf;

  const { doc, provider } = useMemo(() => {
    const d = new Y.Doc();
    const url = config?.collabUrl ?? `${window.location.origin.replace(/^http/, 'ws')}/collab`;
    const p = new HocuspocusProvider({ url, name: page.id, document: d, token: () => readToken() });
    return { doc: d, provider: p };
    // The provider belongs to the page: a new page is a new component (the route has `key`).
  }, [page.id, config?.collabUrl, readToken]);

  useEffect(() => {
    const awareness = provider.awareness;
    const publish = () => {
      const states = awareness ? [...awareness.getStates().values()] : [];
      const seen = new Map<string, Presence>();
      for (const s of states) {
        const u = (s as { user?: { id?: string; color?: string } }).user;
        if (u?.id) seen.set(u.id, { id: u.id, color: u.color ?? colorOf(u.id) });
      }
      onPresence([...seen.values()]);
    };
    awareness?.on('update', publish);
    const status = ({ status }: { status: string }) => onSession(status === 'connected' ? 'live' : 'offline');
    provider.on('status', status);
    provider.on('authenticationFailed', () => onSession('denied'));
    onSession('connecting');
    return () => {
      awareness?.off('update', publish);
      provider.off('status', status);
      provider.awareness?.destroy();
      provider.destroy();
      doc.destroy();
    };
  }, [provider, doc, onPresence, onSession]);

  const findPages = async (q: string): Promise<PageRef[]> => {
    if (!q.trim()) {
      const recent =
        await notes.get<Array<{ id: string; urn: string; title: string }>>('/api/me/recents?limit=8');
      return recent.map((p) => ({ id: p.id, urn: p.urn, title: p.title }));
    }
    const hits = await notes.get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}&limit=8`);
    return hits.map((h) => ({ id: h.pageId, urn: h.urn, title: h.title, spaceName: h.spaceName }));
  };

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable: page.can.edit && !page.deletedAt,
      extensions: [
        ...dialectExtensions({ collab: true, mention: WebMention, refCard: WebCard }),
        Collaboration.configure({ document: doc }),
        CollaborationCaret.configure({
          provider,
          // The contract's awareness: the user id and a colour. The name on the caret is looked up here.
          user: { id: user.id, color: colorOf(user.id) },
          render: (u: { id?: string; color?: string }) => {
            const caret = document.createElement('span');
            caret.className = 'nt-caret';
            caret.style.borderColor = u.color ?? '#000';
            const label = document.createElement('span');
            label.className = 'nt-caret__label';
            label.style.background = u.color ?? '#000';
            label.textContent = nameRef.current(u.id) + (u.id === user.id ? ' (vous)' : '');
            caret.appendChild(label);
            return caret;
          },
        }),
        Placeholder.configure({
          placeholder: 'Tapez « / » pour insérer un bloc, « [[ » pour lier une page, « @ » pour mentionner.',
        }),
        SlashCommand(
          slashItems({
            tasksAvailable: isEnabled('tasks'),
            pickObject: (ed, range) => {
              // A card is a URN alone in its paragraph: paste the URN of any Tunako object.
              const urn = window.prompt("URN de l'objet (fichier Drive, tâche, page, mail…)") ?? '';
              ed.chain().focus().deleteRange(range).run();
              if (/^urn:tunako:[a-z0-9-]+:[a-z]+:[a-z]+:[A-Za-z0-9_-]+$/.test(urn.trim()))
                ed.chain()
                  .focus()
                  .insertContent({ type: 'refCard', attrs: { urn: urn.trim() } })
                  .run();
            },
          }),
        ),
        PageLink(findPages),
        MentionPicker(() => peopleRef.current.map((p) => ({ id: p.id, name: p.name }))),
      ],
      editorProps: {
        attributes: {
          class: 'nt-prose',
          'aria-label': 'Contenu de la page',
          role: 'textbox',
          'aria-multiline': 'true',
        },
      },
    },
    [provider],
  );

  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor, onEditor]);

  // A link to another page of Notes opens inside the app, whatever the editor's click handling does.
  const click = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    const href = a?.getAttribute('href') ?? '';
    if (/^urn:tunako:[^:]+:notes:page:/.test(href)) {
      e.preventDefault();
      navigate(`/p/${idOf(href)}`);
    } else if (a && /^urn:tunako:/.test(href)) e.preventDefault();
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the click only follows a link inside the text, which has its own keyboard handling
    // biome-ignore lint/a11y/noStaticElementInteractions: same: a delegated click on the links of the text
    <div className="nt-editor" onClick={click}>
      {editor && page.can.edit && !page.deletedAt && <Toolbar editor={editor} />}
      <EditorContent editor={editor} />
    </div>
  );
}

/**
 * Sends a file to Drive (the caller's own Drive: attachments are Drive files, the page keeps the reference) and puts
 * its card in the page. Blocked without Drive ("stockage indisponible") and over the size limit of the settings.
 */
function useAttach(editor: Editor | null) {
  const config = useNotesConfig().data;
  const drive = useConfig().apps.drive;
  const readToken = useTokenReader();
  const [error, setError] = useState('');
  const attach = async (file: File) => {
    setError('');
    if (!config?.driveAvailable) return setError('Stockage indisponible : les pièces jointes sont bloquées.');
    if (file.size > config.maxAttachmentBytes)
      return setError(
        `Ce fichier dépasse la taille maximale d'une pièce jointe (${Math.round(config.maxAttachmentBytes / 1024 / 1024)} Mo).`,
      );
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${drive}/api/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readToken()}` },
      body: form,
    }).catch(() => null);
    if (res?.status !== 201) return setError("Le stockage n'a pas accepté le fichier.");
    const { urn } = (await res.json()) as { urn: string };
    editor?.chain().focus().insertContent({ type: 'refCard', attrs: { urn } }).run();
  };
  return { attach, error, available: config?.driveAvailable === true };
}

function Toolbar({ editor }: { editor: Editor }) {
  const { attach, error, available } = useAttach(editor);
  const on = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      h1: e.isActive('heading', { level: 1 }),
      h2: e.isActive('heading', { level: 2 }),
      h3: e.isActive('heading', { level: 3 }),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      link: e.isActive('link'),
    }),
  });
  const b = (label: string, active: boolean, run: () => void, text: string) => (
    <button
      type="button"
      className="nt-tb"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {text}
    </button>
  );
  const link = () => {
    const prev = editor.getAttributes('link').href as string | undefined;
    const href = window.prompt('Adresse du lien', prev ?? 'https://');
    if (href === null) return;
    if (href === '') editor.chain().focus().unsetLink().run();
    else editor.chain().focus().setLink({ href }).run();
  };
  return (
    <div className="nt-toolbar" role="toolbar" aria-label="Mise en forme">
      {b('Gras', on.bold, () => editor.chain().focus().toggleBold().run(), 'G')}
      {b('Italique', on.italic, () => editor.chain().focus().toggleItalic().run(), 'I')}
      {b('Barré', on.strike, () => editor.chain().focus().toggleStrike().run(), 'S')}
      {b('Code', on.code, () => editor.chain().focus().toggleCode().run(), '<>')}
      <span className="nt-tb-sep" aria-hidden="true" />
      {b('Titre 1', on.h1, () => editor.chain().focus().toggleHeading({ level: 1 }).run(), 'T1')}
      {b('Titre 2', on.h2, () => editor.chain().focus().toggleHeading({ level: 2 }).run(), 'T2')}
      {b('Titre 3', on.h3, () => editor.chain().focus().toggleHeading({ level: 3 }).run(), 'T3')}
      <span className="nt-tb-sep" aria-hidden="true" />
      {b('Liste à puces', on.bullet, () => editor.chain().focus().toggleBulletList().run(), '•')}
      {b('Liste numérotée', on.ordered, () => editor.chain().focus().toggleOrderedList().run(), '1.')}
      {b('Cases à cocher', on.task, () => editor.chain().focus().toggleTaskList().run(), 'Cases')}
      {b('Citation', on.quote, () => editor.chain().focus().toggleBlockquote().run(), 'Citation')}
      {b('Lien', on.link, link, 'Lien')}
      {b(
        'Tableau',
        false,
        () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
        'Tableau',
      )}
      {available && (
        <label className="nt-tb nt-tb--file" title="Ajouter une pièce jointe (stockée dans Drive)">
          Pièce jointe
          <input
            type="file"
            className="tk-sr-only"
            onChange={(e) => e.target.files?.[0] && void attach(e.target.files[0])}
          />
        </label>
      )}
      {b('Annuler', false, () => editor.chain().focus().undo().run(), '↶')}
      {b('Rétablir', false, () => editor.chain().focus().redo().run(), '↷')}
      {error && (
        <p className="tk-error nt-toolbar__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The headings of the open document, for the table of contents. */
export function useHeadings(editor: Editor | null): Array<{ pos: number; level: number; text: string }> {
  const [items, setItems] = useState<Array<{ pos: number; level: number; text: string }>>([]);
  useEffect(() => {
    if (!editor) return;
    const read = () => {
      const out: Array<{ pos: number; level: number; text: string }> = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.textContent.trim())
          out.push({ pos, level: node.attrs.level as number, text: node.textContent });
      });
      setItems(out);
    };
    read();
    editor.on('update', read);
    editor.on('transaction', read);
    return () => {
      editor.off('update', read);
      editor.off('transaction', read);
    };
  }, [editor]);
  return items;
}
