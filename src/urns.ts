import { formatUrn, parseUrn } from '@tunako/nest';

export const spaceUrn = (org: string, id: string) => formatUrn({ org, app: 'notes', type: 'space', id });
export const pageUrn = (org: string, id: string) => formatUrn({ org, app: 'notes', type: 'page', id });
export const teamUrn = (org: string, id: string) => formatUrn({ org, app: 'id', type: 'team', id });

/** The id of a page URN of this app, else null. */
export function pageIdOf(urn: string): string | null {
  const p = parseUrn(urn);
  return p && p.app === 'notes' && p.type === 'page' ? p.id : null;
}
