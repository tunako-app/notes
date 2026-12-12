import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppMark, type CreateAction, TunakoBar, useApi, useUser } from '@tunako/react';
import { createContext, type FormEvent, useContext, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { errorText, useNotes } from './api';
import { longDate } from './format';
import { useAdmin, useNotesConfig, useSpaces, useTemplates } from './queries';
import { Sidebar } from './sidebar';
import type { Page, Space } from './types';
import { Modal } from './ui';

/** Where Home and ID serve the pages the bar links to (their own routes, not the kit's defaults). */
const BAR_PATHS = { notifications: '/preferences', profile: '/account/profile' };

type Dialog = 'page' | 'meeting' | null;

/** A page of the Mail calendar, to start a meeting note from: Mail's events of the last and next days. */
interface MailEvent {
  id: string;
  urn: string;
  title: string;
  start: string;
  end: string;
  location?: string | null;
}

function NewPage({ onClose }: { onClose: () => void }) {
  const notes = useNotes();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const spaces =
    useSpaces().data?.filter((s) => (s.role === 'editor' || s.role === 'admin') && !s.archived) ?? [];
  const templates = useTemplates().data ?? [];
  const [spaceId, setSpaceId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const create = useMutation({
    mutationFn: () =>
      notes.post<Page>('/api/pages', {
        kind: 'page',
        spaceId: spaceId || spaces[0]?.id,
        title,
        ...(templateId ? { templateId } : {}),
      }),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ['tree', p.spaceId] });
      void qc.invalidateQueries({ queryKey: ['recents'] });
      onClose();
      navigate(`/p/${p.id}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <Modal title="Nouvelle page" onClose={onClose}>
      <form onSubmit={submit} className="nt-form">
        <label htmlFor="np-space">Espace</label>
        <select
          id="np-space"
          className="tk-input"
          value={spaceId || spaces[0]?.id || ''}
          onChange={(e) => setSpaceId(e.target.value)}
        >
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <label htmlFor="np-title">Titre</label>
        <input
          id="np-title"
          className="tk-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Sans titre"
          maxLength={200}
        />
        <label htmlFor="np-tpl">Modèle</label>
        <select
          id="np-tpl"
          className="tk-input"
          value={templateId}
          onChange={(e) => setTemplateId(e.target.value)}
        >
          <option value="">Page vide</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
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
            disabled={create.isPending || spaces.length === 0}
          >
            Créer la page
          </button>
        </div>
      </form>
    </Modal>
  );
}

function NewMeeting({ onClose }: { onClose: () => void }) {
  const notes = useNotes();
  const mail = useApi('mail');
  const config = useNotesConfig().data;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const spaces =
    useSpaces().data?.filter((s) => (s.role === 'editor' || s.role === 'admin') && !s.archived) ?? [];
  const templates = useTemplates().data ?? [];
  const [spaceId, setSpaceId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [eventUrn, setEventUrn] = useState('');
  const [title, setTitle] = useState('');
  const events = useQuery({
    queryKey: ['mail-events'],
    enabled: config?.mailAvailable === true,
    queryFn: async () => {
      const from = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const to = new Date(Date.now() + 14 * 86_400_000).toISOString();
      return mail.get<MailEvent[]>(
        `/api/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      );
    },
  });
  const create = useMutation({
    mutationFn: () =>
      notes.post<Page>('/api/pages', {
        kind: 'meeting',
        spaceId: spaceId || spaces[0]?.id,
        ...(eventUrn ? { eventUrn } : { title: title || 'Note de réunion' }),
        ...(templateId ? { templateId } : {}),
      }),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ['tree', p.spaceId] });
      onClose();
      navigate(`/p/${p.id}`);
    },
  });
  return (
    <Modal title="Note de réunion" onClose={onClose}>
      <form
        className="nt-form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        {config?.mailAvailable ? (
          <>
            <label htmlFor="nm-event">Événement de votre calendrier</label>
            <select
              id="nm-event"
              className="tk-input"
              value={eventUrn}
              onChange={(e) => setEventUrn(e.target.value)}
            >
              <option value="">Sans événement</option>
              {(events.data ?? []).map((ev) => (
                <option key={`${ev.id}${ev.start}`} value={ev.urn}>
                  {ev.title}, {longDate(ev.start)}
                </option>
              ))}
            </select>
          </>
        ) : (
          <p className="tk-muted">Mail n'est pas activé : la note n'est pas reliée à un événement.</p>
        )}
        {!eventUrn && (
          <>
            <label htmlFor="nm-title">Titre</label>
            <input
              id="nm-title"
              className="tk-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Note de réunion"
            />
          </>
        )}
        <label htmlFor="nm-space">Espace</label>
        <select
          id="nm-space"
          className="tk-input"
          value={spaceId || spaces[0]?.id || ''}
          onChange={(e) => setSpaceId(e.target.value)}
        >
          {spaces.map((s: Space) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <label htmlFor="nm-tpl">Modèle de note</label>
        <select
          id="nm-tpl"
          className="tk-input"
          value={templateId}
          onChange={(e) => setTemplateId(e.target.value)}
        >
          <option value="">Réunion (par défaut)</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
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
            disabled={create.isPending || spaces.length === 0}
          >
            Créer la note
          </button>
        </div>
      </form>
    </Modal>
  );
}

const DialogContext = createContext<(d: Dialog) => void>(() => undefined);
/** What the page-making dialogs ask the shell for. */
export const useDialogs = () => useContext(DialogContext);

/** The Tunako bar, Notes' own bar, and the page. */
export function Shell() {
  const admin = useAdmin();
  const user = useUser();
  const notes = useNotes();
  const [dialog, setDialog] = useState<Dialog>(null);
  const { pathname } = useLocation();
  const inSpaces = pathname.startsWith('/s/') || pathname.startsWith('/p/') || pathname === '/search';
  const create: CreateAction[] = [
    { app: 'notes', label: 'Nouvelle page', onSelect: () => setDialog('page') },
    { app: 'notes', label: 'Note de réunion', onSelect: () => setDialog('meeting') },
  ];
  return (
    <DialogContext.Provider value={setDialog}>
      <div className="tk-page nt" data-user={user.id}>
        <TunakoBar
          create={create}
          paths={BAR_PATHS}
          isAdminProbe={async () => (await notes.request('/api/admin/settings')).ok}
        />
        <div className="nt-appbar tk-family-create">
          <strong className="nt-appbar__name">
            <AppMark app="notes" size={22} />
            Notes
          </strong>
          <nav className="nt-appbar__nav" aria-label="Sections de Notes">
            <NavLink to="/" end>
              Accueil
            </NavLink>
            <NavLink to="/s/-" className={inSpaces ? 'is-current' : ''}>
              Espaces
            </NavLink>
            <NavLink to="/mine">Mes notes</NavLink>
            <NavLink to="/trash">Corbeille</NavLink>
            {admin && <NavLink to="/admin">Administration</NavLink>}
          </nav>
          <button
            type="button"
            className="tk-btn tk-btn--primary nt-appbar__new"
            onClick={() => setDialog('page')}
          >
            + Nouvelle page
          </button>
        </div>
        <main id="main" className="nt-main">
          <Outlet />
        </main>
        {dialog === 'page' && <NewPage onClose={() => setDialog(null)} />}
        {dialog === 'meeting' && <NewMeeting onClose={() => setDialog(null)} />}
      </div>
    </DialogContext.Provider>
  );
}

/** The sidebar (spaces and the tree of the current one) beside what the route shows. */
export function Workspace() {
  const { spaceId, pageId } = useParams();
  const [open, setOpen] = useState(false);
  return (
    <div className="nt-body">
      <button
        type="button"
        className="tk-btn nt-side-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? 'Masquer les espaces et les pages' : 'Espaces et pages'}
      </button>
      <Sidebar spaceId={spaceId} pageId={pageId} open={open} />
      <div className="nt-content">
        <Outlet />
      </div>
    </div>
  );
}
