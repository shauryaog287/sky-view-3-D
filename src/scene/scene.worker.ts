import { cloudNoiseVolume } from './cloudNoise';
import { TerrainHeights } from './terrainHeights';

/** The scene's heavy sums, done off the page's own thread so that the picture keeps moving meanwhile. */
const terrain = new TerrainHeights();

export const JOBS = {
  heights: (...a: Parameters<TerrainHeights['heights']>) => terrain.heights(...a),
  cloudNoise: async (size: number, seed: number) => cloudNoiseVolume(size, seed),
};

export interface JobRequest {
  id: number;
  job: keyof typeof JOBS;
  args: unknown[];
}
export type JobReply = { id: number; result: ArrayBufferView<ArrayBuffer> } | { id: number; error: string };

declare const self: DedicatedWorkerGlobalScope;
self.onmessage = async (e: MessageEvent<JobRequest>) => {
  const { id, job, args } = e.data;
  try {
    const result = await (JOBS[job] as (...a: unknown[]) => Promise<ArrayBufferView<ArrayBuffer>>)(...args);
    self.postMessage({ id, result } satisfies JobReply, [result.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err) } satisfies JobReply);
  }
};
