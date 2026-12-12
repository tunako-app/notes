import { useQuery } from '@tanstack/react-query';
import { parseUrn } from '@tunako/react';
import { useState } from 'react';
import { Link, Navigate, useLocation, useParams, useSearchParams } from 'react-router';
import { useNotes } from './api';
import { plural, when } from './format';
import { useSpaces, useTree } from './queries';
import { ShareDialog } from './share';
import { useDialogs } from './shell';
import type { PageSummary, SearchHit } from './types';
import { Empty, Pill, Spinner } from './ui';

/** `/s/-` goes to the company space; a space with a home page opens it; else the space lists its first level. */
export function SpaceHome() {
  const { spaceId = '' } = useParams();
  const spaces = useSpaces();
  const tree = useTree(spaceId === '-' ? undefined : spaceId);
  const dialogs = useDialogs();
  const [sharing, setSharing] = useState(false);
  if (spaces.isPending) return <Spinner what="Chargement des espaces…" />;
  if (spaceId === '-') {
    const first =
      spaces.data?.find((s) => s.kind === 'company') ??
      spaces.data?.find((s) => s.kind !== 'personal') ??
      spaces.data?.[0];
    return first ? (
      <Navigate to={`/s/${first.id}`} replace />
    ) : (
      <Empty>Vous n'avez accès à aucun espace pour l'instant.</Empty>
    );
  }
  const space = spaces.data?.find((s) => s.id === spaceId);
  if (!space) return <Empty>Cet espace n'existe pas, ou vous n'y avez pas accès.</Empty>;
  if (space.homePageId) return <Navigate to={`/p/${space.homePageId}`} replace />;
  const roots = (tree.data ?? []).filter((p) => !p.parentId);
  return (
    <section className="nt-space-home">
      <header className="nt-head">
        <div>
          <h1>{space.name}</h1>
          <p className="tk-muted">
            {space.kind === 'personal'
              ? 'Notes personnelles, visibles de vous seul.'
              : (space.description ?? 'Espace du wiki.')}{' '}
            {plural(space.pageCount ?? 0, 'page', 'pages')}
            {space.restricted && <Pill tone="warn">Restreint</Pill>}
            {space.archived && <Pill tone="warn">Archivé</Pill>}
          </p>
        </div>
        <div className="nt-head__actions">
          {space.kind !== 'personal' && (
            <button type="button" className="tk-btn" onClick={() => setSharing(true)}>
              Partager
            </button>
          )}
          {(space.role === 'editor' || space.role === 'admin') && !space.archived && (
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => dialogs('page')}>
              Nouvelle page
            </button>
          )}
        </div>
      </header>
      {roots.length === 0 ? (
        <Empty>Cet espace est vide. Créez la première page, ou déposez-en une depuis l'arborescence.</Empty>
      ) : (
        <ul className="nt-cards">
          {roots.map((p) => (
            <li key={p.id}>
              <PageCard page={p} spaceName={space.name} />
            </li>
          ))}
        </ul>
      )}
      {sharing && <ShareDialog space={space} onClose={() => setSharing(false)} />}
    </section>
  );
}

export function PageCard({
  page,
  spaceName,
  author,
}: {
  page: PageSummary;
  spaceName?: string;
  author?: string;
}) {
  return (
    <Link to={`/p/${page.id}`} className="nt-card">
      <strong>{page.title || 'Sans titre'}</strong>
      <span className="tk-muted nt-card__excerpt">{page.excerpt}</span>
      {spaceName && <Pill>{spaceName}</Pill>}
      <small className="tk-muted">
        {author ? `${author}, ` : ''}
        {when(page.updatedAt)}
      </small>
    </Link>
  );
}

export function Search() {
  const notes = useNotes();
  const [params] = useSearchParams();
  const q = params.get('q') ?? '';
  const hits = useQuery({
    queryKey: ['search', q],
    enabled: q !== '',
    queryFn: () => notes.get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  });
  return (
    <section>
      <h1>Résultats pour « {q} »</h1>
      {hits.isPending && q !== '' && <Spinner what="Recherche…" />}
      {hits.data?.length === 0 && (
        <Empty>Aucune page ne correspond, parmi celles que vous pouvez lire.</Empty>
      )}
      <ul className="nt-results">
        {(hits.data ?? []).map((h) => (
          <li key={h.pageId}>
            <Link to={`/p/${h.pageId}`}>{h.title}</Link> <Pill>{h.spaceName}</Pill>
            {/* The excerpt only carries <mark> tags, put there by Notes around the matches. */}
            {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the API escapes the text and adds only <mark> */}
            <p className="tk-muted" dangerouslySetInnerHTML={{ __html: h.excerpt ?? '' }} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** `/r/<urn>` is what a card of Notes links to: a page or a space. A trashed page goes to the trash, to be restored. */
export function Resolve() {
  const { pathname } = useLocation();
  const urn = decodeURIComponent(pathname.replace(/^\/r\//, ''));
  const p = parseUrn(urn);
  const notes = useNotes();
  const page = useQuery({
    queryKey: ['page', p?.id],
    enabled: p?.type === 'page',
    queryFn: () => notes.get<{ id: string; deletedAt?: string | null }>(`/api/pages/${p?.id}`),
  });
  if (p?.app !== 'notes') return <Empty>Ce lien ne mène pas à une page de Notes.</Empty>;
  if (p.type === 'space') return <Navigate to={`/s/${p.id}`} replace />;
  if (page.isPending) return <Spinner what="Ouverture de la page…" />;
  if (page.isError) return <Empty>Cette page n'existe pas, ou vous n'avez pas le droit de la lire.</Empty>;
  return <Navigate to={page.data?.deletedAt ? '/trash' : `/p/${p.id}`} replace />;
}

/** "Mes notes": the personal space. */
export function Mine() {
  const spaces = useSpaces();
  if (spaces.isPending) return <Spinner what="Chargement…" />;
  const mine = spaces.data?.find((s) => s.kind === 'personal');
  return mine ? (
    <Navigate to={`/s/${mine.id}`} replace />
  ) : (
    <Empty>Votre espace personnel est créé à votre arrivée.</Empty>
  );
}
