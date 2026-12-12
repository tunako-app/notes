import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { errorText, useNotes } from './api';
import { day, plural } from './format';
import { useAdmin, useSpaces } from './queries';
import type { ExportJob, TrashItem } from './types';
import { Empty, Pill, Spinner } from './ui';

export function TrashPage() {
  return (
    <div className="nt-home">
      <h1>Corbeille, import et export</h1>
      <p className="tk-muted">Retrouver une page supprimée, sortir ses pages de Notes, ou en faire entrer.</p>
      <Trash />
      <div className="nt-two">
        <Export />
        <Import />
      </div>
    </div>
  );
}

function Trash() {
  const notes = useNotes();
  const qc = useQueryClient();
  const { nameOf } = useDirectory();
  const [filter, setFilter] = useState('');
  const trash = useQuery({
    queryKey: ['trash'],
    queryFn: () => notes.get<{ items: TrashItem[] }>('/api/trash'),
  });
  const restore = useMutation({
    mutationFn: (id: string) => notes.post(`/api/pages/${id}/restore`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['trash'] });
      void qc.invalidateQueries({ queryKey: ['tree'] });
      void qc.invalidateQueries({ queryKey: ['spaces'] });
    },
  });
  const items = (trash.data?.items ?? []).filter((i) =>
    i.page.title.toLowerCase().includes(filter.toLowerCase()),
  );
  const total = Math.max(30, ...(trash.data?.items ?? []).map((i) => i.daysLeft));
  return (
    <section className="nt-panel" aria-labelledby="trash-h">
      <header>
        <div>
          <h2 id="trash-h">Corbeille</h2>
          <p className="tk-muted">
            {plural(trash.data?.items.length ?? 0, 'page supprimée', 'pages supprimées')}. Elles sont effacées
            pour de bon après {total} jours.
          </p>
        </div>
        <div>
          <label htmlFor="trash-q" className="tk-sr-only">
            Rechercher une page supprimée
          </label>
          <input
            id="trash-q"
            className="tk-input"
            placeholder="Rechercher une page supprimée"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      </header>
      {trash.isPending && <Spinner what="Chargement de la corbeille…" />}
      {trash.data && items.length === 0 && <Empty>La corbeille est vide.</Empty>}
      {items.length > 0 && (
        <table className="nt-table">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Supprimée par</th>
              <th scope="col">Le</th>
              <th scope="col">Délai</th>
              <th scope="col">
                <span className="tk-sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.page.id}>
                <td>
                  <strong>{i.page.title}</strong>
                  <small className="tk-muted nt-block">Espace {i.spaceName}</small>
                </td>
                <td>{nameOf(i.deletedBy)}</td>
                <td>{day(i.deletedAt)}</td>
                <td>
                  <strong>
                    {i.daysLeft} jour{i.daysLeft > 1 ? 's' : ''} restant{i.daysLeft > 1 ? 's' : ''}
                  </strong>{' '}
                  sur {total}
                  <progress
                    className={`nt-meter${i.daysLeft <= 5 ? ' nt-meter--low' : ''}`}
                    value={i.daysLeft}
                    max={total}
                    aria-label={`${i.daysLeft} jours restants`}
                  />
                </td>
                <td className="nt-actions">
                  <button
                    type="button"
                    className="tk-btn"
                    disabled={restore.isPending}
                    onClick={() => restore.mutate(i.page.id)}
                  >
                    Restaurer
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {restore.error && (
        <p className="tk-error" role="alert">
          {errorText(restore.error)}
        </p>
      )}
      <p className="tk-muted">
        La restauration remet la page à sa place dans l'arborescence, avec son historique et ses pièces
        jointes. Si la page parente n'existe plus, elle revient à la racine de l'espace.
      </p>
    </section>
  );
}

function Export() {
  const notes = useNotes();
  const admin = useAdmin();
  const spaces = useSpaces().data ?? [];
  const [scope, setScope] = useState<'space' | 'all'>('space');
  const [spaceId, setSpaceId] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const start = useMutation({
    mutationFn: () =>
      notes.post<ExportJob>(
        '/api/exports',
        scope === 'all' ? { all: true } : { spaceId: spaceId || spaces[0]?.id },
      ),
    onSuccess: (j) => setJobId(j.id),
  });
  const job = useQuery({
    queryKey: ['export', jobId],
    enabled: jobId !== null,
    queryFn: () => notes.get<ExportJob>(`/api/exports/${jobId}`),
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 800 : false),
  });
  const j = job.data;
  return (
    <section className="nt-panel" aria-labelledby="export-h">
      <h2 id="export-h">Exporter en Markdown</h2>
      <p className="tk-muted">Les pages sont déjà du Markdown : l'export les livre telles quelles.</p>
      <fieldset className="nt-radios">
        <legend>Ce qu'on exporte</legend>
        <label>
          <input type="radio" name="scope" checked={scope === 'space'} onChange={() => setScope('space')} />{' '}
          Un espace
        </label>
        <select
          className="tk-input"
          aria-label="Espace à exporter"
          value={spaceId || spaces[0]?.id || ''}
          disabled={scope !== 'space'}
          onChange={(e) => setSpaceId(e.target.value)}
        >
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}, {plural(s.pageCount ?? 0, 'page', 'pages')}
            </option>
          ))}
        </select>
        <label>
          <input
            type="radio"
            name="scope"
            checked={scope === 'all'}
            disabled={!admin}
            onChange={() => setScope('all')}
          />{' '}
          Tout Notes <small className="tk-muted">(administrateur, tous les espaces)</small>
        </label>
      </fieldset>
      <ul className="nt-bullets">
        <li>Un fichier .md par page, rangé comme l'arbre de l'espace.</li>
        <li>Liens entre pages convertis en liens relatifs, qui fonctionnent une fois le dossier dézippé.</li>
        <li>Pièces jointes copiées depuis Drive dans un dossier pieces-jointes.</li>
        <li>Seules les pages que vous avez le droit de lire sont incluses.</li>
      </ul>
      <button
        type="button"
        className="tk-btn tk-btn--primary"
        disabled={start.isPending || j?.status === 'running'}
        onClick={() => start.mutate()}
      >
        Exporter en Markdown
      </button>
      {start.error && (
        <p className="tk-error" role="alert">
          {errorText(start.error)}
        </p>
      )}
      {j?.status === 'running' && (
        <p role="status" aria-busy="true">
          Export en cours…
        </p>
      )}
      {j?.status === 'failed' && (
        <p className="tk-error" role="alert">
          L'export a échoué.
        </p>
      )}
      {j?.status === 'done' && (
        <p role="status">
          Export prêt : {j.pageCount} pages, {j.attachmentCount} pièces jointes.{' '}
          {j.fileUrn ? (
            "L'archive est dans votre Drive, dans « Exports »."
          ) : (
            <button
              type="button"
              className="tk-btn"
              onClick={() => void notes.save(`/api/exports/${j.id}/download`, 'notes-export.zip')}
            >
              Télécharger l'archive
            </button>
          )}
        </p>
      )}
    </section>
  );
}

function Import() {
  return (
    <section className="nt-panel" aria-labelledby="import-h">
      <header>
        <h2 id="import-h">Importer</h2>
        <Pill tone="v2">V2</Pill>
      </header>
      <p className="tk-muted">
        Reprendre un wiki existant sans tout recopier. Un rapport indiquera ce qui n'a pas pu être converti.
      </p>
      <ul className="nt-later">
        {[
          [
            'Notion',
            'Export Markdown et CSV de Notion : pages, liens internes, pièces jointes envoyées dans Drive.',
          ],
          ['Confluence', "Export d'espace Confluence : pages, hiérarchie, liens internes, pièces jointes."],
          ['OneNote', 'Carnets convertis en espaces, sections en dossiers de pages.'],
        ].map(([name, text]) => (
          <li key={name}>
            <strong>{name}</strong> <Pill tone="v2">V2</Pill>
            <span className="tk-muted">{text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
