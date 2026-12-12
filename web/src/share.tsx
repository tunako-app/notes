import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi, useDirectory, useUser } from '@tunako/react';
import { useState } from 'react';
import { errorText, useNotes } from './api';
import type { Grant, Permissions, Space, Team } from './types';
import { Modal, Pill } from './ui';

const LEVELS: Array<[Grant['role'], string]> = [
  ['none', 'Aucun accès'],
  ['reader', 'Lecture'],
  ['commenter', 'Commentaire'],
  ['editor', 'Édition'],
  ['admin', 'Administration'],
];

/** "Partager l'espace": rights by ID group, four levels, and the restricted switch. Saved all at once. */
export function ShareDialog({ space, onClose }: { space: Space; onClose: () => void }) {
  const notes = useNotes();
  const id = useApi('id');
  const user = useUser();
  const { nameOf } = useDirectory();
  const qc = useQueryClient();
  const perms = useQuery({
    queryKey: ['permissions', space.id],
    queryFn: () => notes.get<Permissions>(`/api/spaces/${space.id}/permissions`),
  });
  const teams = useQuery({ queryKey: ['teams'], queryFn: () => id.get<Team[]>('/api/teams'), retry: false });
  const [draft, setDraft] = useState<Permissions | null>(null);
  const [adding, setAdding] = useState('');
  const current = draft ?? perms.data;

  const save = useMutation({
    mutationFn: (p: Permissions) => notes.put<Permissions>(`/api/spaces/${space.id}/permissions`, p),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['permissions', space.id] });
      void qc.invalidateQueries({ queryKey: ['spaces'] });
      onClose();
    },
  });

  if (!current)
    return (
      <Modal title={`Partager l'espace ${space.name}`} onClose={onClose}>
        <p aria-busy="true">Chargement des droits…</p>
      </Modal>
    );

  const set = (p: Permissions) => setDraft(p);
  const setRole = (g: Grant, role: Grant['role']) =>
    set({
      ...current,
      grants: current.grants.map((x) =>
        x.subjectType === g.subjectType && x.subjectId === g.subjectId ? { ...x, role } : x,
      ),
    });
  const hasOrg = current.grants.some((g) => g.subjectType === 'organization');
  const unlisted = (teams.data ?? []).filter(
    (t) => !current.grants.some((g) => g.subjectType === 'team' && g.subjectId === t.id),
  );
  const canSave = !(
    current.restricted && current.grants.some((g) => g.subjectType === 'organization' && g.role !== 'none')
  );

  return (
    <Modal title={`Partager l'espace ${space.name}`} onClose={onClose} wide>
      <p className="tk-muted">
        Les droits viennent des groupes Tunako ID. Une personne qui change de groupe change de droit.
      </p>
      <h3 className="nt-eyebrow">Droits par groupe</h3>
      <ul className="nt-grants">
        {current.grants.map((g) => (
          <li key={`${g.subjectType}:${g.subjectId}`}>
            <div>
              <strong>{g.subjectType === 'user' ? nameOf(g.subjectId) : (g.name ?? g.subjectId)}</strong>
              <small className="tk-muted">
                {g.subjectType === 'organization'
                  ? "Toute l'organisation"
                  : g.subjectType === 'team'
                    ? 'Groupe Tunako ID'
                    : 'Personne'}
                {g.memberCount === undefined ? '' : ` · ${g.memberCount} personnes`}
              </small>
            </div>
            <select
              className="tk-input"
              aria-label={`Droit de ${g.subjectType === 'user' ? nameOf(g.subjectId) : (g.name ?? g.subjectId)}`}
              value={g.role}
              onChange={(e) => setRole(g, e.target.value as Grant['role'])}
            >
              {LEVELS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </li>
        ))}
        {!hasOrg && !current.restricted && (
          <li>
            <div>
              <strong>Tout le monde</strong>
              <small className="tk-muted">Toute l'organisation</small>
            </div>
            <button
              type="button"
              className="tk-btn"
              onClick={() =>
                set({
                  ...current,
                  grants: [
                    ...current.grants,
                    {
                      subjectType: 'organization',
                      subjectId: user.org,
                      role: 'reader',
                      name: 'Tout le monde',
                    },
                  ],
                })
              }
            >
              Ajouter
            </button>
          </li>
        )}
      </ul>
      {unlisted.length > 0 && (
        <div className="nt-add">
          <label htmlFor="add-group">Ajouter un groupe</label>
          <select
            id="add-group"
            className="tk-input"
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
          >
            <option value="">Choisir un groupe</option>
            {unlisted.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="tk-btn"
            disabled={!adding}
            onClick={() => {
              const t = unlisted.find((x) => x.id === adding);
              if (t)
                set({
                  ...current,
                  grants: [
                    ...current.grants,
                    {
                      subjectType: 'team',
                      subjectId: t.id,
                      name: t.name,
                      memberCount: t.memberCount,
                      role: 'reader',
                    },
                  ],
                });
              setAdding('');
            }}
          >
            Ajouter
          </button>
        </div>
      )}
      <dl className="nt-levels">
        <div>
          <dt>Lecture</dt>
          <dd>Lire les pages et suivre les liens</dd>
        </div>
        <div>
          <dt>Commentaire</dt>
          <dd>Lecture, plus commenter et mentionner</dd>
        </div>
        <div>
          <dt>Édition</dt>
          <dd>Commentaire, plus créer et modifier des pages</dd>
        </div>
        <div>
          <dt>Administration</dt>
          <dd>Édition, plus droits, propriétaire et suppression de l'espace</dd>
        </div>
      </dl>
      <label className="nt-switch">
        <input
          type="checkbox"
          checked={current.restricted}
          onChange={(e) =>
            set({
              restricted: e.target.checked,
              grants: e.target.checked
                ? current.grants.map((g) => (g.subjectType === 'organization' ? { ...g, role: 'none' } : g))
                : current.grants,
            })
          }
        />
        <span>
          <strong>
            Espace restreint : invisible hors du groupe, aussi dans la recherche et les rétroliens
          </strong>
          <small className="tk-muted">
            Les personnes sans droit ne voient ni l'espace, ni ses pages, ni ses résultats de recherche, ni
            les liens qui y mènent.
          </small>
        </span>
      </label>
      <h3 className="nt-eyebrow">Pas encore disponible</h3>
      <ul className="nt-later">
        <li>
          <strong>Droit sur une page précise</strong> <Pill tone="v2">V2</Pill>
          <span className="tk-muted">Déroger au droit de l'espace pour une seule page.</span>
        </li>
        <li>
          <strong>Invité externe</strong> <Pill tone="v2">V2</Pill>
          <span className="tk-muted">
            Lien en lecture avec date d'expiration, créé via Drive, avec l'accord d'un administrateur.
          </span>
        </li>
        <li>
          <strong>Publication sur le web</strong> <Pill tone="v2">V2</Pill>
          <span className="tk-muted">
            Page publique soumise à l'accord d'un administrateur et à un lien Drive public.
          </span>
        </li>
      </ul>
      {save.error && (
        <p className="tk-error" role="alert">
          {errorText(save.error)}
        </p>
      )}
      <div className="nt-modal__foot">
        <button type="button" className="tk-btn" onClick={onClose}>
          Annuler
        </button>
        <button
          type="button"
          className="tk-btn tk-btn--primary"
          disabled={save.isPending || !canSave}
          onClick={() =>
            save.mutate({
              restricted: current.restricted,
              grants: current.grants.map((g) =>
                g.subjectType === 'organization' ? { ...g, subjectId: g.subjectId || user.org } : g,
              ),
            })
          }
        >
          Enregistrer les droits
        </button>
      </div>
    </Modal>
  );
}
