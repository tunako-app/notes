import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi, useDirectory } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { Navigate } from 'react-router';
import { errorText, useNotes } from './api';
import { mb, when } from './format';
import { isForbidden, useAdmin } from './queries';
import { ShareDialog } from './share';
import type { AuditItem, Role, Settings, Space, Team, Template } from './types';
import { Modal, Pill, Spinner } from './ui';

const RIGHTS: Array<['none' | Role, string]> = [
  ['none', 'Aucun accès'],
  ['reader', 'Lecture'],
  ['commenter', 'Commentaire'],
  ['editor', 'Édition'],
  ['admin', 'Administration'],
];
const KINDS: Array<[Template['kind'], string]> = [
  ['meeting', 'Réunion'],
  ['one-to-one', 'Un à un'],
  ['retrospective', 'Rétrospective'],
  ['client-meeting', 'Rendez-vous client'],
  ['incident', 'Incident'],
  ['custom', 'Autre'],
];
const AUDIT_LABEL: Record<string, string> = {
  'page.created': 'Page créée',
  'page.updated': 'Page modifiée',
  'page.deleted': 'Page supprimée',
  'page.restored': 'Page restaurée',
  'space.created': 'Espace créé',
  'space.updated': 'Espace modifié',
  'space.deleted': 'Espace supprimé',
  'permissions.changed': 'Droits modifiés',
  'export.started': 'Export Markdown',
  'template.changed': 'Modèle modifié',
  'settings.changed': 'Réglages modifiés',
  'departure.handled': "Départ d'un salarié",
};

/** The admin screen of Notes: spaces, who may create them, default rights, templates, retention, journal, departure. */
export function Admin() {
  const notes = useNotes();
  const qc = useQueryClient();
  const admin = useAdmin();
  const settings = useQuery({
    queryKey: ['settings'],
    enabled: admin,
    queryFn: () => notes.get<Settings>('/api/admin/settings'),
    retry: false,
  });
  const [draft, setDraft] = useState<Settings | null>(null);
  const save = useMutation({
    mutationFn: (s: Settings) => notes.put<Settings>('/api/admin/settings', s),
    onSuccess: (s) => {
      setDraft(null);
      qc.setQueryData(['settings'], s);
      void qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
  if (settings.error && isForbidden(settings.error)) return <Navigate to="/" replace />;
  if (!settings.data) return <Spinner what="Chargement de l'administration…" />;
  const s = draft ?? settings.data;
  const change = (patch: Partial<Settings>) => setDraft({ ...s, ...patch });
  return (
    <div className="nt-admin">
      <h1>Administration de Notes</h1>
      <p className="tk-muted">Réglages pour toute l'organisation. Visible des administrateurs seulement.</p>
      <SpacesAdmin />
      <section className="nt-panel" aria-labelledby="who">
        <h2 id="who">Qui peut créer des espaces</h2>
        <p className="tk-muted">Les espaces privés « Mes notes » sont toujours créés à l'arrivée.</p>
        <fieldset className="nt-radios nt-radios--cards">
          <legend className="tk-sr-only">Qui peut créer des espaces</legend>
          {(
            [
              ['admins', 'Administrateurs seulement', 'Création centralisée, un espace par équipe'],
              [
                'leads',
                "Responsables d'équipe et administrateurs",
                "Un responsable crée l'espace de son équipe",
              ],
              ['everyone', 'Tout le monde', 'Chaque personne peut créer un espace'],
            ] as const
          ).map(([v, label, hint]) => (
            <label key={v} className={s.spaceCreation === v ? 'is-on' : ''}>
              <input
                type="radio"
                name="creation"
                checked={s.spaceCreation === v}
                onChange={() => change({ spaceCreation: v })}
              />
              <span>
                <strong>{label}</strong>
                <small className="tk-muted">{hint}</small>
              </span>
            </label>
          ))}
        </fieldset>
      </section>
      <section className="nt-panel" aria-labelledby="rights">
        <h2 id="rights">Droits par défaut</h2>
        <p className="tk-muted">
          Les groupes viennent de Tunako ID. S'applique aux nouveaux espaces ; les espaces existants gardent
          leurs droits.
        </p>
        <table className="nt-table">
          <thead>
            <tr>
              <th scope="col">Type d'espace</th>
              <th scope="col">Groupe</th>
              <th scope="col">Droit par défaut</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ["Espace d'équipe", 'Équipe propriétaire', 'teamOwnerGroup'],
                ["Espace d'équipe", 'Tout le monde', 'teamEveryone'],
                ["Espace d'entreprise", 'Tout le monde', 'companyEveryone'],
              ] as const
            ).map(([type, group, key]) => (
              <tr key={key}>
                <td>{type}</td>
                <td>{group}</td>
                <td>
                  <select
                    className="tk-input"
                    aria-label={`${type}, ${group}`}
                    value={s.defaultRights[key]}
                    onChange={(e) => change({ defaultRights: { ...s.defaultRights, [key]: e.target.value } })}
                  >
                    {RIGHTS.map(([v, label]) => (
                      <option key={v} value={v}>
                        {label}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="tk-muted">Un espace restreint ne donne rien à « Tout le monde ».</p>
      </section>
      <TemplatesAdmin />
      <section className="nt-panel nt-panel--later" aria-labelledby="web">
        <header>
          <h2 id="web">Publication sur le web</h2>
          <Pill tone="v2">V2</Pill>
        </header>
        <label className="nt-switch">
          <input type="checkbox" disabled />{' '}
          <span>
            Autoriser la publication de pages sur le web
            <small className="tk-muted">
              Désactivée par défaut. Chaque publication demande ensuite l'accord d'un administrateur et un
              lien Drive public.
            </small>
          </span>
        </label>
      </section>
      <section className="nt-panel nt-panel--later" aria-labelledby="review">
        <header>
          <h2 id="review">Délai de revue par défaut</h2>
          <Pill tone="v2">V2</Pill>
        </header>
        <p className="tk-muted">Une page dont la revue est dépassée créera une tâche pour son auteur.</p>
      </section>
      <section className="nt-panel" aria-labelledby="ret">
        <h2 id="ret">Rétention</h2>
        <p className="tk-muted">Ce qui est gardé, et combien de temps.</p>
        <div className="nt-fields">
          <label>
            Corbeille
            <select
              className="tk-input"
              value={s.retention.trashDays}
              onChange={(e) => change({ retention: { ...s.retention, trashDays: Number(e.target.value) } })}
            >
              {[7, 14, 30, 60, 90].map((d) => (
                <option key={d} value={d}>
                  {d} jours
                </option>
              ))}
              {![7, 14, 30, 60, 90].includes(s.retention.trashDays) && (
                <option value={s.retention.trashDays}>{s.retention.trashDays} jours</option>
              )}
            </select>
          </label>
          <label>
            Historique des versions
            <select
              className="tk-input"
              value={s.retention.versionMonths ?? 'forever'}
              onChange={(e) =>
                change({
                  retention: {
                    ...s.retention,
                    versionMonths: e.target.value === 'forever' ? null : Number(e.target.value),
                  },
                })
              }
            >
              {[3, 6, 12, 24].map((m) => (
                <option key={m} value={m}>
                  {m} mois
                </option>
              ))}
              <option value="forever">Toujours</option>
            </select>
          </label>
          <label>
            Pages archivées
            <select
              className="tk-input"
              value={s.retention.archivedPages}
              onChange={(e) =>
                change({
                  retention: {
                    ...s.retention,
                    archivedPages: e.target.value as Settings['retention']['archivedPages'],
                  },
                })
              }
            >
              <option value="space">Selon la règle de l'espace</option>
              <option value="5y">5 ans</option>
              <option value="10y">10 ans</option>
            </select>
          </label>
        </div>
        <p className="tk-muted">
          Au-delà de ces durées, les pages supprimées et les anciennes versions sont effacées pour de bon.
        </p>
      </section>
      <section className="nt-panel" aria-labelledby="att">
        <h2 id="att">Taille des pièces jointes</h2>
        <p className="tk-muted">Limite par fichier ajouté à une page.</p>
        <label>
          Taille maximale d'une pièce jointe, en Mo
          <input
            className="tk-input nt-narrow"
            type="number"
            min={1}
            value={mb(s.maxAttachmentBytes)}
            onChange={(e) =>
              change({ maxAttachmentBytes: Math.max(1, Number(e.target.value)) * 1024 * 1024 })
            }
          />
        </label>
        <p className="tk-muted">
          Les pièces jointes sont rangées dans Drive, sous les droits de l'espace. Le plafond de Drive reste
          la limite haute.
        </p>
      </section>
      <section className="nt-panel nt-panel--later" aria-labelledby="ai">
        <header>
          <h2 id="ai">Intelligence artificielle</h2>
          <Pill tone="v2">V2</Pill>
        </header>
        <label className="nt-switch">
          <input type="checkbox" disabled />{' '}
          <span>
            Activer les actions IA dans Notes
            <small className="tk-muted">
              Résumer, extraire les actions, traduire, questions au wiki. Désactivé tant que l'IA n'est pas
              installée.
            </small>
          </span>
        </label>
      </section>
      <Journal />
      <section className="nt-panel" aria-labelledby="dep">
        <h2 id="dep">Départ d'un salarié</h2>
        <p className="tk-muted">Ce qui arrive aux pages d'une personne qui quitte l'entreprise.</p>
        <label className="nt-switch">
          <input
            type="checkbox"
            checked={s.departure.archivePersonalNotes}
            onChange={(e) =>
              change({ departure: { ...s.departure, archivePersonalNotes: e.target.checked } })
            }
          />
          <span>Archiver les notes personnelles</span>
        </label>
        <label className="nt-switch">
          <input
            type="checkbox"
            checked={s.departure.reassignWikiPagesToManager}
            onChange={(e) =>
              change({ departure: { ...s.departure, reassignWikiPagesToManager: e.target.checked } })
            }
          />
          <span>Réaffecter les pages de wiki au manager</span>
        </label>
        <p className="tk-muted">
          Appliqué automatiquement quand People enregistre un départ. Rien n'est supprimé.
        </p>
      </section>
      <div className="nt-savebar">
        {save.error && (
          <span className="tk-error" role="alert">
            {errorText(save.error)}
          </span>
        )}
        {save.isSuccess && !draft && <span role="status">Réglages enregistrés.</span>}
        <button
          type="button"
          className="tk-btn tk-btn--primary"
          disabled={!draft || save.isPending}
          onClick={() => draft && save.mutate(draft)}
        >
          Enregistrer les réglages
        </button>
      </div>
    </div>
  );
}

function SpacesAdmin() {
  const notes = useNotes();
  const { nameOf } = useDirectory();
  const spaces = useQuery({
    queryKey: ['spaces', 'all'],
    queryFn: () => notes.get<Space[]>('/api/spaces?all=true'),
  });
  const [rights, setRights] = useState<Space | null>(null);
  const [creating, setCreating] = useState(false);
  const personal = useQuery({ queryKey: ['spaces'], queryFn: () => notes.get<Space[]>('/api/spaces') });
  const mine = personal.data?.find((s) => s.kind === 'personal');
  return (
    <section className="nt-panel" aria-labelledby="spaces-h">
      <h2 id="spaces-h">Espaces</h2>
      <p className="tk-muted">Un espace par équipe, un espace d'entreprise, un espace privé par salarié.</p>
      <table className="nt-table">
        <thead>
          <tr>
            <th scope="col">Espace</th>
            <th scope="col">Propriétaire</th>
            <th scope="col">Groupe</th>
            <th scope="col">Accès</th>
            <th scope="col">Pages</th>
            <th scope="col">
              <span className="tk-sr-only">Droits</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {(spaces.data ?? []).map((s) => (
            <tr key={s.id}>
              <td>
                <strong>{s.name}</strong>
              </td>
              <td>{s.ownerId ? nameOf(s.ownerId) : 'Groupe'}</td>
              <td>{s.kind === 'company' ? 'Tout le monde' : (s.teamId ?? '')}</td>
              <td>{s.restricted ? <Pill tone="warn">Restreint</Pill> : <Pill tone="ok">Ouvert</Pill>}</td>
              <td>{s.pageCount ?? 0}</td>
              <td className="nt-actions">
                <button
                  type="button"
                  className="tk-btn tk-btn--small"
                  onClick={() => setRights(s)}
                  aria-label={`Droits de l'espace ${s.name}`}
                >
                  Droits
                </button>
              </td>
            </tr>
          ))}
          <tr>
            <td>Mes notes</td>
            <td>Chaque salarié</td>
            <td>Personne seule</td>
            <td>
              <Pill>Privé</Pill>
            </td>
            <td>{mine ? '' : ''}</td>
            <td className="tk-muted">Créés à l'arrivée</td>
          </tr>
        </tbody>
      </table>
      <button type="button" className="tk-btn tk-btn--primary" onClick={() => setCreating(true)}>
        Créer un espace
      </button>
      {rights && <ShareDialog space={rights} onClose={() => setRights(null)} />}
      {creating && <CreateSpace onClose={() => setCreating(false)} />}
    </section>
  );
}

function CreateSpace({ onClose }: { onClose: () => void }) {
  const notes = useNotes();
  const id = useApi('id');
  const qc = useQueryClient();
  const teams = useQuery({ queryKey: ['teams'], queryFn: () => id.get<Team[]>('/api/teams'), retry: false });
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'team' | 'company'>('team');
  const [teamId, setTeamId] = useState('');
  const [restricted, setRestricted] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      notes.post<Space>('/api/spaces', {
        name,
        kind,
        ...(kind === 'team' && teamId ? { teamId } : {}),
        restricted,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['spaces'] });
      onClose();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <Modal title="Créer un espace" onClose={onClose}>
      <form className="nt-form" onSubmit={submit}>
        <label htmlFor="cs-name">Nom</label>
        <input
          id="cs-name"
          className="tk-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
        />
        <label htmlFor="cs-kind">Type</label>
        <select
          id="cs-kind"
          className="tk-input"
          value={kind}
          onChange={(e) => setKind(e.target.value as 'team' | 'company')}
        >
          <option value="team">Espace d'équipe</option>
          <option value="company">Espace d'entreprise</option>
        </select>
        {kind === 'team' && (
          <>
            <label htmlFor="cs-team">Groupe propriétaire</label>
            <select
              id="cs-team"
              className="tk-input"
              value={teamId}
              onChange={(e) => setTeamId(e.target.value)}
            >
              <option value="">Aucun</option>
              {(teams.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </>
        )}
        <label className="nt-switch">
          <input type="checkbox" checked={restricted} onChange={(e) => setRestricted(e.target.checked)} />
          <span>
            Espace restreint <small className="tk-muted">Invisible hors des groupes qui ont un droit.</small>
          </span>
        </label>
        {create.error && (
          <p className="tk-error" role="alert">
            {errorText(create.error)}
          </p>
        )}
        <div className="nt-modal__foot">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button
            type="submit"
            className="tk-btn tk-btn--primary"
            disabled={create.isPending || !name.trim()}
          >
            Créer l'espace
          </button>
        </div>
      </form>
    </Modal>
  );
}

function TemplatesAdmin() {
  const notes = useNotes();
  const qc = useQueryClient();
  const templates = useQuery({
    queryKey: ['templates', 'all'],
    queryFn: () => notes.get<Template[]>('/api/templates?all=true'),
  });
  const [editing, setEditing] = useState<Template | 'new' | null>(null);
  return (
    <section className="nt-panel" aria-labelledby="tpl">
      <h2 id="tpl">Modèles d'entreprise</h2>
      <p className="tk-muted">Proposés à tous quand on crée une note de réunion.</p>
      <table className="nt-table">
        <thead>
          <tr>
            <th scope="col">Modèle</th>
            <th scope="col">Utilisé</th>
            <th scope="col">Statut</th>
            <th scope="col">
              <span className="tk-sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {(templates.data ?? []).map((t) => (
            <tr key={t.id}>
              <td>
                <strong>{t.name}</strong>
                <small className="tk-muted nt-block">{t.description}</small>
              </td>
              <td>{t.usedCount} fois</td>
              <td>{t.active ? <Pill tone="ok">Actif</Pill> : <Pill>Désactivé</Pill>}</td>
              <td className="nt-actions">
                <button
                  type="button"
                  className="tk-btn tk-btn--small"
                  onClick={() => setEditing(t)}
                  aria-label={`Modifier le modèle ${t.name}`}
                >
                  Modifier
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="tk-btn" onClick={() => setEditing('new')}>
        + Nouveau modèle
      </button>
      {editing && (
        <TemplateForm
          template={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ['templates'] });
          }}
        />
      )}
    </section>
  );
}

function TemplateForm({ template, onClose }: { template: Template | null; onClose: () => void }) {
  const notes = useNotes();
  const [name, setName] = useState(template?.name ?? '');
  const [kind, setKind] = useState(template?.kind ?? 'custom');
  const [description, setDescription] = useState(template?.description ?? '');
  const [markdown, setMarkdown] = useState(template?.markdown ?? '## {{title}}\n\n');
  const [active, setActive] = useState(template?.active ?? true);
  const body = { name, kind, description, markdown, active };
  const save = useMutation({
    mutationFn: () =>
      template
        ? notes.put(`/api/admin/templates/${template.id}`, body)
        : notes.post('/api/admin/templates', body),
    onSuccess: onClose,
  });
  const remove = useMutation({
    mutationFn: () => notes.del(`/api/admin/templates/${template?.id}`),
    onSuccess: onClose,
  });
  return (
    <Modal title={template ? `Modèle ${template.name}` : 'Nouveau modèle'} onClose={onClose} wide>
      <form
        className="nt-form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label htmlFor="tf-name">Nom</label>
        <input
          id="tf-name"
          className="tk-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        {!template?.builtin && (
          <>
            <label htmlFor="tf-kind">Type</label>
            <select id="tf-kind" className="tk-input" value={kind} onChange={(e) => setKind(e.target.value)}>
              {KINDS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </>
        )}
        <label htmlFor="tf-desc">Description</label>
        <input
          id="tf-desc"
          className="tk-input"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <label htmlFor="tf-md">
          Texte (Markdown, avec {'{{title}}'}, {'{{date}}'}, {'{{participants}}'}, {'{{agenda}}'})
        </label>
        <textarea
          id="tf-md"
          className="tk-input nt-mono"
          rows={10}
          value={markdown}
          onChange={(e) => setMarkdown(e.target.value)}
        />
        <label className="nt-switch">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          <span>Actif : proposé à la création d'une note</span>
        </label>
        {(save.error || remove.error) && (
          <p className="tk-error" role="alert">
            {errorText(save.error ?? remove.error)}
          </p>
        )}
        <div className="nt-modal__foot">
          {template && !template.builtin && (
            <button type="button" className="tk-btn" onClick={() => remove.mutate()}>
              Supprimer
            </button>
          )}
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={save.isPending || !name.trim()}>
            Enregistrer
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Journal() {
  const notes = useNotes();
  const { nameOf } = useDirectory();
  const [all, setAll] = useState(false);
  const audit = useQuery({
    queryKey: ['audit', all],
    queryFn: () => notes.get<{ items: AuditItem[] }>(`/api/admin/audit?limit=${all ? 200 : 7}`),
  });
  const detail = (i: AuditItem) => {
    const d = i.detail ?? {};
    return [d.name, d.kind, d.changed, d.fields].flat().filter(Boolean).join(', ');
  };
  return (
    <section className="nt-panel" aria-labelledby="journal">
      <h2 id="journal">Journal</h2>
      <p className="tk-muted">
        Derniers événements : création, modification, partage, changement de droits, export. Jamais le texte
        d'une page.
      </p>
      <table className="nt-table">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Événement</th>
            <th scope="col">Par</th>
            <th scope="col">Détail</th>
          </tr>
        </thead>
        <tbody>
          {(audit.data?.items ?? []).map((i) => (
            <tr key={i.id}>
              <td>{when(i.at)}</td>
              <td>{AUDIT_LABEL[i.type] ?? i.type}</td>
              <td>{i.actorId === 'system' ? 'Tunako' : nameOf(i.actorId)}</td>
              <td>{detail(i)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="tk-btn tk-btn--ghost" onClick={() => setAll((a) => !a)}>
        {all ? 'Voir moins' : 'Voir tout le journal'}
      </button>
    </section>
  );
}
