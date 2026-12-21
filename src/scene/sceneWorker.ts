import type { JOBS, JobReply, JobRequest } from './scene.worker';

type Jobs = typeof JOBS;

/** Runs the jobs of scene.worker.ts in a thread of their own. */
export class SceneWorker {
  private readonly worker = new Worker(new URL('./scene.worker.ts', import.meta.url), { type: 'module' });
  private readonly open = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private next = 0;

  constructor() {
    this.worker.onmessage = (e: MessageEvent<JobReply>) => {
      const job = this.open.get(e.data.id);
      this.open.delete(e.data.id);
      if ('error' in e.data) job?.reject(new Error(e.data.error));
      else job?.resolve(e.data.result as never);
    };
    // The worker itself failed (its script did not load, say): nothing it was asked for will come.
    this.worker.onerror = (e) => {
      for (const job of this.open.values()) job.reject(new Error(e.message || 'scene worker failed'));
      this.open.clear();
    };
  }

  run<K extends keyof Jobs>(job: K, args: Parameters<Jobs[K]>): ReturnType<Jobs[K]> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.open.set(id, { resolve, reject });
      this.worker.postMessage({ id, job, args } satisfies JobRequest);
    }) as ReturnType<Jobs[K]>;
  }

  stop() {
    this.worker.terminate();
  }
}
