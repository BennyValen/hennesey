import {
  locksConflict,
  newId,
  NotFound,
  TaskLost,
  ValidationError,
  type AgentMessage,
  type ResourceClaim,
  type Task,
  type TaskState,
} from '@hennesey/core';
import type { Ctx } from '../context.js';
import { fromJson, json, toIso, toIsoOrNull } from '../db.js';

function rowToTask(r: Record<string, unknown>): Task {
  return {
    task_id: r.task_id as string,
    queue: r.queue as string,
    group_id: (r.group_id as string) ?? null,
    payload: fromJson(r.payload),
    state: r.state as TaskState,
    claimed_by: (r.claimed_by as string) ?? null,
    claim_token: Number(r.claim_token),
    visible_at: toIso(r.visible_at),
    attempts: Number(r.attempts),
    max_attempts: Number(r.max_attempts),
    resources: fromJson<ResourceClaim[]>(r.resources) ?? [],
    depends_on: fromJson<string[]>(r.depends_on) ?? [],
    result: fromJson(r.result) ?? null,
    error: (r.error as string) ?? null,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

interface TaskInput {
  task_id?: string;
  payload?: unknown;
  resources?: ResourceClaim[];
  depends_on?: string[];
  max_attempts?: number;
}

/**
 * Enqueue one or more tasks (fan-out). Conflict-aware: tasks in the same batch whose
 * declared write resources overlap are serialized (default) or rejected.
 */
export async function enqueue(ctx: Ctx, queue: string, body: Record<string, unknown>): Promise<{ tasks: Task[]; serialized: Array<[string, string]> }> {
  const inputs = (body.tasks as TaskInput[]) ?? [];
  if (!Array.isArray(inputs) || inputs.length === 0) throw new ValidationError('tasks must be a non-empty array');
  if (inputs.length > 500) throw new ValidationError('At most 500 tasks per call');
  const mode = (body.conflict_mode as string) ?? 'serialize';
  if (mode !== 'serialize' && mode !== 'reject') throw new ValidationError('conflict_mode must be serialize or reject');
  const groupId = (body.group_id as string) || null;
  const ids = inputs.map((t) => t.task_id ?? newId('tsk'));
  const deps = inputs.map((t) => [...(t.depends_on ?? [])]);
  const serialized: Array<[string, string]> = [];
  for (let i = 0; i < inputs.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = inputs[i].resources ?? [];
      const b = inputs[j].resources ?? [];
      const clash = a.some((ra) => b.some((rb) => locksConflict(ra, rb)));
      if (!clash) continue;
      if (mode === 'reject') {
        throw new ValidationError(`Tasks ${j} and ${i} declare overlapping resources and would conflict`, { first: j, second: i });
      }
      if (!deps[i].includes(ids[j])) deps[i].push(ids[j]);
      serialized.push([ids[j], ids[i]]);
    }
  }
  const base = ctx.now();
  const tasks = await ctx.db.tx(async (q) => {
    const out: Task[] = [];
    for (let i = 0; i < inputs.length; i++) {
      // Strictly increasing creation times keep FIFO claim order and fan-in result order deterministic.
      const created = new Date(base + i).toISOString();
      const rows = await q.query(
        `insert into hennesey.tasks (task_id, project_id, queue, group_id, payload, state, visible_at, max_attempts, resources, depends_on, created_at, updated_at)
         values ($1, $2, $3, $4, $5::jsonb, 'queued', $6::timestamptz, $7, $8::jsonb, $9::jsonb, $10::timestamptz, $10::timestamptz) returning *`,
        [ids[i], ctx.projectId, queue, groupId, json(inputs[i].payload ?? null), new Date(base).toISOString(), inputs[i].max_attempts ?? 3, json(inputs[i].resources ?? []), json(deps[i]), created],
      );
      out.push(rowToTask(rows[0]));
    }
    return out;
  });
  return { tasks, serialized };
}

/** Claim the oldest ready task. Visibility timeout: if not completed in time, another agent may claim it. */
export async function claimTask(ctx: Ctx, queue: string, body: Record<string, unknown>): Promise<Task | null> {
  const agent = body.agent_id as string;
  if (!agent) throw new ValidationError('agent_id is required');
  const vt = Number(body.visibility_timeout_ms ?? 30_000);
  if (!Number.isFinite(vt) || vt < 100) throw new ValidationError('visibility_timeout_ms must be >= 100');
  return ctx.db.tx(async (q) => {
    const now = ctx.nowIso();
    const candidates = (
      await q.query(
        `select * from hennesey.tasks where project_id = $1 and queue = $2
           and (state = 'queued' or state = 'claimed') and visible_at <= $3::timestamptz
         order by created_at, task_id limit 50 for update skip locked`,
        [ctx.projectId, queue, now],
      )
    ).map(rowToTask);
    for (const t of candidates) {
      if (t.state === 'claimed' && t.attempts >= t.max_attempts) {
        await q.query(`update hennesey.tasks set state = 'dead', error = $3, updated_at = $4::timestamptz where project_id = $1 and task_id = $2`, [
          ctx.projectId,
          t.task_id,
          `Visibility timeout expired after ${t.attempts} attempt(s)`,
          now,
        ]);
        continue;
      }
      if (t.depends_on.length) {
        const deps = await q.query<{ state: string }>(`select state from hennesey.tasks where project_id = $1 and task_id = any($2::text[])`, [
          ctx.projectId,
          t.depends_on,
        ]);
        if (deps.some((d) => d.state === 'failed' || d.state === 'dead')) {
          await q.query(`update hennesey.tasks set state = 'dead', error = 'A dependency failed', updated_at = $3::timestamptz where project_id = $1 and task_id = $2`, [
            ctx.projectId,
            t.task_id,
            now,
          ]);
          continue;
        }
        if (deps.length < t.depends_on.length || deps.some((d) => d.state !== 'completed')) continue;
      }
      const rows = await q.query(
        `update hennesey.tasks set state = 'claimed', claimed_by = $3, claim_token = claim_token + 1, attempts = attempts + 1,
           visible_at = $4::timestamptz, updated_at = $5::timestamptz
         where project_id = $1 and task_id = $2 returning *`,
        [ctx.projectId, t.task_id, agent, new Date(ctx.now() + vt).toISOString(), now],
      );
      return rowToTask(rows[0]);
    }
    return null;
  });
}

async function ownedTask(ctx: Ctx, q: { query: Ctx['db']['query'] }, id: string, body: Record<string, unknown>): Promise<Task> {
  const rows = await q.query(`select * from hennesey.tasks where project_id = $1 and task_id = $2 for update`, [ctx.projectId, id]);
  if (!rows[0]) throw new NotFound(`Task ${id} not found`);
  const t = rowToTask(rows[0]);
  if (t.state !== 'claimed' || t.claimed_by !== body.agent_id || t.claim_token !== Number(body.claim_token)) {
    throw new TaskLost(`Task ${id} is no longer owned by ${String(body.agent_id)} (state ${t.state}, claimed by ${t.claimed_by})`, {
      task_id: id,
      state: t.state,
      claimed_by: t.claimed_by,
    });
  }
  return t;
}

export async function completeTask(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<Task> {
  return ctx.db.tx(async (q) => {
    await ownedTask(ctx, q, id, body);
    const rows = await q.query(
      `update hennesey.tasks set state = 'completed', result = $3::jsonb, updated_at = $4::timestamptz where project_id = $1 and task_id = $2 returning *`,
      [ctx.projectId, id, json(body.result ?? null), ctx.nowIso()],
    );
    return rowToTask(rows[0]);
  });
}

export async function failTask(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<Task> {
  return ctx.db.tx(async (q) => {
    const t = await ownedTask(ctx, q, id, body);
    const retry = body.retry !== false && t.attempts < t.max_attempts;
    const rows = await q.query(
      `update hennesey.tasks set state = $3, error = $4, claimed_by = case when $3 = 'queued' then null else claimed_by end,
         visible_at = $5::timestamptz, updated_at = $5::timestamptz
       where project_id = $1 and task_id = $2 returning *`,
      [ctx.projectId, id, retry ? 'queued' : 'failed', String(body.error ?? 'failed'), ctx.nowIso()],
    );
    return rowToTask(rows[0]);
  });
}

export async function extendTask(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<Task> {
  const vt = Number(body.visibility_timeout_ms ?? 30_000);
  return ctx.db.tx(async (q) => {
    await ownedTask(ctx, q, id, body);
    const rows = await q.query(`update hennesey.tasks set visible_at = $3::timestamptz, updated_at = $4::timestamptz where project_id = $1 and task_id = $2 returning *`, [
      ctx.projectId,
      id,
      new Date(ctx.now() + vt).toISOString(),
      ctx.nowIso(),
    ]);
    return rowToTask(rows[0]);
  });
}

export async function listTasks(ctx: Ctx, f: { queue?: string; group_id?: string; state?: string }): Promise<Task[]> {
  const params: unknown[] = [ctx.projectId];
  let where = 'project_id = $1';
  for (const k of ['queue', 'group_id', 'state'] as const) {
    if (f[k]) {
      params.push(f[k]);
      where += ` and ${k} = $${params.length}`;
    }
  }
  const rows = await ctx.db.query(`select * from hennesey.tasks where ${where} order by created_at, task_id limit 1000`, params);
  return rows.map(rowToTask);
}

export async function getTask(ctx: Ctx, id: string): Promise<Task> {
  const rows = await ctx.db.query(`select * from hennesey.tasks where project_id = $1 and task_id = $2`, [ctx.projectId, id]);
  if (!rows[0]) throw new NotFound(`Task ${id} not found`);
  return rowToTask(rows[0]);
}

// ------------------------------------------------------------ agent-to-agent messages (at-least-once)

function rowToMessage(r: Record<string, unknown>): AgentMessage {
  return {
    message_id: r.message_id as string,
    to_agent: r.to_agent as string,
    from_agent: r.from_agent as string,
    run_id: (r.run_id as string) ?? null,
    body: fromJson(r.body),
    state: r.state as AgentMessage['state'],
    delivery_count: Number(r.delivery_count),
    visible_at: toIso(r.visible_at),
    created_at: toIso(r.created_at),
    acked_at: toIsoOrNull(r.acked_at),
  };
}

export async function sendMessage(ctx: Ctx, body: Record<string, unknown>): Promise<AgentMessage> {
  const to = body.to as string;
  const from = body.from as string;
  if (!to || !from) throw new ValidationError('to and from are required');
  const now = ctx.nowIso();
  const rows = await ctx.db.query(
    `insert into hennesey.messages (message_id, project_id, to_agent, from_agent, run_id, body, state, visible_at, created_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7::timestamptz, $7::timestamptz) returning *`,
    [newId('msg'), ctx.projectId, to, from, (body.run_id as string) ?? null, json(body.body ?? null), now],
  );
  return rowToMessage(rows[0]);
}

/** Deliver up to `max` messages. Unacknowledged messages are redelivered after the visibility timeout. */
export async function receiveMessages(ctx: Ctx, agent: string, body: Record<string, unknown>): Promise<AgentMessage[]> {
  const max = Math.min(Math.max(Number(body.max ?? 10), 1), 100);
  const vt = Math.max(Number(body.visibility_timeout_ms ?? 30_000), 100);
  return ctx.db.tx(async (q) => {
    const now = ctx.nowIso();
    const rows = await q.query(
      `select message_id from hennesey.messages where project_id = $1 and to_agent = $2 and state in ('pending','delivered')
         and visible_at <= $3::timestamptz order by created_at, message_id limit $4 for update skip locked`,
      [ctx.projectId, agent, now, max],
    );
    const out: AgentMessage[] = [];
    for (const r of rows) {
      const upd = await q.query(
        `update hennesey.messages set state = 'delivered', delivery_count = delivery_count + 1, visible_at = $3::timestamptz
         where project_id = $1 and message_id = $2 returning *`,
        [ctx.projectId, r.message_id, new Date(ctx.now() + vt).toISOString()],
      );
      out.push(rowToMessage(upd[0]));
    }
    return out;
  });
}

export async function ackMessage(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<AgentMessage> {
  const rows = await ctx.db.query(`select * from hennesey.messages where project_id = $1 and message_id = $2`, [ctx.projectId, id]);
  if (!rows[0]) throw new NotFound(`Message ${id} not found`);
  const m = rowToMessage(rows[0]);
  if (body.agent_id && m.to_agent !== body.agent_id) throw new ValidationError(`Message ${id} is addressed to ${m.to_agent}`);
  if (m.state === 'acked') return m;
  const upd = await ctx.db.query(`update hennesey.messages set state = 'acked', acked_at = $3::timestamptz where project_id = $1 and message_id = $2 returning *`, [
    ctx.projectId,
    id,
    ctx.nowIso(),
  ]);
  return rowToMessage(upd[0]);
}
