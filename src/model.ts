export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Role = 'reader' | 'commenter' | 'editor' | 'admin';
export const ROLES: Role[] = ['reader', 'commenter', 'editor', 'admin'];
export type Level = 'view' | 'comment' | 'edit' | 'admin';
export type PageKind = 'page' | 'meeting' | 'quick';
export type SpaceKind = 'team' | 'company' | 'personal';

export interface SpaceRow {
  id: string;
  name: string;
  description: string | null;
  kind: SpaceKind;
  restricted: boolean;
  owner_id: string | null;
  team_id: string | null;
  personal_for: string | null;
  home_page_id: string | null;
  archived: boolean;
  deleted_at: Date | null;
  created_at: Date;
}

export interface PageRow {
  id: string;
  space_id: string;
  parent_id: string | null;
  title: string;
  icon: string | null;
  kind: PageKind;
  position: number;
  markdown: string;
  version: number;
  author_id: string;
  last_editor_id: string;
  owner_id: string;
  meeting: MeetingInfo | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  deleted_by: string | null;
  trash_root: string | null;
}

export interface MeetingInfo {
  eventUrn?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  cancelled?: boolean;
  participants?: Array<{ userId?: string | null; name: string; email?: string | null; external?: boolean }>;
}

export interface Settings {
  spaceCreation: 'admins' | 'leads' | 'everyone';
  defaultRights: {
    teamOwnerGroup: 'none' | Role;
    teamEveryone: 'none' | Role;
    companyEveryone: 'none' | Role;
  };
  retention: { trashDays: number; versionMonths: number | null; archivedPages: 'space' | '5y' | '10y' };
  maxAttachmentBytes: number;
  departure: { archivePersonalNotes: boolean; reassignWikiPagesToManager: boolean };
}

export const DEFAULT_SETTINGS: Settings = {
  spaceCreation: 'leads',
  defaultRights: { teamOwnerGroup: 'editor', teamEveryone: 'reader', companyEveryone: 'reader' },
  retention: { trashDays: 30, versionMonths: 12, archivedPages: 'space' },
  maxAttachmentBytes: 100 * 1024 * 1024,
  departure: { archivePersonalNotes: true, reassignWikiPagesToManager: true },
};
