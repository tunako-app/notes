import { type ReactNode, useEffect, useRef } from 'react';
import { colorOf, initials } from './format';

/**
 * A dialog: the browser's own `<dialog>` opened as a modal, so Escape closes it, focus goes in and comes back, Tab
 * stays inside and the page behind is inert. A click on the backdrop closes it too.
 */
export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el && !el.open) el.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={box}
      className={`nt-modal__box${wide ? ' nt-modal__box--wide' : ''}`}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="nt-modal__inner">
        <header className="nt-modal__head">
          <h2>{title}</h2>
          <button
            type="button"
            className="tk-btn tk-btn--ghost nt-icon-btn"
            aria-label="Fermer"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function Avatar({ id, name, size = 28 }: { id: string; name?: string; size?: number }) {
  return (
    <span
      className="nt-avatar"
      style={{ width: size, height: size, background: colorOf(id), fontSize: size * 0.4 }}
      title={name ?? id}
      role="img"
      aria-label={name ?? id}
    >
      {initials(name ?? id)}
    </span>
  );
}

export function Pill({ children, tone }: { children: ReactNode; tone?: 'warn' | 'ok' | 'info' | 'v2' }) {
  return <span className={`nt-pill${tone ? ` nt-pill--${tone}` : ''}`}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="nt-empty tk-muted">{children}</p>;
}

export function Spinner({ what }: { what: string }) {
  return (
    <p className="tk-muted" aria-busy="true">
      {what}
    </p>
  );
}
