import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Editor } from '@tiptap/core';
import { useApps, useConfig, useDirectory, useUser } from '@tunako/react';
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { errorText, useNotes } from './api';
import { CommentsPanel } from './comments';
import { PageEditor, type Presence, useHeadings } from './editor';
import { when } from './format';
import { ActionsPanel, MeetingHeader, PublishToChat } from './meeting';
import { useSpaces } from './queries';
import { ShareDialog } from './share';
import type { Links, Page } from './types';
import { Avatar, Empty, Pill, Spinner } from './ui';

export function PageView() {
  const { pageId = '' } = useParams();
  // A new page is a new editor: the Yjs document and the provider belong to the page.
  return <OpenPage key={pageId} pageId={pageId} />;
}

function OpenPage({ pageId }: { pageId: string }) {
  const notes = useNotes();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const user = useUser();
  const { nameOf } = useDirectory();
  const spaces = useSpaces();
  const page = useQuery({
    queryKey: ['page', pageId],
    queryFn: () => notes.get<Page>(`/api/pages/${pageId}`),
    retry: false,
  });
  const [editor, setEditor] = useState<Editor | null>(null);
  const [presence, setPresence] = useState<Presence[]>([]);
  const [session, setSession] = useState<'connecting' | 'live' | 'offline' | 'denied'>('connecting');
  const [sharing, setSharing] = useState(false);
  const [title, setTitle] = useState<string | null>(null);
  const onEditor = useCallback((e: Editor | null) => setEditor(e), []);
  const onPresence = useCallback((p: Presence[]) => setPresence(p), []);
  const onSession = useCallback((s: 'connecting' | 'live' | 'offline' | 'denied') => setSession(s), []);

  const rename = useMutation({
    mutationFn: (t: string) => notes.patch<Page>(`/api/pages/${pageId}`, { title: t }),
    onSuccess: (p) => {
      qc.setQueryData(['page', pageId], p);
      void qc.invalidateQueries({ queryKey: ['tree', p.spaceId] });
    },
  });
  const trash = useMutation({
    mutationFn: () => notes.del(`/api/pages/${pageId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['tree'] });
      void qc.invalidateQueries({ queryKey: ['recents'] });
      navigate(`/s/${page.data?.spaceId}`);
    },
  });
  const restore = useMutation({
    mutationFn: () => notes.post<Page>(`/api/pages/${pageId}/restore`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['page', pageId] }),
  });
  const setHome = useMutation({
    mutationFn: () => notes.patch(`/api/spaces/${page.data?.spaceId}`, { homePageId: pageId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['spaces'] }),
  });

  // The page changes under us (a rename elsewhere, an action sent, a checkbox ticked from Tasks): read it again.
  const headings = useHeadings(editor);
  useEffect(() => {
    if (session !== 'live') return;
    const t = setInterval(() => void qc.invalidateQueries({ queryKey: ['page', pageId] }), 20_000);
    return () => clearInterval(t);
  }, [session, qc, pageId]);

  if (page.isPending) return <Spinner what="Ouverture de la page…" />;
  if (page.isError || !page.data)
    return <Empty>Cette page n'existe pas, ou vous n'avez pas le droit de la lire.</Empty>;
  const p = page.data;
  const space = spaces.data?.find((s) => s.id === p.spaceId);
  const meeting = p.kind === 'meeting' ? p.meeting : null;
  const editing = presence.filter((x) => x.id !== user.id);
  const editingCount = presence.length;

  return (
    <div className="nt-page">
      <article className="nt-page__main">
        {p.deletedAt && (
          <div className="nt-banner" role="status">
            <span>Cette page est dans la corbeille.</span>
            {p.can.edit && (
              <button type="button" className="tk-btn tk-btn--small" onClick={() => restore.mutate()}>
                Restaurer
              </button>
            )}
          </div>
        )}
        <nav aria-label="Fil d'Ariane" className="nt-crumbs">
          {space && <Link to={`/s/${space.id}`}>{space.name}</Link>}
          {(p.path ?? []).slice(0, -1).map((a) => (
            <span key={a.id}>
              <span aria-hidden="true"> › </span>
              <Link to={`/p/${a.id}`}>{a.title}</Link>
            </span>
          ))}
          <span aria-hidden="true"> › </span>
          <strong aria-current="page">{p.title}</strong>
        </nav>
        <div className="nt-page__bar">
          <div className="nt-presence" aria-live="polite">
            {presence.slice(0, 4).map((x) => (
              <Avatar key={x.id} id={x.id} name={nameOf(x.id)} />
            ))}
            {editingCount > 1 && <span>{editingCount} personnes modifient</span>}
            {editingCount === 1 && editing.length === 0 && p.can.edit && session === 'live' && (
              <span className="tk-muted">Vous seul(e) modifiez</span>
            )}
          </div>
          <button type="button" className="tk-btn" onClick={() => setSharing(true)}>
            Partager
          </button>
          <Link to={`/p/${pageId}/history`} className="tk-btn">
            Versions
          </Link>
          <details className="nt-menu">
            <summary className="tk-btn nt-icon-btn" aria-label="Plus d'actions">
              ⋯
            </summary>
            <ul>
              <li>
                <button
                  type="button"
                  onClick={() => void navigator.clipboard?.writeText(`${window.location.origin}/r/${p.urn}`)}
                >
                  Copier le lien
                </button>
              </li>
              {p.can.admin && space?.homePageId !== pageId && (
                <li>
                  <button type="button" onClick={() => setHome.mutate()}>
                    Définir comme page d'accueil de l'espace
                  </button>
                </li>
              )}
              {p.can.edit && !p.deletedAt && (
                <li>
                  <button type="button" onClick={() => trash.mutate()}>
                    Envoyer à la corbeille
                  </button>
                </li>
              )}
            </ul>
          </details>
        </div>
        <TitleField
          page={p}
          value={title ?? p.title}
          onChange={setTitle}
          onCommit={(t) => t.trim() && t !== p.title && rename.mutate(t.trim())}
        />
        <p className="tk-muted nt-meta">
          {p.kind === 'meeting' ? 'Note de réunion' : 'Page'} créée par {nameOf(p.authorId)}. Dernière
          modification par {nameOf(p.lastEditorId)}, {when(p.updatedAt)}
          {space ? ` · Espace ${space.name}` : ''}
          {p.can.edit && session === 'live' ? ' · enregistrée automatiquement' : ''}
        </p>
        {session === 'offline' && (
          <p className="nt-banner" role="status">
            Connexion perdue : vos modifications sont gardées ici et fusionnées au retour du réseau.
          </p>
        )}
        {session === 'denied' && (
          <p className="nt-banner" role="alert">
            Cette page n'est plus modifiable ici (corbeille, espace archivé ou droits changés). Rechargez la
            page.
          </p>
        )}
        {rename.error && (
          <p className="tk-error" role="alert">
            {errorText(rename.error)}
          </p>
        )}
        {meeting && <MeetingHeader page={p} />}
        <PageEditor page={p} onEditor={onEditor} onPresence={onPresence} onSession={onSession} />
        {p.kind === 'meeting' && p.can.edit && <PublishToChat page={p} />}
      </article>
      <aside className="nt-page__side" aria-label="Sommaire, liens et commentaires">
        {headings.length > 0 && (
          <section className="nt-side-card" aria-labelledby="toc-h">
            <h2 id="toc-h" className="nt-eyebrow">
              Sommaire
            </h2>
            <ul className="nt-toc">
              {headings.map((h) => (
                <li key={h.pos} style={{ paddingInlineStart: (h.level - 1) * 12 }}>
                  <button
                    type="button"
                    onClick={() => {
                      const dom = editor?.view.nodeDOM(h.pos) as HTMLElement | null;
                      dom?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }}
                  >
                    {h.text}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {p.kind === 'meeting' && <ActionsPanel page={p} />}
        <Backlinks pageId={pageId} />
        <CommentsPanel page={p} editor={editor} />
      </aside>
      {sharing && space && <ShareDialog space={space} onClose={() => setSharing(false)} />}
    </div>
  );
}

function TitleField({
  page,
  value,
  onChange,
  onCommit,
}: {
  page: Page;
  value: string;
  onChange: (v: string | null) => void;
  onCommit: (v: string) => void;
}) {
  if (!page.can.edit || page.deletedAt) return <h1 className="nt-title">{page.title}</h1>;
  return (
    <>
      <label htmlFor="nt-title" className="tk-sr-only">
        Titre de la page
      </label>
      <input
        id="nt-title"
        className="nt-title nt-title--input"
        value={value}
        maxLength={200}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => {
          onCommit(value);
          onChange(null);
        }}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    </>
  );
}

function Backlinks({ pageId }: { pageId: string }) {
  const notes = useNotes();
  const links = useQuery({
    queryKey: ['links', pageId],
    queryFn: () => notes.get<Links>(`/api/pages/${pageId}/links`),
  });
  const spaces = useSpaces();
  const apps = useConfig().apps;
  const { isEnabled } = useApps();
  const back = links.data?.backlinks ?? [];
  const refs = links.data?.references ?? [];
  const rel = links.data?.relations ?? [];
  const where = (urn: string) => {
    const app = urn.split(':')[3];
    return isEnabled(app) ? `${apps[app as keyof typeof apps]}/r/${urn}` : undefined;
  };
  return (
    <section className="nt-side-card" aria-labelledby="back-h">
      <h2 id="back-h" className="nt-eyebrow">
        Pages qui citent celle-ci
      </h2>
      {back.length === 0 ? (
        <p className="tk-muted">Aucune page n'y renvoie pour l'instant.</p>
      ) : (
        <ul className="nt-backlinks">
          {back.map((b) => (
            <li key={b.id}>
              <Link to={`/p/${b.id}`}>{b.title}</Link>
              <small className="tk-muted">
                {spaces.data?.find((s) => s.id === b.spaceId)?.name} · {b.excerpt}
              </small>
            </li>
          ))}
        </ul>
      )}
      {(refs.length > 0 || rel.length > 0) && (
        <>
          <h3 className="nt-eyebrow">Liens</h3>
          <ul className="nt-backlinks">
            {[...rel.map((r) => ({ urn: r.urn, rel: r.rel })), ...refs].map((r) => (
              <li key={`${r.rel}${r.urn}`}>
                {where(r.urn) ? (
                  <a href={where(r.urn)}>{r.urn.split(':').slice(3, 5).join(' ')}</a>
                ) : (
                  <span>{r.urn.split(':').slice(3, 5).join(' ')}</span>
                )}{' '}
                <Pill>{r.rel}</Pill>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
