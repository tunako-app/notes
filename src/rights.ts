import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import type { Level, Role } from './model';

const user = (id: string) => `user:${id}`;
export const spaceObject = (id: string) => `space:${id}`;
export const pageObject = (id: string) => `page:${id}`;

const RELATION: Record<Level, string> = {
  view: 'viewer',
  comment: 'can_comment',
  edit: 'can_edit',
  admin: 'can_admin',
};

/** The OpenFGA subject of a grant: a person, a group's members, everybody in the organization. */
export function subjectOf(type: 'user' | 'team' | 'organization', id: string): string {
  return type === 'user' ? user(id) : `${type}:${id}#member`;
}

export const grantTuple = (
  spaceId: string,
  type: 'user' | 'team' | 'organization',
  id: string,
  role: Role,
): Tuple => ({
  user: subjectOf(type, id),
  relation: role,
  object: spaceObject(spaceId),
});

/**
 * May this person do this in this space? A page has no right of its own in the MVP: it takes its space's.
 * OpenFGA is the only source of truth. Being an organization admin lets a person manage a space (rights,
 * rename, delete) but never read the pages of a restricted one: `canAdminister` is that second door, and `can`
 * never opens for an admin on its own.
 *
 * Tuples are written AFTER the database commit (no outbox for OpenFGA yet): a crash in between leaves a space
 * whose creator cannot see it until the tuples are rewritten. Acceptable for now; the platform plans a tuple outbox.
 */
@Injectable()
export class Rights {
  constructor(
    private readonly fga: Fga,
    readonly db: Db,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  isAdmin(userId: string): Promise<boolean> {
    return this.fga.check(user(userId), 'admin', `organization:${this.cfg.org}`);
  }

  can(userId: string, level: Level, spaceId: string): Promise<boolean> {
    return this.fga.check(user(userId), RELATION[level], spaceObject(spaceId));
  }

  async require(u: AuthUser, level: Level, spaceId: string): Promise<void> {
    if (!(await this.can(u.id, level, spaceId))) throw new ForbiddenException('not allowed');
  }

  /** The space admin screen: a space admin, or an organization admin (who sees names and counts, not pages). */
  async canAdminister(userId: string, spaceId: string): Promise<boolean> {
    return (await this.can(userId, 'admin', spaceId)) || (await this.isAdmin(userId));
  }

  async requireAdminister(u: AuthUser, spaceId: string): Promise<void> {
    if (!(await this.canAdminister(u.id, spaceId))) throw new ForbiddenException('not allowed');
  }

  async requireAdmin(u: AuthUser): Promise<void> {
    if (!(await this.isAdmin(u.id))) throw new ForbiddenException('admin only');
  }

  /** The caller's level in a space, or null when they may not even view it. */
  async roleIn(userId: string, spaceId: string): Promise<Role | null> {
    const [admin, edit, comment, view] = await this.fga.batchCheck(
      (['can_admin', 'can_edit', 'can_comment', 'viewer'] as const).map((relation) => ({
        user: user(userId),
        relation,
        object: spaceObject(spaceId),
      })),
    );
    return admin ? 'admin' : edit ? 'editor' : comment ? 'commenter' : view ? 'reader' : null;
  }

  /** Ids of every space the person may view. */
  viewableSpaces(userId: string): Promise<string[]> {
    return this.fga.listObjects(user(userId), 'viewer', 'space');
  }

  /** The ids among `spaceIds` the person may view. */
  async filterViewable(userId: string, spaceIds: string[]): Promise<Set<string>> {
    const allowed = await this.fga.batchCheck(
      spaceIds.map((id) => ({ user: user(userId), relation: 'viewer', object: spaceObject(id) })),
    );
    return new Set(spaceIds.filter((_, i) => allowed[i]));
  }

  write(tuples: Tuple[]): Promise<void> {
    return this.fga.write(tuples);
  }

  delete(tuples: Tuple[]): Promise<void> {
    return this.fga.delete(tuples);
  }
}
