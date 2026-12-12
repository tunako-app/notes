import { useQuery } from '@tanstack/react-query';
import { ApiError, useIsAdmin } from '@tunako/react';
import { useNotes } from './api';
import type { NotesConfig, PageSummary, Space, Template } from './types';

export function useSpaces() {
  const notes = useNotes();
  return useQuery({ queryKey: ['spaces'], queryFn: () => notes.get<Space[]>('/api/spaces') });
}

export function useTree(spaceId: string | undefined) {
  const notes = useNotes();
  return useQuery({
    queryKey: ['tree', spaceId],
    enabled: Boolean(spaceId),
    queryFn: () => notes.get<PageSummary[]>(`/api/spaces/${spaceId}/pages`),
  });
}

export function useNotesConfig() {
  const notes = useNotes();
  return useQuery({
    queryKey: ['config'],
    staleTime: 60_000,
    queryFn: () => notes.get<NotesConfig>('/api/config'),
  });
}

export function useTemplates() {
  const notes = useNotes();
  return useQuery({ queryKey: ['templates'], queryFn: () => notes.get<Template[]>('/api/templates') });
}

/** An admin: the ID token's role, else the admin-only settings call (200 for admins, 403 for the rest). */
export function useAdmin(): boolean {
  const notes = useNotes();
  return useIsAdmin(async () => (await notes.request('/api/admin/settings')).ok);
}

export const isForbidden = (e: unknown) => e instanceof ApiError && e.status === 403;
