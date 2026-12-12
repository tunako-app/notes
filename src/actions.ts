import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type AuthUser, Db, parseUrn, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { type Detected, detectActions, stampTaskUrn } from './analysis';
import { Content } from './content';
import { Pages } from './pages';
import { Peers } from './peers';
import { pageUrn } from './urns';

interface TaskInfo {
  id?: string;
  urn?: string;
  status?: string;
  dueOn?: string | null;
  assigneeId?: string | null;
}

interface LinkedTask {
  task_urn: string;
  status: string;
  due_on: string | null;
  assignee_id: string | null;
}

/** The panel "Actions détectées": found without any AI, sent to Tasks only when somebody validates. */
@Injectable()
export class Actions {
  constructor(
    private readonly db: Db,
    private readonly pages: Pages,
    private readonly content: Content,
    private readonly peers: Peers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private async items(
    pageId: string,
    markdown: string,
    participants: Array<{ userId?: string | null; name: string }>,
    startsAt?: string | null,
  ) {
    const detected = detectActions(
      markdown,
      participants.map((p) => p.name),
      startsAt ? new Date(startsAt) : new Date(),
    );
    const ignored = new Set(
      (
        await this.db.query<{ action_id: string }>(
          "SELECT action_id FROM page_actions WHERE page_id = $1 AND status = 'ignored'",
          [pageId],
        )
      ).rows.map((r) => r.action_id),
    );
    const tasks = new Map(
      (
        await this.db.query<LinkedTask>(
          'SELECT task_urn, status, due_on, assignee_id FROM linked_tasks WHERE task_urn = ANY($1)',
          [detected.flatMap((d) => (d.taskUrn ? [d.taskUrn] : []))],
        )
      ).rows.map((t) => [t.task_urn, t]),
    );
    return detected.map((d) => this.item(d, ignored, tasks, participants));
  }

  private item(
    d: Detected,
    ignored: Set<string>,
    tasks: Map<string, LinkedTask>,
    participants: Array<{ userId?: string | null; name: string }>,
  ) {
    const task = d.taskUrn ? tasks.get(d.taskUrn) : undefined;
    return {
      id: d.id,
      text: d.text,
      line: d.line,
      status: d.taskUrn ? 'sent' : ignored.has(d.id) ? 'ignored' : 'proposed',
      suggestedAssigneeId: participants.find((p) => p.name === d.assigneeName)?.userId ?? null,
      suggestedDueOn: d.dueOn ?? null,
      taskUrn: d.taskUrn ?? null,
      taskStatus: (task?.status ?? (d.taskUrn ? 'todo' : null)) as
        | 'todo'
        | 'in_progress'
        | 'blocked'
        | 'done'
        | null,
      taskDueOn: task?.due_on ?? null,
      taskAssigneeId: task?.assignee_id ?? null,
    };
  }

  async list(u: AuthUser, pageId: string) {
    const { page } = await this.pages.load(u, pageId);
    return this.items(pageId, page.markdown, page.meeting?.participants ?? [], page.meeting?.startsAt);
  }

  async send(
    u: AuthUser,
    pageId: string,
    actionId: string,
    body: { title?: string; assigneeId?: string; dueOn?: string; projectUrn?: string },
    token: string,
  ) {
    const { page } = await this.pages.load(u, pageId, 'edit');
    if (!this.peers.enabled('tasks')) throw new ConflictException('Tasks is not enabled');
    const all = await this.items(
      pageId,
      page.markdown,
      page.meeting?.participants ?? [],
      page.meeting?.startsAt,
    );
    const found = all.find((a) => a.id === actionId);
    if (!found) throw new NotFoundException('unknown action');
    if (found.status === 'sent') return found;

    let projectId: string | undefined;
    const projectUrn =
      body.projectUrn ??
      (
        await this.db.query<{ urn: string }>(
          "SELECT urn FROM page_relations WHERE page_id = $1 AND rel = 'project' LIMIT 1",
          [pageId],
        )
      ).rows[0]?.urn;
    if (projectUrn) {
      const p = parseUrn(projectUrn);
      if (p?.app !== 'tasks' || p.type !== 'project')
        throw new BadRequestException('projectUrn is not a Tasks project');
      projectId = p.id;
    }
    const res = await this.peers.call<TaskInfo>('tasks', token, 'POST', '/api/tasks', {
      title: (body.title ?? found.text).slice(0, 300),
      ...((body.assigneeId ?? found.suggestedAssigneeId)
        ? { assigneeId: body.assigneeId ?? found.suggestedAssigneeId }
        : {}),
      ...((body.dueOn ?? found.suggestedDueOn) ? { dueOn: body.dueOn ?? found.suggestedDueOn } : {}),
      ...(projectId ? { projectId } : {}),
      source: { app: 'notes', urn: pageUrn(this.cfg.org, pageId), label: page.title },
      // The action id is the same for the same line: a retry makes one task.
      externalKey: actionId,
    });
    if (!res) throw new ConflictException('Tasks is not reachable');
    if (res.status === 403) throw new ForbiddenException('Tasks refused: you may not create this task');
    if ((res.status !== 200 && res.status !== 201) || !res.body?.urn)
      throw new BadRequestException(`Tasks answered ${res.status}`);
    const task = res.body;
    await this.db.query(
      `INSERT INTO linked_tasks (task_urn, title, status, due_on, assignee_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (task_urn) DO UPDATE SET status = EXCLUDED.status, due_on = EXCLUDED.due_on, assignee_id = EXCLUDED.assignee_id, updated_at = now()`,
      [
        task.urn,
        body.title ?? found.text,
        task.status ?? 'todo',
        task.dueOn ?? null,
        task.assigneeId ?? null,
      ],
    );
    // The task URN goes on the line: from now on the checkbox and the task are one.
    const fresh = await this.db.query<{ markdown: string }>('SELECT markdown FROM pages WHERE id = $1', [
      pageId,
    ]);
    const line =
      detectActions(fresh.rows[0].markdown, [], new Date()).find((d) => d.id === actionId)?.line ??
      found.line;
    await this.content.write({
      pageId,
      markdown: stampTaskUrn(fresh.rows[0].markdown, line, task.urn as string),
      editorId: u.id,
      token,
    });
    const after = await this.items(
      pageId,
      (await this.pages.load(u, pageId)).page.markdown,
      page.meeting?.participants ?? [],
      page.meeting?.startsAt,
    );
    return (
      after.find((a) => a.id === actionId) ?? {
        ...found,
        status: 'sent' as const,
        taskUrn: task.urn as string,
      }
    );
  }

  async ignore(u: AuthUser, pageId: string, actionId: string) {
    const { page } = await this.pages.load(u, pageId, 'edit');
    const all = await this.items(
      pageId,
      page.markdown,
      page.meeting?.participants ?? [],
      page.meeting?.startsAt,
    );
    const found = all.find((a) => a.id === actionId);
    if (!found) throw new NotFoundException('unknown action');
    if (found.status === 'sent') return found;
    await this.db.query(
      "INSERT INTO page_actions (page_id, action_id, status) VALUES ($1, $2, 'ignored') ON CONFLICT DO NOTHING",
      [pageId, actionId],
    );
    return { ...found, status: 'ignored' as const };
  }
}
