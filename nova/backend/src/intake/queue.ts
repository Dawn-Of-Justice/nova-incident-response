// The in-process worker for the persistent job queue (brief B1). Jobs live in SQLite (the
// `jobs` table), so a restart or a failed call to Discord, Prometheus or Gemini Enterprise does
// not lose them. The worker claims due jobs, runs each handler, and on failure reschedules it
// with exponential backoff; after the last attempt it calls the handler's `giveUp` and stops.
//
// Knows nothing about Discord or the agent: the handlers come from pipeline.ts. Handlers must be
// safe to run again, because a job can run more than once (a retry, or a restart mid-job).

import type { IncidentStore, Job, JobKind } from "./store.ts";

export interface JobHandler {
  run(job: Job): Promise<void>;
  /** Total tries, the first included. */
  maxAttempts: number;
  /** Called once after the last failed attempt, with that attempt's error. */
  giveUp?(job: Job, err: unknown): Promise<void>;
}

export interface JobWorkerOptions {
  store: IncidentStore;
  handlers: Record<JobKind, JobHandler>;
  log: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
  /** Wait before the retry that follows failed attempt number `attempts`. */
  backoffMs?: (attempts: number) => number;
  /** How often the timer looks for due jobs (retries that have come due, mostly). */
  pollMs?: number;
}

export interface JobWorker {
  /** Queues a job to run now (no-op if one of this kind is already active for the incident). */
  enqueue(incidentId: number, kind: JobKind): void;
  /** Runs everything that is due, and what that makes due, then resolves. Never rejects. */
  tick(): Promise<void>;
  /** At startup: puts jobs a dead process left running back in the queue. Call before start(). */
  recover(): number;
  /** Starts the timer (and runs due jobs now). */
  start(): void;
  stop(): void;
}

/** 5 s, 15 s, 45 s, 2 min 15 s, ... capped at 5 minutes. */
export const defaultBackoff = (attempts: number): number => Math.min(5_000 * 3 ** (attempts - 1), 300_000);

export function createJobWorker(options: JobWorkerOptions): JobWorker {
  const { store, handlers, log } = options;
  const now = options.now ?? (() => new Date());
  const backoff = options.backoffMs ?? defaultBackoff;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inflight: Promise<void> | null = null;

  async function runJob(job: Job): Promise<void> {
    const handler = handlers[job.kind];
    try {
      await handler.run(job);
      store.markJobDone(job.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (job.attempts >= handler.maxAttempts) {
        log("job failed, giving up", { jobId: job.id, incidentId: job.incidentId, kind: job.kind, attempts: job.attempts, error: reason });
        try {
          await handler.giveUp?.(job, err);
        } catch (giveUpErr) {
          log("job give-up step failed", {
            jobId: job.id,
            incidentId: job.incidentId,
            kind: job.kind,
            error: giveUpErr instanceof Error ? giveUpErr.message : String(giveUpErr),
          });
        }
        store.failJob(job.id, reason);
      } else {
        const delay = backoff(job.attempts);
        store.rescheduleJob(job.id, new Date(now().getTime() + delay).toISOString(), reason);
        log("job failed, will retry", {
          jobId: job.id,
          incidentId: job.incidentId,
          kind: job.kind,
          attempt: job.attempts,
          of: handler.maxAttempts,
          retryInMs: delay,
          error: reason,
        });
      }
    }
  }

  async function loop(): Promise<void> {
    for (;;) {
      const claimed = store.claimDueJobs(now().toISOString());
      if (claimed.length === 0) return;
      await Promise.all(
        claimed.map((job) =>
          runJob(job).catch((err) => log("job bookkeeping failed", { jobId: job.id, error: err instanceof Error ? err.message : String(err) })),
        ),
      );
    }
  }

  function tick(): Promise<void> {
    if (inflight) return inflight;
    const p: Promise<void> = loop()
      .catch((err) => log("job worker failed", { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        if (inflight === p) inflight = null;
      });
    inflight = p;
    return p;
  }

  return {
    enqueue(incidentId, kind) {
      store.enqueueJob(incidentId, kind, new Date(0).toISOString());
    },
    tick,
    recover() {
      const n = store.recoverRunningJobs(now().toISOString());
      if (n > 0) log("resuming jobs that were running when the process stopped", { jobs: n });
      return n;
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), options.pollMs ?? 2_000);
      timer.unref();
      void tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
