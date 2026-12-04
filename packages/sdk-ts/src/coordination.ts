/**
 * Multi-agent coordination on top of the control plane: a durable task queue
 * (claim / complete / fail with visibility timeouts), durable agent inboxes
 * (at-least-once, acknowledged), and conflict-aware fan-out / fan-in.
 */
import { ValidationError, type AgentMessage, type ResourceClaim, type Task } from '@hennesey/core';
import type { HttpClient } from './http.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TaskInput {
  payload: unknown;
  /** Paths/globs this task will touch; overlapping write claims are serialized (or rejected). */
  resources?: ResourceClaim[];
  dependsOn?: string[];
  maxAttempts?: number;
  taskId?: string;
}

export class TaskQueue {
  constructor(
    private http: HttpClient,
    readonly name: string,
  ) {}

  /**
   * Add tasks to the queue (optionally with resources they will write).
   * @example
   * ```ts
   * await q.enqueue([{ payload: { file: 'a.ts' }, resources: [{ pattern: 'src/a.ts', mode: 'write' }] }]);
   * ```
   */
  async enqueue(tasks: TaskInput | TaskInput[], o: { groupId?: string; conflictMode?: 'serialize' | 'reject' } = {}): Promise<{ tasks: Task[]; serialized: Array<[string, string]> }> {
    const list = Array.isArray(tasks) ? tasks : [tasks];
    return this.http.request('POST', `/v1/queues/${encodeURIComponent(this.name)}/tasks`, {
      body: {
        group_id: o.groupId ?? null,
        conflict_mode: o.conflictMode ?? 'serialize',
        tasks: list.map((t) => ({ payload: t.payload, resources: t.resources ?? [], depends_on: t.dependsOn ?? [], max_attempts: t.maxAttempts, task_id: t.taskId })),
      },
    });
  }

  /**
   * Claim the next ready task, or null. Finish it within the visibility timeout or another agent may take it.
   * @example
   * ```ts
   * const task = await q.claim('worker-1');
   * ```
   */
  async claim(agentId: string, o: { visibilityTimeoutMs?: number } = {}): Promise<Task | null> {
    const r = await this.http.request<{ task: Task | null }>('POST', `/v1/queues/${encodeURIComponent(this.name)}/claim`, {
      body: { agent_id: agentId, visibility_timeout_ms: o.visibilityTimeoutMs ?? 30_000 },
    });
    return r.task;
  }

  /**
   * Complete a claimed task with its result.
   * @example
   * ```ts
   * await q.complete(task, { ok: true });
   * ```
   */
  async complete(task: Task, result?: unknown): Promise<Task> {
    return (await this.http.request<{ task: Task }>('POST', `/v1/tasks/${task.task_id}/complete`, { body: { agent_id: task.claimed_by, claim_token: task.claim_token, result } })).task;
  }

  /**
   * Fail a claimed task (it is retried, then dead-lettered).
   * @example
   * ```ts
   * await q.fail(task, 'timeout');
   * ```
   */
  async fail(task: Task, error: string, o: { retry?: boolean } = {}): Promise<Task> {
    return (
      await this.http.request<{ task: Task }>('POST', `/v1/tasks/${task.task_id}/fail`, { body: { agent_id: task.claimed_by, claim_token: task.claim_token, error, retry: o.retry ?? true } })
    ).task;
  }

  /**
   * Extend a long task's visibility timeout before it expires.
   * @example
   * ```ts
   * await q.extend(task);
   * ```
   */
  async extend(task: Task, visibilityTimeoutMs: number): Promise<Task> {
    return (
      await this.http.request<{ task: Task }>('POST', `/v1/tasks/${task.task_id}/extend`, {
        body: { agent_id: task.claimed_by, claim_token: task.claim_token, visibility_timeout_ms: visibilityTimeoutMs },
      })
    ).task;
  }

  /**
   * List tasks in the queue.
   * @example
   * ```ts
   * const tasks = await q.list();
   * ```
   */
  async list(f: { groupId?: string; state?: string } = {}): Promise<Task[]> {
    return (await this.http.request<{ tasks: Task[] }>('GET', '/v1/tasks', { query: { queue: this.name, group_id: f.groupId, state: f.state } })).tasks;
  }

  /**
   * Claim-process-complete loop helper. Returns how many tasks were processed.
   * @example
   * ```ts
   * await q.work('worker-1', async (t) => build(t.payload));
   * ```
   */
  async work(agentId: string, handler: (task: Task) => Promise<unknown>, o: { visibilityTimeoutMs?: number; maxTasks?: number; idleMs?: number; stopWhenEmpty?: boolean } = {}): Promise<number> {
    let done = 0;
    for (;;) {
      if (o.maxTasks && done >= o.maxTasks) return done;
      const task = await this.claim(agentId, o);
      if (!task) {
        if (o.stopWhenEmpty !== false) return done;
        await sleep(o.idleMs ?? 500);
        continue;
      }
      try {
        await this.complete(task, await handler(task));
      } catch (e) {
        await this.fail(task, (e as Error).message);
      }
      done++;
    }
  }
}

export class Inbox {
  constructor(
    private http: HttpClient,
    readonly agentId: string,
  ) {}

  /**
   * Send a message to another agent.
   * @example
   * ```ts
   * await inbox.send('reviewer', { pr: 42 });
   * ```
   */
  async send(to: string, body: unknown, o: { runId?: string } = {}): Promise<AgentMessage> {
    return (await this.http.request<{ message: AgentMessage }>('POST', '/v1/messages', { body: { to, from: this.agentId, body, run_id: o.runId ?? null } })).message;
  }

  /**
   * At-least-once delivery: ack each message after handling it, or it is redelivered after the visibility timeout.
   * @example
   * ```ts
   * const msgs = await inbox.receive({ visibilityTimeoutMs: 30_000 });
   * ```
   */
  async receive(o: { max?: number; visibilityTimeoutMs?: number } = {}): Promise<AgentMessage[]> {
    return (
      await this.http.request<{ messages: AgentMessage[] }>('POST', `/v1/agents/${encodeURIComponent(this.agentId)}/inbox/receive`, {
        body: { max: o.max ?? 10, visibility_timeout_ms: o.visibilityTimeoutMs ?? 30_000 },
      })
    ).messages;
  }

  /**
   * Acknowledge a message so it is not redelivered.
   * @example
   * ```ts
   * await inbox.ack(msgs[0]);
   * ```
   */
  async ack(message: AgentMessage | string): Promise<void> {
    const id = typeof message === 'string' ? message : message.message_id;
    await this.http.request('POST', `/v1/messages/${id}/ack`, { body: { agent_id: this.agentId } });
  }
}

/** Fan out tasks as one group. Overlapping write resources are serialized by default. */
export async function fanOut(queue: TaskQueue, items: TaskInput[], o: { groupId?: string; conflictMode?: 'serialize' | 'reject' } = {}) {
  if (items.length === 0) throw new ValidationError('fanOut needs at least one task');
  const groupId = o.groupId ?? `grp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const res = await queue.enqueue(items, { groupId, conflictMode: o.conflictMode });
  return { groupId, ...res };
}

/** Wait until every task in the group finished; returns results in enqueue order. Throws if any failed. */
export async function fanIn(queue: TaskQueue, groupId: string, o: { pollMs?: number; timeoutMs?: number } = {}): Promise<unknown[]> {
  const deadline = Date.now() + (o.timeoutMs ?? 300_000);
  for (;;) {
    const tasks = await queue.list({ groupId });
    const failed = tasks.filter((t) => t.state === 'failed' || t.state === 'dead');
    if (failed.length) throw new ValidationError(`${failed.length} task(s) in group ${groupId} failed: ${failed.map((t) => `${t.task_id}: ${t.error}`).join('; ')}`, { failed: failed.map((t) => t.task_id) });
    if (tasks.length && tasks.every((t) => t.state === 'completed')) return tasks.map((t) => t.result);
    if (Date.now() > deadline) throw new ValidationError(`fanIn timed out waiting for group ${groupId}`);
    await sleep(o.pollMs ?? 250);
  }
}
