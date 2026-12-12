import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi, useApps, useConfig, useDirectory } from '@tunako/react';
import { useState } from 'react';
import { errorText, useNotes } from './api';
import { longDate } from './format';
import type { ActionItem, Page } from './types';
import { Pill } from './ui';

/** The header of a note made from a Mail event: the event, the invitees as they were in the invitation. */
export function MeetingHeader({ page }: { page: Page }) {
  const apps = useConfig().apps;
  const m = page.meeting;
  if (!m) return null;
  return (
    <div className="nt-meeting">
      {m.eventUrn && (
        <div className="nt-meeting__event">
          <div>
            <small className="tk-muted">Créée depuis l'événement de votre calendrier</small>
            <strong>{page.title}</strong>
            <small>
              {longDate(m.startsAt)}
              {m.startsAt && m.endsAt
                ? `, ${new Date(m.startsAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} à ${new Date(m.endsAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
                : ''}
            </small>
            {m.cancelled && <Pill tone="warn">Événement annulé</Pill>}
          </div>
          <a className="tk-btn" href={`${apps.mail}/r/${m.eventUrn}`}>
            Ouvrir l'événement dans Mail
          </a>
        </div>
      )}
      {(m.participants ?? []).length > 0 && (
        <div className="nt-meeting__people">
          <strong>Participants, repris de l'invitation</strong>
          <ul>
            {(m.participants ?? []).map((p) => (
              <li key={`${p.userId ?? p.email ?? p.name}`}>
                {p.name} {p.external && <Pill tone="warn">Externe</Pill>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** "Actions détectées": found in the text, sent to Tasks only when somebody validates one. */
export function ActionsPanel({ page }: { page: Page }) {
  const notes = useNotes();
  const qc = useQueryClient();
  const { isEnabled } = useApps();
  const apps = useConfig().apps;
  const { people, nameOf } = useDirectory();
  const key = ['actions', page.id];
  const actions = useQuery({
    queryKey: key,
    queryFn: () => notes.get<ActionItem[]>(`/api/pages/${page.id}/actions`),
    refetchInterval: 15_000,
  });
  const [edits, setEdits] = useState<Record<string, { assigneeId?: string; dueOn?: string }>>({});
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['page', page.id] });
  };
  const send = useMutation({
    mutationFn: (a: ActionItem) =>
      notes.post<ActionItem>(`/api/pages/${page.id}/actions/${a.id}/send`, {
        assigneeId: edits[a.id]?.assigneeId ?? a.suggestedAssigneeId ?? undefined,
        dueOn: edits[a.id]?.dueOn ?? a.suggestedDueOn ?? undefined,
      }),
    onSuccess: refresh,
  });
  const ignore = useMutation({
    mutationFn: (a: ActionItem) => notes.post(`/api/pages/${page.id}/actions/${a.id}/ignore`),
    onSuccess: refresh,
  });
  const items = actions.data ?? [];
  const proposed = items.filter((a) => a.status === 'proposed');
  const sent = items.filter((a) => a.status === 'sent');
  const tasks = isEnabled('tasks');
  const candidates = page.meeting?.participants?.filter((p) => p.userId) ?? [];
  const choices =
    candidates.length > 0
      ? candidates.map((p) => ({ id: p.userId as string, name: p.name }))
      : people.map((p) => ({ id: p.id, name: p.name }));
  return (
    <section className="nt-side-card nt-actions-panel" aria-labelledby="act-h">
      <header className="nt-side-card__head">
        <h2 id="act-h">Actions détectées</h2>
        <Pill>
          {items.length} action{items.length > 1 ? 's' : ''}
        </Pill>
      </header>
      <p className="tk-muted">
        Repérées dans vos notes et vos décisions. Rien n'est créé dans Tasks sans votre accord.
      </p>
      {!tasks && <p className="tk-muted">Tasks n'est pas activé : les actions restent dans la note.</p>}
      {proposed.length > 0 && <h3 className="nt-eyebrow">À valider, {proposed.length}</h3>}
      {proposed.map((a) => (
        <div key={a.id} className="nt-action">
          <p>{a.text}</p>
          <div className="nt-action__fields">
            <label>
              Responsable
              <select
                className="tk-input"
                value={edits[a.id]?.assigneeId ?? a.suggestedAssigneeId ?? ''}
                onChange={(e) =>
                  setEdits({ ...edits, [a.id]: { ...edits[a.id], assigneeId: e.target.value } })
                }
              >
                <option value="">Moi</option>
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Date
              <input
                className="tk-input"
                type="date"
                value={edits[a.id]?.dueOn ?? a.suggestedDueOn ?? ''}
                onChange={(e) => setEdits({ ...edits, [a.id]: { ...edits[a.id], dueOn: e.target.value } })}
              />
            </label>
          </div>
          {page.can.edit && (
            <div className="nt-action__buttons">
              {tasks && (
                <button
                  type="button"
                  className="tk-btn tk-btn--primary tk-btn--small"
                  disabled={send.isPending}
                  onClick={() => send.mutate(a)}
                >
                  Envoyer vers Tasks
                </button>
              )}
              <button
                type="button"
                className="tk-btn tk-btn--ghost tk-btn--small"
                onClick={() => ignore.mutate(a)}
              >
                Ignorer
              </button>
            </div>
          )}
        </div>
      ))}
      {sent.length > 0 && (
        <h3 className="nt-eyebrow">
          Déjà envoyée{sent.length > 1 ? 's' : ''}, {sent.length}
        </h3>
      )}
      {sent.map((a) => (
        <div key={a.id} className="nt-action nt-action--sent">
          <p>{a.text}</p>
          <p>
            <Pill tone="info">
              Envoyée ·{' '}
              {a.taskStatus === 'done'
                ? 'Terminée'
                : a.taskStatus === 'in_progress'
                  ? 'En cours'
                  : a.taskStatus === 'blocked'
                    ? 'Bloquée'
                    : 'À faire'}
            </Pill>{' '}
            {a.taskUrn && <a href={`${apps.tasks}/r/${a.taskUrn}`}>Ouvrir dans Tasks</a>}
          </p>
          <small className="tk-muted">
            Statut lu en direct dans Tasks ; la case se coche ici quand la tâche est terminée.
            {a.suggestedAssigneeId ? ` Responsable : ${nameOf(a.suggestedAssigneeId)}.` : ''}
          </small>
        </div>
      ))}
      {items.length === 0 && (
        <p className="tk-muted">
          Aucune action repérée. Écrivez « /task » devant une ligne, ou ajoutez une case à cocher.
        </p>
      )}
      {(send.error || ignore.error) && (
        <p className="tk-error" role="alert">
          {errorText(send.error ?? ignore.error)}
        </p>
      )}
    </section>
  );
}

interface ChatChannel {
  id: string;
  name: string;
}

/** "Publier le résumé dans Chat": the page URN in the channel; Chat shows the card. */
export function PublishToChat({ page }: { page: Page }) {
  const { isEnabled } = useApps();
  const chat = useApi('chat');
  const channels = useQuery({
    queryKey: ['chat-channels'],
    enabled: isEnabled('chat'),
    queryFn: () => chat.get<ChatChannel[]>('/api/channels'),
  });
  const [channelId, setChannelId] = useState('');
  const [summary, setSummary] = useState(
    page.markdown
      .replace(/[#>*_`[\]-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200),
  );
  const post = useMutation({
    mutationFn: () =>
      chat.post(`/api/channels/${channelId || channels.data?.[0]?.id}/messages`, {
        text: `${summary}\n\n${page.urn}`,
        clientId: `notes-${page.id}-${page.version}`,
      }),
  });
  if (!isEnabled('chat')) return null;
  const list = (channels.data ?? []).filter((c) => c.name !== 'system');
  return (
    <section className="nt-publish" aria-labelledby="pub-h">
      <h2 id="pub-h">Publier le résumé dans Chat</h2>
      <p className="tk-muted">Le résumé et le lien vers la note sont envoyés dans le canal de votre choix.</p>
      <label htmlFor="pub-summary">Résumé</label>
      <textarea
        id="pub-summary"
        className="tk-input"
        rows={3}
        value={summary}
        onChange={(e) => setSummary(e.target.value)}
      />
      <label htmlFor="pub-channel">Canal</label>
      <select
        id="pub-channel"
        className="tk-input"
        value={channelId || list[0]?.id || ''}
        onChange={(e) => setChannelId(e.target.value)}
      >
        {list.map((c) => (
          <option key={c.id} value={c.id}>
            #{c.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="tk-btn tk-btn--primary"
        disabled={post.isPending || list.length === 0}
        onClick={() => post.mutate()}
      >
        Publier dans Chat
      </button>
      {post.isSuccess && <p role="status">Publié dans Chat.</p>}
      {post.error && (
        <p className="tk-error" role="alert">
          {errorText(post.error)}
        </p>
      )}
    </section>
  );
}
