import { useQuery } from '@tanstack/react-query';
import { useDirectory, useUser } from '@tunako/react';
import { Link } from 'react-router';
import { useNotes } from './api';
import { useSpaces } from './queries';
import { useDialogs } from './shell';
import { spaceLabel } from './sidebar';
import { PageCard } from './spaces';
import type { PageSummary, Role } from './types';
import { Empty, Pill, Spinner } from './ui';

const ROLE: Record<Role, string> = {
  reader: 'Lecture',
  commenter: 'Commentaire',
  editor: 'Édition',
  admin: 'Administration',
};

export function Home() {
  const notes = useNotes();
  const user = useUser();
  const { nameOf } = useDirectory();
  const dialogs = useDialogs();
  const spaces = useSpaces();
  const recents = useQuery({
    queryKey: ['recents'],
    queryFn: () => notes.get<PageSummary[]>('/api/me/recents?limit=6'),
  });
  const spaceName = (id: string) => spaces.data?.find((s) => s.id === id)?.name;
  const first = user.name.split(' ')[0];
  return (
    <div className="nt-home">
      <h1>Accueil de Notes</h1>
      <p className="tk-muted">
        Bonjour {first}. Vos pages récentes, vos favoris et ce qu'on vous demande de lire.
      </p>

      <div className="nt-start">
        <button type="button" className="nt-start__card" onClick={() => dialogs('page')}>
          <span className="nt-start__icon" aria-hidden="true">
            +
          </span>
          <span>
            <strong>Nouvelle page</strong>
            <small>Page vide dans l'espace de votre choix, à partir d'un modèle ou non</small>
          </span>
        </button>
        <button type="button" className="nt-start__card" onClick={() => dialogs('meeting')}>
          <span className="nt-start__icon" aria-hidden="true">
            ◷
          </span>
          <span>
            <strong>Note de réunion</strong>
            <small>Depuis un événement de votre calendrier, avec le modèle adapté</small>
          </span>
        </button>
      </div>

      <h2>Récents</h2>
      {recents.isPending && <Spinner what="Chargement des pages récentes…" />}
      {recents.data?.length === 0 && (
        <Empty>Vous n'avez pas encore ouvert de page. Créez-en une, ou choisissez un espace.</Empty>
      )}
      <ul className="nt-cards">
        {(recents.data ?? []).map((p) => (
          <li key={p.id}>
            <PageCard page={p} spaceName={spaceName(p.spaceId)} author={nameOf(p.lastEditorId)} />
          </li>
        ))}
      </ul>

      <div className="nt-two">
        <section className="nt-panel" aria-labelledby="fav">
          <header>
            <h2 id="fav">Favoris</h2>
            <Pill tone="v2">V2</Pill>
          </header>
          <p className="tk-muted">
            Les pages épinglées pour y revenir vite arriveront dans une prochaine version.
          </p>
        </section>
        <section className="nt-panel" aria-labelledby="toread">
          <header>
            <h2 id="toread">À lire</h2>
            <Pill tone="v2">V2</Pill>
          </header>
          <p className="tk-muted">
            Les accusés de lecture demandés par vos collègues arriveront dans une prochaine version.
          </p>
        </section>
      </div>

      <h2>Espaces</h2>
      <table className="nt-table">
        <thead>
          <tr>
            <th scope="col">Espace</th>
            <th scope="col">Propriétaire</th>
            <th scope="col">Pages</th>
            <th scope="col">Votre droit</th>
          </tr>
        </thead>
        <tbody>
          {(spaces.data ?? []).map((s) => (
            <tr key={s.id}>
              <td>
                <Link to={`/s/${s.id}`}>
                  <strong>{s.name}</strong>
                </Link>{' '}
                {spaceLabel(s) && <Pill tone={s.restricted ? 'warn' : undefined}>{spaceLabel(s)}</Pill>}
              </td>
              <td>{s.ownerId ? nameOf(s.ownerId) : 'Groupe'}</td>
              <td>{s.pageCount ?? 0}</td>
              <td>{ROLE[s.role]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
