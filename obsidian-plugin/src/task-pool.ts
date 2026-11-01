import type { JobState, StartJobRequest } from "./job-manager";
import { videoKey } from "./video-identity";

export interface TaskWorker {
  start(request: StartJobRequest): Promise<JobState>;
  cancel(id: string): Promise<JobState>;
  waitUntilSettled(): Promise<void>;
  shutdown(): Promise<void>;
}
interface PoolOptions {
  limit: number;
  persist(state: JobState): Promise<void>;
  createWorker(persist: (state: JobState) => Promise<void>): TaskWorker;
  control?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  initialStates?: JobState[];
}
const idle = (): JobState => ({ type: "status", request_id: "", status: "idle", stage: "idle", message: "准备就绪。", progress_percent: 0, elapsed_seconds: 0 });
const pending = (state: JobState) => state.status === "running" || state.status === "queued";
function storedVideoKey(state: JobState): string | undefined {
  try { return state.video_url ? videoKey(state.video_url) : undefined; }
  catch { return undefined; }
}

export class TaskPool {
  private states = new Map<string, JobState>();
  private workers = new Map<string, TaskWorker>();
  private queue: Array<{ request: StartJobRequest; worker: TaskWorker }> = [];
  private closing = false;
  private latestId = "";
  constructor(private options: PoolOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 4) throw new Error("CONCURRENCY_INVALID");
    for (const state of options.initialStates || []) if (state.request_id) { this.states.set(state.request_id, state); this.latestId = state.request_id; }
  }
  get latest(): JobState { return this.statusFor(this.latestId) || idle(); }
  list(): JobState[] { return [...this.states.values()].map(state => ({ ...state })); }
  statusFor(id: string): JobState | null { const state = this.states.get(id); return state ? { ...state } : null; }
  latestFor(url: string): JobState | null {
    const key = videoKey(url);
    return this.list().reverse().find(state => storedVideoKey(state) === key) || null;
  }
  active(url?: string): JobState | null {
    const key = url ? videoKey(url) : "";
    return this.list().find(state => pending(state) && (!key || storedVideoKey(state) === key)) || null;
  }
  private async save(state: JobState): Promise<void> {
    this.states.set(state.request_id, { ...state }); this.latestId = state.request_id;
    await this.options.persist({ ...state });
  }
  async start(request: StartJobRequest): Promise<JobState & { active_request_id?: string }> {
    if (this.closing) throw new Error("POOL_CLOSED");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.request_id)) throw new Error("REQUEST_ID_INVALID");
    const key = videoKey(request.url);
    const existing = this.statusFor(request.request_id);
    if (existing && (!existing.video_url || videoKey(existing.video_url) !== key)) throw new Error("REQUEST_ID_CONFLICT");
    if (existing) return existing;
    const settling = this.list().find(state => this.workers.has(state.request_id) && storedVideoKey(state) === key);
    if (settling && !pending(settling)) throw new Error("TASK_STOPPING: 该视频上次任务正在释放资源，请稍后再提交。");
    const active = this.active(request.url);
    if (active) return { ...active, type: "attached", active_request_id: active.request_id };
    const state: JobState = { type: "accepted", request_id: request.request_id, status: "queued", stage: "idle", message: "等待并行处理名额。", progress_percent: 0, elapsed_seconds: 0, video_title: request.video_title, video_url: request.url };
    const worker = this.options.createWorker(state => this.save(state));
    // Reserve identity before the first await so simultaneous starts cannot duplicate it.
    this.states.set(request.request_id, state);
    try { await this.save(state); }
    catch (error) { this.states.delete(request.request_id); throw error; }
    this.queue.push({ request, worker }); this.drain();
    return this.statusFor(request.request_id)!;
  }
  private drain(): void {
    while (!this.closing && this.workers.size < this.options.limit && this.queue.length) {
      const { request, worker } = this.queue.shift()!;
      this.workers.set(request.request_id, worker);
      void (async () => {
        try { await worker.start(request); await worker.waitUntilSettled(); }
        catch { await this.save({ ...this.statusFor(request.request_id)!, type: "error", status: "error", stage: "failed", code: "TASK_START_FAILED", message: "任务启动失败，可重新提交。", can_resume: true }); }
        finally { this.workers.delete(request.request_id); this.drain(); }
      })();
    }
  }
  async cancel(id: string): Promise<JobState> {
    const state = this.statusFor(id);
    if (!state) throw new Error("TASK_NOT_FOUND");
    const worker = this.workers.get(id);
    if (worker) return worker.cancel(id);
    if (state.status === "queued") {
      this.queue = this.queue.filter(item => item.request.request_id !== id);
      await this.save({ ...state, type: "cancelled", status: "cancelled", stage: "cancelled", message: "已取消排队。", can_resume: true });
    }
    return this.statusFor(id)!;
  }
  async markInterruptedOnLoad(): Promise<void> {
    for (const state of this.list()) if (pending(state)) await this.save({ ...state, type: "error", status: "error", stage: "failed", code: "TASK_INTERRUPTED", message: "插件曾退出，请打开原视频继续任务。", can_resume: true });
  }
  async shutdown(): Promise<void> {
    this.closing = true; this.queue = [];
    await Promise.all([...this.workers.values()].map(worker => worker.shutdown()));
    await Promise.all([...this.workers.values()].map(worker => worker.waitUntilSettled()));
    await this.markInterruptedOnLoad();
  }
  async handleRpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = String(payload.request_id || "");
    if (payload.type === "start_job") return this.start(payload as unknown as StartJobRequest);
    if (payload.type === "list_jobs") return { type: "jobs", jobs: this.list() };
    if (payload.type === "cancel_job") return this.cancel(id);
    if (payload.type === "clear_job") {
      const state = this.statusFor(id);
      if (state && pending(state)) throw new Error("ACTIVE_JOB_RUNNING: 请先停止该任务。");
      // Keep durable history; clearing a popup must not erase other tasks.
      return idle();
    }
    if (this.options.control) return this.options.control(payload);
    throw new Error("RPC_UNSUPPORTED");
  }
}
