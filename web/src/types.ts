// The shapes of openapi/notes.yaml the web reads (only the fields it uses).
export type Role = 'reader' | 'commenter' | 'editor' | 'admin';
export type PageKind = 'page' | 'meeting' | 'quick';

export interface Space {
  id: string;
  urn: string;
  name: string;
  description?: string | null;
  kind: 'team' | 'company' | 'personal';
  restricted: boolean;
  ownerId: string | null;
  teamId: string | null;
  homePageId: string | null;
  role: Role;
  pageCount?: number;
  archived?: boolean;
  createdAt: string;
}

export interface PageSummary {
  id: string;
  urn: string;
  spaceId: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  kind: PageKind;
  position: number;
  excerpt?: string;
  authorId?: string;
  lastEditorId?: string;
  updatedAt: string;
}

export interface Meeting {
  eventUrn?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  cancelled?: boolean;
  participants?: Array<{ userId?: string | null; name: string; email?: string | null; external?: boolean }>;
}

export interface Page extends PageSummary {
  markdown: string;
  version: number;
  path?: Array<{ id: string; title: string }>;
  meeting?: Meeting | null;
  can: { comment: boolean; edit: boolean; admin: boolean };
  collab?: { active: boolean; editorIds: string[] };
  deletedAt?: string | null;
}

export interface NotesConfig {
  canCreateSpace: boolean;
  driveAvailable: boolean;
  maxAttachmentBytes: number;
  trashDays: number;
  collabUrl?: string;
  tasksAvailable?: boolean;
  mailAvailable?: boolean;
}

export interface Grant {
  subjectType: 'user' | 'team' | 'organization';
  subjectId: string;
  name?: string;
  memberCount?: number;
  role: 'none' | Role;
}
export interface Permissions {
  restricted: boolean;
  grants: Grant[];
}

export interface Links {
  backlinks: PageSummary[];
  references: Array<{ urn: string; rel: string }>;
  relations: Array<{ urn: string; rel: string }>;
}

export interface Comment {
  id: string;
  threadId: string;
  authorId: string;
  text: string;
  mentions?: string[];
  unreachable?: string[];
  createdAt: string;
  editedAt?: string | null;
}
export interface Thread {
  id: string;
  anchor?: { quote: string };
  resolved: boolean;
  orphaned: boolean;
  comments: Comment[];
}

export interface VersionItem {
  version: number;
  createdAt: string;
  authorIds: string[];
  summary?: string | null;
  current?: boolean;
}
export interface Hunk {
  op: 'equal' | 'add' | 'remove';
  text: string;
  fromLine?: number;
  toLine?: number;
}

export interface ActionItem {
  id: string;
  text: string;
  line?: number;
  status: 'proposed' | 'sent' | 'ignored';
  suggestedAssigneeId?: string | null;
  suggestedDueOn?: string | null;
  taskUrn?: string | null;
  taskStatus?: 'todo' | 'in_progress' | 'blocked' | 'done' | null;
}

export interface TrashItem {
  page: PageSummary;
  spaceName?: string;
  deletedBy: string;
  deletedAt: string;
  daysLeft: number;
}

export interface Template {
  id: string;
  name: string;
  kind: string;
  description?: string;
  markdown: string;
  active?: boolean;
  builtin: boolean;
  usedCount: number;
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

export interface AuditItem {
  id: string;
  at: string;
  type: string;
  actorId: string;
  subject?: string | null;
  detail?: Record<string, unknown>;
}

export interface ExportJob {
  id: string;
  status: 'running' | 'done' | 'failed';
  pageCount?: number;
  attachmentCount?: number;
  fileUrn?: string | null;
  downloadUrl?: string | null;
}

export interface SearchHit {
  pageId: string;
  urn: string;
  title: string;
  spaceId: string;
  spaceName: string;
  excerpt?: string;
  updatedAt?: string;
}

export interface Team {
  id: string;
  name: string;
  memberCount?: number;
}
