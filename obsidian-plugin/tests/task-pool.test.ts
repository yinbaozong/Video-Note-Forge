import assert from "node:assert/strict";
import test from "node:test";
import { TaskPool, type TaskWorker } from "../src/task-pool";
import type { JobState, StartJobRequest } from "../src/job-manager";
import { PluginHttpServer } from "../src/http-server";

const request = (id: string, video = id): StartJobRequest => ({ type: "start_job", request_id: id, url: `https://www.youtube.com/watch?v=${video}` });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function harness() {
  const started: string[] = [], stopped: string[] = [];
  const finish = new Map<string, () => void>();
  const persisted: JobState[] = [];
  const pool = new TaskPool({ limit: 2, persist: async state => { persisted.push(state); }, createWorker: persist => {
    let state: JobState;
    let resolve!: () => void;
    const settled = new Promise<void>(done => { resolve = done; });
    const worker: TaskWorker = {
      start: async req => { started.push(req.request_id); state = { type: "accepted", message: "运行中", request_id: req.request_id, video_url: req.url, status: "running", stage: "materials", elapsed_seconds: 0, progress_percent: 12 }; await persist(state);
        finish.set(req.request_id, () => { state = { ...state, status: "ok", stage: "complete" }; void persist(state).then(resolve); }); return state; },
      waitUntilSettled: () => settled,
      cancel: async id => { stopped.push(id); state = { ...state, status: "cancelled" }; await persist(state); resolve(); return state; },
      shutdown: async () => { resolve(); },
    };
    return worker;
  }});
  return { pool, started, stopped, finish, persisted };
}

test("two tasks overlap; a third waits and starts when a worker actually settles", async () => {
  const h = harness();
  await Promise.all([h.pool.start(request("a")), h.pool.start(request("b")), h.pool.start(request("c"))]);
  await tick();
  assert.deepEqual(h.started, ["a", "b"]);
  assert.equal(h.pool.statusFor("c")?.status, "queued");
  h.finish.get("a")!(); await tick();
  assert.deepEqual(h.started, ["a", "b", "c"]);
  assert.equal(h.pool.statusFor("b")?.status, "running");
  await h.pool.shutdown();
});
test("same video deduplicates across URLs, request ids cannot be reused for another video", async () => {
  const h = harness();
  await h.pool.start(request("a", "same"));
  const attached = await h.pool.start({ ...request("b", "same"), url: "https://youtu.be/same?t=3" });
  assert.equal(attached.active_request_id, "a");
  await assert.rejects(h.pool.start(request("a", "different")), /REQUEST_ID_CONFLICT/);
  assert.equal(h.started.length, 1);
  await h.pool.shutdown();
});
test("cancelling one queued or running task leaves the others intact", async () => {
  const h = harness();
  for (const id of ["a", "b", "c"]) await h.pool.start(request(id));
  await h.pool.cancel("c"); await h.pool.cancel("a"); await tick();
  assert.equal(h.pool.statusFor("c")?.status, "cancelled");
  assert.equal(h.pool.statusFor("b")?.status, "running");
  assert.deepEqual(h.stopped, ["a"]);
  assert.deepEqual(h.started, ["a", "b"]);
  await h.pool.shutdown();
});
test("restored running and queued tasks become resumable without persisted credentials", async () => {
  const h = harness();
  const old = { type: "accepted", request_id: "old", status: "running", stage: "writing", video_url: request("old").url, elapsed_seconds: 1, progress_percent: 76 } as JobState;
  const pool = new TaskPool({ limit: 2, initialStates: [old], createWorker: () => { throw Error("must not run"); }, persist: async state => { h.persisted.push(state); } });
  await pool.markInterruptedOnLoad();
  assert.equal(pool.statusFor("old")?.can_resume, true);
  assert.equal(pool.statusFor("old")?.status, "error");
  const legacy = new TaskPool({ limit: 2, initialStates: [{ ...old, status: "error", video_url: "https://b23.tv/old-short-link" }], createWorker: () => { throw Error("must not run"); }, persist: async () => {} });
  assert.equal(legacy.latestFor(request("other").url), null);
  assert.equal(legacy.active(request("other").url), null);
});

test("real HTTP requests scope active/latest to a video and cancellation to a task", async () => {
  const h = harness();
  const server = new PluginHttpServer(h.pool, { port: 0 });
  await server.start();
  const headers = { "X-YouTube-Reader-Client": "test-extension@4.2.0", "Content-Type": "application/json" };
  const rpc = async (payload: object) => (await fetch(`${server.baseUrl}/rpc`, { method: "POST", headers, body: JSON.stringify(payload) })).json();
  const get = async (endpoint: string) => (await fetch(server.baseUrl + endpoint, { headers })).json();
  try {
    await Promise.all([rpc(request("a")), rpc(request("b"))]);
    assert.equal((await get(`/active?url=${encodeURIComponent(request("b").url)}`)).request_id, "b");
    assert.equal((await get(`/latest?url=${encodeURIComponent(request("new").url)}`)).status, "idle");
    await rpc({ type: "cancel_job", request_id: "a" });
    assert.equal((await get("/status?request_id=b")).status, "running");
    assert.equal((await get("/jobs")).jobs.length, 2);
  } finally { await h.pool.shutdown(); await server.stop(); }
});
