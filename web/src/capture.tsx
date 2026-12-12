import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useConfig } from '@tunako/react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { errorText, useNotes, useTokenReader } from './api';
import { useNotesConfig } from './queries';
import type { Page } from './types';

interface Recognition {
  start(): void;
  stop(): void;
  lang: string;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
}

/** The quick capture of the phone: text, a photo, a dictation, filed in "Mes notes" (NOT-036). */
export function Capture() {
  const notes = useNotes();
  const qc = useQueryClient();
  const apps = useConfig().apps;
  const token = useTokenReader();
  const config = useNotesConfig().data;
  const [text, setText] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');
  const rec = useRef<Recognition | null>(null);
  const Speech =
    (
      window as unknown as {
        SpeechRecognition?: new () => Recognition;
        webkitSpeechRecognition?: new () => Recognition;
      }
    ).SpeechRecognition ??
    (window as unknown as { webkitSpeechRecognition?: new () => Recognition }).webkitSpeechRecognition;

  const save = useMutation({
    mutationFn: () =>
      notes.post<Page>('/api/pages', {
        kind: 'quick',
        markdown: [text.trim(), photo].filter(Boolean).join('\n\n'),
      }),
    onSuccess: () => {
      setText('');
      setPhoto(null);
      void qc.invalidateQueries({ queryKey: ['recents'] });
    },
  });

  const dictate = () => {
    if (!Speech) return;
    if (listening) return rec.current?.stop();
    const r = new Speech();
    r.lang = 'fr-FR';
    r.interimResults = false;
    r.onresult = (e) =>
      setText(
        (t) =>
          `${t}${t ? ' ' : ''}${Array.from(e.results)
            .map((x) => x[0].transcript)
            .join(' ')}`,
      );
    r.onend = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  };

  // A photo is a Drive file: it goes to the person's own Drive, and the note keeps its URN as a card.
  const attach = async (file: File) => {
    setError('');
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${apps.drive}/api/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}` },
      body: form,
    });
    if (res.status === 201) setPhoto(((await res.json()) as { urn: string }).urn);
    else setError("Le stockage n'a pas accepté la photo.");
  };

  return (
    <section className="nt-capture">
      <h1>Capture rapide</h1>
      <p className="tk-muted">La note est rangée dans « Mes notes », visible de vous seul.</p>
      <label htmlFor="cap-text">Votre note</label>
      <textarea
        id="cap-text"
        className="tk-input nt-capture__text"
        rows={8}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Écrivez, ou dictez."
      />
      <div className="nt-capture__tools">
        {Speech && (
          <button type="button" className="tk-btn" aria-pressed={listening} onClick={dictate}>
            {listening ? 'Arrêter la dictée' : 'Dicter'}
          </button>
        )}
        {config?.driveAvailable ? (
          <label className="tk-btn nt-capture__photo">
            {photo ? 'Photo ajoutée' : 'Ajouter une photo'}
            <input
              type="file"
              accept="image/*"
              capture="environment"
              className="tk-sr-only"
              onChange={(e) => e.target.files?.[0] && void attach(e.target.files[0])}
            />
          </label>
        ) : (
          <span className="tk-muted">Stockage indisponible : pas de photo.</span>
        )}
      </div>
      {(error || save.error) && (
        <p className="tk-error" role="alert">
          {error || errorText(save.error)}
        </p>
      )}
      {save.isSuccess && (
        <p role="status">
          Note enregistrée. <Link to="/mine">Voir Mes notes</Link>
        </p>
      )}
      <button
        type="button"
        className="tk-btn tk-btn--primary"
        disabled={!text.trim() && !photo}
        onClick={() => save.mutate()}
      >
        Enregistrer dans Mes notes
      </button>
    </section>
  );
}
