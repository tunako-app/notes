import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Editor } from '@tiptap/core';
import { useDirectory, useUser } from '@tunako/react';
import { Fragment, type ReactNode, useState } from 'react';
import { errorText, useNotes } from './api';
import { when } from './format';
import type { Comment, Page, Thread } from './types';
import { Avatar, Pill } from './ui';

/** A comment's text with each `<@id>` shown as the person's name. */
function Text({ text }: { text: string }) {
  const { nameOf } = useDirectory();
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/<@([A-Za-z0-9_.-]+)>/g)) {
    parts.push(text.slice(last, m.index));
    parts.push(
      <span key={m.index} className="nt-mention">
        @{nameOf(m[1])}
      </span>,
    );
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(text.slice(last));
  return (
    <>
      {parts.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one string, never reordered
        <Fragment key={i}>{p}</Fragment>
      ))}
    </>
  );
}

/** A box to write in, with a picker that puts `<@userId>` where the caret is. */
function Composer({
  label,
  onSend,
  busy,
  placeholder,
  submit,
}: {
  label: string;
  onSend: (text: string) => void;
  busy: boolean;
  placeholder: string;
  submit: string;
}) {
  const { people } = useDirectory();
  const [text, setText] = useState('');
  const id = `c-${label.replace(/\W/g, '')}`;
  return (
    <form
      className="nt-composer"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) {
          onSend(text.trim());
          setText('');
        }
      }}
    >
      <label htmlFor={id} className="nt-eyebrow">
        {label}
      </label>
      <textarea
        id={id}
        className="tk-input"
        rows={2}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="nt-composer__row">
        <button
          type="submit"
          className="tk-btn tk-btn--primary tk-btn--small"
          disabled={busy || !text.trim()}
        >
          {submit}
        </button>
        <select
          className="tk-input nt-composer__mention"
          aria-label="Mentionner une personne"
          value=""
          onChange={(e) =>
            e.target.value && setText((t) => `${t}${t && !t.endsWith(' ') ? ' ' : ''}<@${e.target.value}> `)
          }
        >
          <option value="">@ Mentionner</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
    </form>
  );
}

export function CommentsPanel({ page, editor }: { page: Page; editor: Editor | null }) {
  const notes = useNotes();
  const qc = useQueryClient();
  const user = useUser();
  const { nameOf } = useDirectory();
  const key = ['comments', page.id];
  const threads = useQuery({
    queryKey: key,
    queryFn: () => notes.get<Thread[]>(`/api/pages/${page.id}/comments`),
  });
  const [quote, setQuote] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const add = useMutation({
    mutationFn: (v: { text: string; threadId?: string; quote?: string }) =>
      notes.post<Comment & { unreachable?: string[] }>(`/api/pages/${page.id}/comments`, {
        text: v.text,
        ...(v.threadId ? { threadId: v.threadId } : { anchor: { quote: v.quote } }),
      }),
    onSuccess: () => {
      setQuote(null);
      void refresh();
    },
  });
  const resolve = useMutation({
    mutationFn: (v: { id: string; resolved: boolean }) =>
      notes.put(`/api/comments/${v.id}/resolved`, { resolved: v.resolved }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => notes.del(`/api/comments/${id}`),
    onSuccess: refresh,
  });
  const open = (threads.data ?? []).filter((t) => !t.resolved).length;

  const selection = () => {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    const text = editor.state.doc.textBetween(from, to, ' ').trim();
    if (text) setQuote(text.slice(0, 500));
  };

  return (
    <section className="nt-side-card" aria-labelledby="com-h">
      <header className="nt-side-card__head">
        <h2 id="com-h" className="nt-eyebrow">
          Commentaires
        </h2>
        {open > 0 && (
          <Pill tone="info">
            {open} fil{open > 1 ? 's' : ''} ouvert{open > 1 ? 's' : ''}
          </Pill>
        )}
      </header>
      {(threads.data ?? []).length === 0 && (
        <p className="tk-muted">Aucun commentaire. Sélectionnez un passage pour le commenter.</p>
      )}
      {(threads.data ?? []).map((t) => (
        <div key={t.id} className={`nt-thread${t.resolved ? ' is-resolved' : ''}`}>
          {t.anchor?.quote && (
            <blockquote className={t.orphaned ? 'is-orphaned' : ''}>
              « {t.anchor.quote} » {t.orphaned && <small>(passage supprimé)</small>}
            </blockquote>
          )}
          {t.comments.map((c) => (
            <div key={c.id} className="nt-comment">
              <Avatar id={c.authorId} name={nameOf(c.authorId)} size={24} />
              <div>
                <strong>{nameOf(c.authorId)}</strong> <small className="tk-muted">{when(c.createdAt)}</small>
                <p>
                  <Text text={c.text} />
                </p>
                {c.unreachable && c.unreachable.length > 0 && (
                  <small className="tk-muted">
                    Ne voient pas la page, non prévenus : {c.unreachable.map(nameOf).join(', ')}
                  </small>
                )}
                {(c.authorId === user.id || page.can.admin) && (
                  <button type="button" className="nt-linkbtn" onClick={() => remove.mutate(c.id)}>
                    Supprimer
                  </button>
                )}
              </div>
            </div>
          ))}
          {page.can.comment && (
            <>
              {!t.resolved && (
                <Composer
                  label="Répondre au fil"
                  busy={add.isPending}
                  placeholder="Répondre, @ pour mentionner"
                  submit="Répondre"
                  onSend={(text) => add.mutate({ text, threadId: t.id })}
                />
              )}
              <button
                type="button"
                className="tk-btn tk-btn--small"
                onClick={() => resolve.mutate({ id: t.comments[0].id, resolved: !t.resolved })}
              >
                {t.resolved ? 'Rouvrir le fil' : 'Résoudre le fil'}
              </button>
            </>
          )}
        </div>
      ))}
      {page.can.comment &&
        (quote === null ? (
          <button
            type="button"
            className="tk-btn tk-btn--small"
            onMouseDown={(e) => e.preventDefault()}
            onClick={selection}
          >
            Commenter la sélection
          </button>
        ) : (
          <div className="nt-thread">
            <blockquote>« {quote} »</blockquote>
            <Composer
              label="Nouveau commentaire"
              busy={add.isPending}
              placeholder="Votre commentaire, @ pour mentionner"
              submit="Commenter"
              onSend={(text) => add.mutate({ text, quote })}
            />
            <button type="button" className="nt-linkbtn" onClick={() => setQuote(null)}>
              Annuler
            </button>
          </div>
        ))}
      {(add.error || remove.error) && (
        <p className="tk-error" role="alert">
          {errorText(add.error ?? remove.error)}
        </p>
      )}
    </section>
  );
}
