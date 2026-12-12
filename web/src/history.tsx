import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { errorText, useNotes } from './api';
import { when } from './format';
import type { Hunk, Page, VersionItem } from './types';
import { Avatar, Empty, Pill, Spinner } from './ui';

/** Compare two versions line by line, restore one. Restoring adds a version: nothing is lost. */
export function History() {
  const { pageId = '' } = useParams();
  const notes = useNotes();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { nameOf } = useDirectory();
  const page = useQuery({
    queryKey: ['page', pageId],
    queryFn: () => notes.get<Page>(`/api/pages/${pageId}`),
  });
  const versions = useQuery({
    queryKey: ['versions', pageId],
    queryFn: () => notes.get<{ items: VersionItem[] }>(`/api/pages/${pageId}/versions?limit=200`),
  });
  const items = versions.data?.items ?? [];
  const [picked, setPicked] = useState<number[]>([]);
  const [mode, setMode] = useState<'inline' | 'side'>('inline');
  // By default: the version before the current one against the current one.
  const [from, to] =
    picked.length === 2 ? [Math.min(...picked), Math.max(...picked)] : [items[1]?.version, items[0]?.version];
  const diff = useQuery({
    queryKey: ['diff', pageId, from, to],
    enabled: from !== undefined && to !== undefined,
    queryFn: () => notes.get<{ hunks: Hunk[] }>(`/api/pages/${pageId}/versions/${from}/diff?against=${to}`),
  });
  const restore = useMutation({
    mutationFn: () => notes.post<Page>(`/api/pages/${pageId}/versions/${from}/restore`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['page', pageId] });
      void qc.invalidateQueries({ queryKey: ['versions', pageId] });
      navigate(`/p/${pageId}`);
    },
  });
  const toggle = (v: number) =>
    setPicked((p) => (p.includes(v) ? p.filter((x) => x !== v) : [...p.slice(-1), v]));
  const hunks = diff.data?.hunks ?? [];
  const added = hunks.filter((h) => h.op === 'add').length;
  const removed = hunks.filter((h) => h.op === 'remove').length;
  const find = (v: number | undefined) => items.find((i) => i.version === v);

  if (versions.isPending || page.isPending) return <Spinner what="Chargement de l'historique…" />;
  return (
    <section className="nt-history">
      <header className="nt-head">
        <div>
          <h1>Historique de « {page.data?.title} »</h1>
        </div>
        <div className="nt-head__actions">
          <Link to={`/p/${pageId}`} className="tk-btn">
            ← Retour à la page
          </Link>
          {page.data?.can.edit && (
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={from === undefined || find(from)?.current || restore.isPending}
              onClick={() => restore.mutate()}
            >
              Restaurer cette version
            </button>
          )}
        </div>
      </header>
      {restore.error && (
        <p className="tk-error" role="alert">
          {errorText(restore.error)}
        </p>
      )}
      <div className="nt-history__cols">
        <div>
          <h2>Versions</h2>
          <p className="tk-muted">
            Cochez deux versions pour les comparer. Les versions sont gardées 12 mois.
          </p>
          {items.length === 0 && <Empty>Aucune version.</Empty>}
          <ol className="nt-versions">
            {items.map((v) => (
              <li key={v.version} className={from === v.version || to === v.version ? 'is-picked' : ''}>
                <input
                  type="checkbox"
                  id={`v${v.version}`}
                  checked={picked.includes(v.version)}
                  onChange={() => toggle(v.version)}
                  aria-label={`Comparer la version du ${when(v.createdAt)}`}
                />
                <label htmlFor={`v${v.version}`}>
                  <Avatar id={v.authorIds[0] ?? '?'} name={nameOf(v.authorIds[0])} />
                  <span>
                    <strong>{when(v.createdAt)}</strong>{' '}
                    {v.current && <Pill tone="ok">Version actuelle</Pill>}
                    <small className="tk-muted">{v.authorIds.map(nameOf).join(', ')}</small>
                    <small>{v.summary}</small>
                  </span>
                </label>
              </li>
            ))}
          </ol>
          <p className="tk-muted">{items.length} versions</p>
        </div>
        <div>
          {from !== undefined && to !== undefined ? (
            <>
              <p className="nt-history__range">
                <Pill tone="info">Version de départ</Pill> {when(find(from)?.createdAt)},{' '}
                {nameOf(find(from)?.authorIds[0])} <span aria-hidden="true">→</span>{' '}
                <Pill tone={find(to)?.current ? 'ok' : 'info'}>
                  {find(to)?.current ? 'Version actuelle' : 'Version comparée'}
                </Pill>{' '}
                {when(find(to)?.createdAt)}, {nameOf(find(to)?.authorIds[0])}
              </p>
              <fieldset className="nt-seg">
                <legend className="tk-sr-only">Affichage</legend>
                <button type="button" aria-pressed={mode === 'inline'} onClick={() => setMode('inline')}>
                  En ligne
                </button>
                <button type="button" aria-pressed={mode === 'side'} onClick={() => setMode('side')}>
                  Côte à côte
                </button>
              </fieldset>
              <DiffView hunks={hunks} mode={mode} />
              <p className="tk-muted">
                {added + removed} modifications · {added} ajouts · {removed} suppressions
              </p>
              {page.data?.can.edit && (
                <p className="nt-callout-info">
                  « Restaurer cette version » remet la version de départ du {when(find(from)?.createdAt)}{' '}
                  comme texte de la page. La version actuelle n'est pas perdue : elle reste dans la liste.
                </p>
              )}
            </>
          ) : (
            <Empty>Il n'y a qu'une version : rien à comparer.</Empty>
          )}
        </div>
      </div>
    </section>
  );
}

function DiffView({ hunks, mode }: { hunks: Hunk[]; mode: 'inline' | 'side' }) {
  if (mode === 'inline') {
    return (
      <table className="nt-diff" aria-label="Différences">
        <thead>
          <tr>
            <th scope="col">Avant</th>
            <th scope="col">Après</th>
            <th scope="col" className="tk-sr-only">
              Texte
            </th>
          </tr>
        </thead>
        <tbody>
          {hunks.map((h, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a diff is a static list of lines
            <tr key={i} className={`nt-diff__${h.op}`}>
              <td>{h.fromLine}</td>
              <td>{h.toLine}</td>
              <td>
                <span aria-hidden="true">{h.op === 'add' ? '+' : h.op === 'remove' ? '−' : ' '}</span>
                <span className="tk-sr-only">
                  {h.op === 'add' ? 'ajoutée : ' : h.op === 'remove' ? 'supprimée : ' : ''}
                </span>{' '}
                {h.text}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  // Side by side: removed lines on the left, added on the right, equal on both.
  const rows: Array<{ left?: Hunk; right?: Hunk }> = [];
  let pendingRemoved: Hunk[] = [];
  for (const h of hunks) {
    if (h.op === 'remove') pendingRemoved.push(h);
    else if (h.op === 'add') {
      const left = pendingRemoved.shift();
      rows.push({ left, right: h });
    } else {
      for (const r of pendingRemoved) rows.push({ left: r });
      pendingRemoved = [];
      rows.push({ left: h, right: h });
    }
  }
  for (const r of pendingRemoved) rows.push({ left: r });
  return (
    <table className="nt-diff nt-diff--side" aria-label="Différences côte à côte">
      <thead>
        <tr>
          <th scope="col">Avant</th>
          <th scope="col">Après</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a diff is a static list of lines
          <tr key={i}>
            <td className={r.left ? `nt-diff__${r.left.op}` : ''}>{r.left?.text}</td>
            <td className={r.right ? `nt-diff__${r.right.op}` : ''}>{r.right?.text}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
