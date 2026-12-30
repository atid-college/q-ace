import { randomUUID } from 'node:crypto';

export type JobKind = 'run' | 'compile' | 'heal';
export type JobStatus = 'running' | 'passed' | 'failed' | 'error' | 'cancelled';

export interface JobEvent {
  type: 'output' | 'status';
  data: string;
}

export interface Job {
  id: string;
  kind: JobKind;
  title: string;
  startedAt: string;
  status: JobStatus;
  events: JobEvent[];
  listeners: Set<(e: JobEvent) => void>;
  cancel?: () => void;
}

/** Keeps the jobs started from the UI. Only one runs at a time: they share the browser, the lock file and the generated files. */
export class Jobs {
  private jobs = new Map<string, Job>();
  private order: string[] = [];

  get running(): Job | undefined {
    return [...this.jobs.values()].find((j) => j.status === 'running');
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Array<Pick<Job, 'id' | 'kind' | 'title' | 'startedAt' | 'status'>> {
    return this.order.map((id) => this.jobs.get(id)!).reverse().map(({ id, kind, title, startedAt, status }) => ({ id, kind, title, startedAt, status }));
  }

  start(kind: JobKind, title: string, work: (out: (text: string) => void, job: Job) => Promise<JobStatus>): Job {
    const job: Job = { id: randomUUID(), kind, title, startedAt: new Date().toISOString(), status: 'running', events: [], listeners: new Set() };
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    while (this.order.length > 20) this.jobs.delete(this.order.shift()!);
    const emit = (e: JobEvent) => {
      job.events.push(e);
      if (job.events.length > 5000) job.events.splice(0, 1000);
      for (const l of job.listeners) l(e);
    };
    void work((text) => emit({ type: 'output', data: text }), job)
      .catch((e: Error) => {
        emit({ type: 'output', data: `${e.message}\n` });
        return 'error' as JobStatus;
      })
      .then((status) => {
        job.status = job.status === 'cancelled' ? 'cancelled' : status;
        emit({ type: 'status', data: job.status });
      });
    return job;
  }
}
