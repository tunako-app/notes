import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { NavLink, useNavigate } from 'react-router';
import { useNotes } from './api';
import { useSpaces, useTree } from './queries';
import type { Page, PageSummary, Space } from './types';
import { Pill } from './ui';

type Zone = 'before' | 'after' | 'inside';

interface Node {
  page: PageSummary;
  children: Node[];
}

/** The flat list of the API as a tree: the order of the API (position, then title) is kept among siblings. */
function treeOf(pages: PageSummary[]): Node[] {
  const byParent = new Map<string | null, PageSummary[]>();
  const ids = new Set(pages.map((p) => p.id));
  for (const p of pages) {
    const parent = p.parentId && ids.has(p.parentId) ? p.parentId : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), p]);
  }
  const build = (parent: string | null): Node[] =>
    (byParent.get(parent) ?? []).map((page) => ({ page, children: build(page.id) }));
  return build(null);
}

export function spaceLabel(s: Space): string | null {
  if (s.kind === 'personal') return 'Privé';
  return s.restricted ? 'Restreint' : null;
}

export function Sidebar({
  spaceId,
  pageId,
  open: shown,
}: {
  spaceId?: string;
  pageId?: string;
  open?: boolean;
}) {
  const notes = useNotes();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const spaces = useSpaces();
  const page = useQuery({
    queryKey: ['page', pageId],
    enabled: Boolean(pageId),
    queryFn: () => notes.get<Page>(`/api/pages/${pageId}`),
  });
  const current = spaceId && spaceId !== '-' ? spaceId : page.data?.spaceId;
  const space = spaces.data?.find((s) => s.id === current);
  const tree = useTree(current);
  const nodes = useMemo(() => treeOf(tree.data ?? []), [tree.data]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; zone: Zone } | null>(null);
  const [q, setQ] = useState('');
  const canEdit = space?.role === 'editor' || space?.role === 'admin';

  // The branch that leads to the open page is open.
  useEffect(() => {
    const trail = page.data?.path?.slice(0, -1).map((p) => p.id) ?? [];
    if (trail.length) setOpen((o) => new Set([...o, ...trail]));
  }, [page.data?.path]);

  const move = useMutation({
    mutationFn: (v: { id: string; parentId: string | null; position?: number }) =>
      notes.patch(`/api/pages/${v.id}`, {
        parentId: v.parentId,
        ...(v.position === undefined ? {} : { position: v.position }),
      }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['tree', current] });
      void qc.invalidateQueries({ queryKey: ['page'] });
    },
  });
  const addChild = useMutation({
    mutationFn: (parentId: string) =>
      notes.post<Page>('/api/pages', { kind: 'page', spaceId: current, parentId, title: 'Sans titre' }),
    onSuccess: (p) => {
      setOpen((o) => new Set([...o, p.parentId as string]));
      void qc.invalidateQueries({ queryKey: ['tree', current] });
      navigate(`/p/${p.id}`);
    },
  });

  const zoneOf = (e: React.DragEvent): Zone => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
  };
  const drop = (target: PageSummary, zone: Zone) => {
    if (!dragging || dragging === target.id) return;
    if (zone === 'inside') move.mutate({ id: dragging, parentId: target.id });
    else
      move.mutate({
        id: dragging,
        parentId: target.parentId,
        position: target.position + (zone === 'after' ? 1 : 0),
      });
    setDragging(null);
    setOver(null);
  };

  const row = (n: Node, depth: number) => {
    const isOpen = open.has(n.page.id);
    const hover = over?.id === n.page.id ? over.zone : null;
    return (
      <li key={n.page.id}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: drag and drop is a mouse shortcut; the keyboard has the "+" button and the page's own title */}
        <div
          className={`nt-node${hover ? ` nt-node--${hover}` : ''}`}
          style={{ paddingInlineStart: 6 + depth * 16 }}
          draggable={canEdit}
          onDragStart={() => setDragging(n.page.id)}
          onDragEnd={() => {
            setDragging(null);
            setOver(null);
          }}
          onDragOver={(e) => {
            if (!dragging) return;
            e.preventDefault();
            setOver({ id: n.page.id, zone: zoneOf(e) });
          }}
          onDrop={(e) => {
            e.preventDefault();
            drop(n.page, zoneOf(e));
          }}
        >
          {n.children.length > 0 ? (
            <button
              type="button"
              className="nt-node__twist"
              aria-label={isOpen ? 'Replier' : 'Déplier'}
              onClick={() =>
                setOpen((o) =>
                  o.has(n.page.id)
                    ? new Set([...o].filter((x) => x !== n.page.id))
                    : new Set([...o, n.page.id]),
                )
              }
            >
              {isOpen ? '▾' : '▸'}
            </button>
          ) : (
            <span className="nt-node__twist" aria-hidden="true" />
          )}
          <NavLink to={`/p/${n.page.id}`} className="nt-node__link">
            <span aria-hidden="true">{n.page.icon ?? (n.page.kind === 'meeting' ? '◷' : '▤')}</span>{' '}
            {n.page.title || 'Sans titre'}
          </NavLink>
          {canEdit && (
            <button
              type="button"
              className="nt-node__add"
              aria-label={`Ajouter une sous-page à ${n.page.title}`}
              onClick={() => addChild.mutate(n.page.id)}
            >
              +
            </button>
          )}
        </div>
        {isOpen && n.children.length > 0 && <ul>{n.children.map((c) => row(c, depth + 1))}</ul>}
      </li>
    );
  };

  const search = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`);
  };

  return (
    <nav className={`nt-side${shown ? ' nt-side--open' : ''}`} aria-label="Espaces et pages">
      {/* biome-ignore lint/a11y/useSemanticElements: a <form role="search"> is the landmark pattern; <search> is not in React's typings */}
      <form role="search" onSubmit={search}>
        <label htmlFor="nt-q" className="tk-sr-only">
          Rechercher dans Notes
        </label>
        <input
          id="nt-q"
          className="tk-input"
          placeholder="Rechercher dans Notes"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </form>
      <h2 className="nt-side__title">Espaces</h2>
      <ul className="nt-spaces">
        {(spaces.data ?? []).map((s) => (
          <li key={s.id}>
            <NavLink to={`/s/${s.id}`} className={`nt-space${s.id === current ? ' active' : ''}`}>
              <span>{s.name}</span>
              {spaceLabel(s) && <small>{spaceLabel(s)}</small>}
            </NavLink>
          </li>
        ))}
      </ul>
      {space && (
        <>
          <h2 className="nt-side__title">Pages de {space.name}</h2>
          {tree.data && nodes.length === 0 && (
            <p className="tk-muted nt-side__empty">Aucune page dans cet espace.</p>
          )}
          <ul className="nt-tree">{nodes.map((n) => row(n, 0))}</ul>
          {dragging && (
            // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for the mouse; moving by keyboard is the "+" and the page's own title
            <div
              className={`nt-rootdrop${over?.id === 'root' ? ' nt-rootdrop--over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setOver({ id: 'root', zone: 'inside' });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragging) move.mutate({ id: dragging, parentId: null });
                setDragging(null);
                setOver(null);
              }}
            >
              Déposer ici pour mettre à la racine de l'espace
            </div>
          )}
          {space.archived && <Pill tone="warn">Espace archivé : lecture seule</Pill>}
        </>
      )}
    </nav>
  );
}
