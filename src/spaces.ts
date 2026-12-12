import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  type AuthUser,
  Db,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type Tuple,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { type Role, type SpaceKind, type SpaceRow, UUID } from './model';
import { Peers } from './peers';
import { grantTuple, Rights, spaceObject } from './rights';
import { SettingsStore } from './settings';
import { spaceUrn, teamUrn } from './urns';

export interface Grant {
  subjectType: 'user' | 'team' | 'organization';
  subjectId: string;
  role: 'none' | Role;
  name?: string;
  memberCount?: number;
}

interface TeamInfo {
  id: string;
  name: string;
  memberCount?: number;
}

/** Spaces and who may do what in them. A space row is Notes', its rights are OpenFGA's (mirrored in space_grants). */
@Injectable()
export class Spaces {
  constructor(
    private readonly db: Db,
    private readonly rights: Rights,
    private readonly settings: SettingsStore,
    private readonly outbox: Outbox,
    private readonly peers: Peers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  dto(s: SpaceRow, role: Role, pageCount?: number) {
    return {
      id: s.id,
      urn: spaceUrn(this.cfg.org, s.id),
      name: s.name,
      description: s.description,
      kind: s.kind,
      restricted: s.restricted,
      ownerId: s.owner_id,
      teamId: s.team_id,
      homePageId: s.home_page_id,
      role,
      ...(pageCount === undefined ? {} : { pageCount }),
      archived: s.archived,
      // Attachments land in a Drive folder per space once Drive is wired in (see the README); until then none.
      attachmentsFolderUrn: null,
      createdAt: s.created_at.toISOString(),
    };
  }

  async row(id: string): Promise<SpaceRow | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.db.query<SpaceRow>(
      'SELECT * FROM spaces WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    return rows[0] ?? null;
  }

  /** The space, or 403 (never 404: whether it exists is not for somebody who may not view it to learn). */
  async viewable(u: AuthUser, id: string): Promise<{ space: SpaceRow; role: Role }> {
    const space = await this.row(id);
    const role = space ? await this.rights.roleIn(u.id, id) : null;
    if (!space || !role) throw new ForbiddenException('not allowed');
    return { space, role };
  }

  private async counts(ids: string[]): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ space_id: string; n: string }>(
      'SELECT space_id, count(*) AS n FROM pages WHERE space_id = ANY($1) AND deleted_at IS NULL GROUP BY space_id',
      [ids],
    );
    return new Map(rows.map((r) => [r.space_id, Number(r.n)]));
  }

  /** Their personal space first, then the company, then the teams by name. */
  async list(u: AuthUser, all: boolean) {
    const admin = await this.rights.isAdmin(u.id);
    if (all && !admin) throw new ForbiddenException('admin only');
    const { rows } = await this.db.query<SpaceRow>(
      `SELECT * FROM spaces WHERE deleted_at IS NULL
       ORDER BY CASE kind WHEN 'personal' THEN 0 WHEN 'company' THEN 1 ELSE 2 END, lower(name)`,
    );
    const viewable = await this.rights.filterViewable(
      u.id,
      rows.map((r) => r.id),
    );
    const counts = await this.counts(rows.map((r) => r.id));
    const out = [];
    for (const s of rows) {
      const canView = viewable.has(s.id);
      if (!canView && !(all && s.kind !== 'personal')) continue;
      const role = canView ? ((await this.rights.roleIn(u.id, s.id)) ?? 'reader') : 'admin';
      out.push(this.dto(s, role, counts.get(s.id) ?? 0));
    }
    return out;
  }

  async get(u: AuthUser, id: string) {
    const { space, role } = await this.viewable(u, id);
    return this.dto(space, role, (await this.counts([id])).get(id) ?? 0);
  }

  // ---- who may create ----

  async canCreate(u: AuthUser): Promise<boolean> {
    if (await this.rights.isAdmin(u.id)) return true;
    const rule = (await this.settings.get()).spaceCreation;
    if (rule === 'everyone') return true;
    if (rule === 'admins') return false;
    // A team lead is whoever runs a space already: Notes does not see People's org chart.
    const { rows } = await this.db.query('SELECT 1 FROM spaces WHERE owner_id = $1 AND kind <> $2 LIMIT 1', [
      u.id,
      'personal',
    ]);
    return rows.length > 0;
  }

  async create(
    u: AuthUser,
    input: {
      name: string;
      description?: string;
      kind: 'team' | 'company';
      teamId?: string;
      restricted?: boolean;
    },
  ) {
    if (!(input.kind === 'team' || input.kind === 'company'))
      throw new BadRequestException('a personal space is made on arrival');
    if (!(await this.canCreate(u))) throw new ForbiddenException('not allowed to create spaces');
    const name = (input.name ?? '').trim();
    if (!name) throw new BadRequestException('a name is required');
    const teams = input.teamId ? await this.teams() : null;
    if (input.teamId && teams && teams.length > 0 && !teams.some((t) => t.id === input.teamId)) {
      throw new BadRequestException('unknown group');
    }
    const settings = await this.settings.get();
    const restricted = input.restricted === true;
    const tuples: Tuple[] = [];
    const grants: Array<[Grant['subjectType'], string, Role]> = [];
    const give = (type: Grant['subjectType'], id: string, level: 'none' | Role) => {
      if (level !== 'none') grants.push([type, id, level]);
    };
    if (input.teamId) give('team', input.teamId, settings.defaultRights.teamOwnerGroup);
    if (!restricted) {
      give(
        'organization',
        this.cfg.org,
        input.kind === 'company'
          ? settings.defaultRights.companyEveryone
          : settings.defaultRights.teamEveryone,
      );
    }
    let space: SpaceRow;
    try {
      space = await this.db.tx(async (c) => {
        const { rows } = await c.query<SpaceRow>(
          `INSERT INTO spaces (name, description, kind, restricted, owner_id, team_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [
            name,
            input.description ?? null,
            input.kind,
            restricted,
            u.id,
            input.kind === 'team' ? (input.teamId ?? null) : null,
          ],
        );
        for (const [type, id, role] of grants) {
          await c.query(
            'INSERT INTO space_grants (space_id, subject_type, subject_id, role) VALUES ($1, $2, $3, $4)',
            [rows[0].id, type, id, role],
          );
        }
        await this.announce(c, rows[0], u.id);
        await this.settings.audit(c, 'space.created', u.id, {
          spaceId: rows[0].id,
          subject: spaceUrn(this.cfg.org, rows[0].id),
          detail: { name, kind: input.kind, restricted },
        });
        return rows[0];
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new ConflictException('a space with this name exists');
      throw err;
    }
    tuples.push({ user: `user:${u.id}`, relation: 'owner', object: spaceObject(space.id) });
    for (const [type, id, role] of grants) tuples.push(grantTuple(space.id, type, id, role));
    await this.rights.write(tuples);
    return this.dto(space, 'admin', 0);
  }

  announce(c: PoolClient, s: SpaceRow, actor: string) {
    return this.outbox.add(
      c,
      'app.tunako.notes.space.created',
      spaceUrn(this.cfg.org, s.id),
      {
        spaceUrn: spaceUrn(this.cfg.org, s.id),
        name: s.name,
        kind: s.kind,
        restricted: s.restricted,
        ownerId: s.owner_id,
        teamUrn: s.team_id ? teamUrn(this.cfg.org, s.team_id) : null,
        refs: [],
      },
      actor,
    );
  }

  async update(
    u: AuthUser,
    id: string,
    patch: { name?: string; description?: string | null; ownerId?: string; homePageId?: string | null },
  ) {
    const space = await this.row(id);
    if (!space) throw new ForbiddenException('not allowed');
    await this.rights.requireAdminister(u, id);
    if (patch.homePageId) {
      const { rows } = await this.db.query(
        'SELECT 1 FROM pages WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [patch.homePageId, id],
      );
      if (!rows[0]) throw new BadRequestException('the home page must be a page of this space');
    }
    const name = patch.name?.trim();
    if (patch.name !== undefined && !name) throw new BadRequestException('a name is required');
    try {
      await this.db.tx(async (c) => {
        await c.query(
          `UPDATE spaces SET name = COALESCE($2, name), description = CASE WHEN $3 THEN $4 ELSE description END,
             owner_id = COALESCE($5, owner_id), home_page_id = CASE WHEN $6 THEN $7::uuid ELSE home_page_id END WHERE id = $1`,
          [
            id,
            name ?? null,
            'description' in patch,
            patch.description ?? null,
            patch.ownerId ?? null,
            'homePageId' in patch,
            patch.homePageId ?? null,
          ],
        );
        await this.settings.audit(c, 'space.updated', u.id, {
          spaceId: id,
          subject: spaceUrn(this.cfg.org, id),
          detail: { fields: Object.keys(patch) },
        });
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new ConflictException('a space with this name exists');
      throw err;
    }
    if (patch.ownerId && patch.ownerId !== space.owner_id) {
      await this.rights.delete(
        space.owner_id
          ? [{ user: `user:${space.owner_id}`, relation: 'owner', object: spaceObject(id) }]
          : [],
      );
      await this.rights.write([
        { user: `user:${patch.ownerId}`, relation: 'owner', object: spaceObject(id) },
      ]);
    }
    return this.get(u, id).catch(async () => this.dto((await this.row(id)) as SpaceRow, 'admin'));
  }

  /** Every page goes to the trash; the space itself disappears from every list. */
  async remove(u: AuthUser, id: string): Promise<void> {
    const space = await this.row(id);
    if (!space) throw new ForbiddenException('not allowed');
    await this.rights.requireAdminister(u, id);
    if (space.kind === 'personal') throw new BadRequestException('a personal space cannot be deleted');
    await this.db.tx(async (c) => {
      const { rows } = await c.query<{ id: string; title: string }>(
        `UPDATE pages SET deleted_at = now(), deleted_by = $2, trash_root = id WHERE space_id = $1 AND deleted_at IS NULL RETURNING id, title`,
        [id, u.id],
      );
      for (const p of rows) {
        await this.outbox.add(
          c,
          'app.tunako.notes.page.trashed',
          `urn:tunako:${this.cfg.org}:notes:page:${p.id}`,
          {
            pageUrn: `urn:tunako:${this.cfg.org}:notes:page:${p.id}`,
            spaceUrn: spaceUrn(this.cfg.org, id),
            title: p.title,
            actorId: u.id,
            descendants: 0,
            refs: [],
          },
          u.id,
        );
      }
      await c.query('UPDATE spaces SET deleted_at = now() WHERE id = $1', [id]);
      await this.settings.audit(c, 'space.deleted', u.id, {
        spaceId: id,
        subject: spaceUrn(this.cfg.org, id),
        detail: { name: space.name, pages: rows.length },
      });
    });
  }

  // ---- rights ----

  /** The groups of ID, with their names and sizes. Empty when ID cannot be asked (the ids are shown as they are). */
  async teams(token?: string): Promise<TeamInfo[]> {
    if (!token) return [];
    const res = await this.peers.call<TeamInfo[]>('id', token, 'GET', '/api/teams');
    return res?.status === 200 && res.body ? res.body : [];
  }

  async permissions(u: AuthUser, id: string, token?: string) {
    const { space } = await this.viewable(u, id);
    const { rows } = await this.db.query<{
      subject_type: Grant['subjectType'];
      subject_id: string;
      role: Role;
    }>(
      'SELECT subject_type, subject_id, role FROM space_grants WHERE space_id = $1 ORDER BY subject_type, subject_id',
      [id],
    );
    const teams = await this.teams(token);
    return {
      restricted: space.restricted,
      grants: rows.map((g) => {
        const team = g.subject_type === 'team' ? teams.find((t) => t.id === g.subject_id) : undefined;
        return {
          subjectType: g.subject_type,
          subjectId: g.subject_id,
          role: g.role,
          name: g.subject_type === 'organization' ? 'Tout le monde' : (team?.name ?? g.subject_id),
          ...(team?.memberCount === undefined ? {} : { memberCount: team.memberCount }),
        };
      }),
    };
  }

  async setPermissions(
    u: AuthUser,
    id: string,
    input: { restricted: boolean; grants: Grant[] },
    token?: string,
  ) {
    const space = await this.row(id);
    if (!space) throw new ForbiddenException('not allowed');
    await this.rights.requireAdminister(u, id);
    const wanted = (input.grants ?? []).filter((g) => g.role !== 'none');
    if (input.restricted && wanted.some((g) => g.subjectType === 'organization')) {
      throw new BadRequestException('a restricted space gives nothing to the organization');
    }
    if (space.kind === 'personal')
      throw new BadRequestException('the rights of a personal space are not shared');
    const teams = await this.teams(token);
    for (const g of wanted) {
      if (g.subjectType === 'team' && teams.length > 0 && !teams.some((t) => t.id === g.subjectId)) {
        throw new BadRequestException(`unknown group ${g.subjectId}`);
      }
    }
    const before = await this.currentGrants(id);
    const hadAdmin = Boolean(space.owner_id) || before.some((g) => g.role === 'admin');
    if (hadAdmin && !space.owner_id && !wanted.some((g) => g.role === 'admin'))
      throw new BadRequestException('at least one admin must be kept');
    const key = (g: { subjectType: string; subjectId: string }) => `${g.subjectType}:${g.subjectId}`;
    const keep = new Set(wanted.map((g) => `${key(g)}:${g.role}`));
    const toDelete = before
      .filter((g) => !keep.has(`${key(g)}:${g.role}`))
      .map((g) => grantTuple(id, g.subjectType, g.subjectId, g.role));
    const old = new Set(before.map((g) => `${key(g)}:${g.role}`));
    const toWrite = wanted
      .filter((g) => !old.has(`${key(g)}:${g.role}`))
      .map((g) => grantTuple(id, g.subjectType, g.subjectId, g.role as Role));
    const after = wanted.map((g) => ({
      subjectType: g.subjectType,
      subjectId: g.subjectId,
      role: g.role as Role,
    }));
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM space_grants WHERE space_id = $1', [id]);
      for (const g of after) {
        await c.query(
          'INSERT INTO space_grants (space_id, subject_type, subject_id, role) VALUES ($1, $2, $3, $4) ON CONFLICT (space_id, subject_type, subject_id) DO UPDATE SET role = EXCLUDED.role',
          [id, g.subjectType, g.subjectId, g.role],
        );
      }
      await c.query('UPDATE spaces SET restricted = $2 WHERE id = $1', [id, input.restricted]);
      await this.outbox.add(
        c,
        'app.tunako.notes.space.permissions.changed',
        spaceUrn(this.cfg.org, id),
        {
          spaceUrn: spaceUrn(this.cfg.org, id),
          restricted: input.restricted,
          grants: after,
          previousGrants: before,
          refs: [],
        },
        u.id,
      );
      await this.settings.audit(c, 'permissions.changed', u.id, {
        spaceId: id,
        subject: spaceUrn(this.cfg.org, id),
        detail: { restricted: input.restricted, before, after },
      });
    });
    await this.rights.delete(toDelete);
    await this.rights.write(toWrite);
    return this.permissions(u, id, token).catch(() => ({ restricted: input.restricted, grants: after }));
  }

  private async currentGrants(id: string) {
    const { rows } = await this.db.query<{
      subject_type: Grant['subjectType'];
      subject_id: string;
      role: Role;
    }>('SELECT subject_type, subject_id, role FROM space_grants WHERE space_id = $1', [id]);
    return rows.map((g) => ({ subjectType: g.subject_type, subjectId: g.subject_id, role: g.role }));
  }

  // ---- spaces made from events (idempotent: the unique indexes decide what exists) ----

  private async ensure(
    kind: SpaceKind,
    name: string,
    extra: { ownerId?: string; teamId?: string },
    grants: Array<[Grant['subjectType'], string, Role]>,
  ) {
    const insert = (spaceName: string) =>
      this.db.tx(async (c) => {
        const { rows } = await c.query<SpaceRow>(
          `INSERT INTO spaces (name, kind, owner_id, team_id, personal_for) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING *`,
          [
            spaceName,
            kind,
            extra.ownerId ?? null,
            extra.teamId ?? null,
            kind === 'personal' ? (extra.ownerId ?? null) : null,
          ],
        );
        if (!rows[0]) return null;
        for (const [type, id, role] of grants) {
          await c.query(
            'INSERT INTO space_grants (space_id, subject_type, subject_id, role) VALUES ($1, $2, $3, $4)',
            [rows[0].id, type, id, role],
          );
        }
        await this.announce(c, rows[0], 'system');
        await this.settings.audit(c, 'space.created', 'system', {
          spaceId: rows[0].id,
          subject: spaceUrn(this.cfg.org, rows[0].id),
          detail: { name, kind },
        });
        return rows[0];
      });
    let created = await insert(name);
    let existing = created ?? (await this.findSystemSpace(kind, extra));
    // Not the space we look for: another space already has this name. Keep both, tell them apart.
    if (!existing) {
      created = await insert(`${name} (${extra.teamId ?? extra.ownerId ?? kind})`);
      existing = created ?? (await this.findSystemSpace(kind, extra));
    }
    // Tuples are written even when the row existed: a retry after a crash between commit and write repairs them.
    const tuples = grants.map(([t, id, r]) => grantTuple((existing as SpaceRow).id, t, id, r));
    if (extra.ownerId && kind === 'personal')
      tuples.push({ user: `user:${extra.ownerId}`, relation: 'owner', object: spaceObject(existing.id) });
    await this.rights.write(tuples);
    return existing;
  }

  private async findSystemSpace(
    kind: SpaceKind,
    extra: { ownerId?: string; teamId?: string },
  ): Promise<SpaceRow> {
    const { rows } = await this.db.query<SpaceRow>(
      kind === 'personal'
        ? 'SELECT * FROM spaces WHERE kind = $1 AND personal_for = $2'
        : kind === 'team'
          ? 'SELECT * FROM spaces WHERE kind = $1 AND team_id = $2'
          : 'SELECT * FROM spaces WHERE kind = $1 AND $2::text IS NULL',
      [kind, kind === 'personal' ? extra.ownerId : kind === 'team' ? extra.teamId : null],
    );
    return rows[0];
  }

  async ensureCompany(): Promise<SpaceRow> {
    const s = await this.settings.get();
    const level = s.defaultRights.companyEveryone;
    return this.ensure(
      'company',
      'Entreprise',
      {},
      level === 'none' ? [] : [['organization', this.cfg.org, level]],
    );
  }

  async ensureTeam(teamId: string, name: string): Promise<SpaceRow> {
    const s = await this.settings.get();
    const grants: Array<[Grant['subjectType'], string, Role]> = [];
    if (s.defaultRights.teamOwnerGroup !== 'none')
      grants.push(['team', teamId, s.defaultRights.teamOwnerGroup]);
    if (s.defaultRights.teamEveryone !== 'none')
      grants.push(['organization', this.cfg.org, s.defaultRights.teamEveryone]);
    return this.ensure('team', name, { teamId }, grants);
  }

  ensurePersonal(userId: string): Promise<SpaceRow> {
    return this.ensure('personal', 'Mes notes', { ownerId: userId }, []);
  }

  /** `urn:...:id:team:<id>` to the group id. */
  static teamIdOf(urn: string): string | null {
    const p = parseUrn(urn);
    return p && p.type === 'team' ? p.id : null;
  }
}
