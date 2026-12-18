import { describe, expect, it } from "vitest";
import { FairProjectScheduler } from "../../src/multiproject/fair-scheduler.js";

describe("F15 fair per-project admission (TDD)", () => {
  it("rejects unbounded operator scheduling limits before requests are accepted", () => {
    const invalid = [
      { globalConcurrency: 4096 },
      { perProjectConcurrency: 200, globalConcurrency: 200 },
      { maxQueuedPerProject: 1_000_000 },
      { maxQueuedBytes: 2 ** 36 },
      { queueTimeoutMs: 86_400_000 },
    ];
    invalid.forEach((options) => {
      expect(() => new FairProjectScheduler(options)).toThrow(/limit|cap/i);
    });
  });

  it("schedules the other project before replaying one project backlog", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 1, perProjectConcurrency: 1,
      maxQueuedPerProject: 3, maxQueuedBytes: 4096, queueTimeoutMs: 1000,
    });
    const releaseFirst = await scheduler.acquire("project-a", 8);
    const order: string[] = [];
    const a2 = scheduler.acquire("project-a", 8).then((release) => { order.push("a2"); return release; });
    const b1 = scheduler.acquire("project-b", 8).then((release) => { order.push("b1"); return release; });
    const a3 = scheduler.acquire("project-a", 8).then((release) => { order.push("a3"); return release; });
    expect(scheduler.snapshot().active).toBe(1);
    expect(scheduler.snapshot().queued).toBe(3);
    releaseFirst();
    const releaseB = await b1;
    expect(order).toEqual(["b1"]);
    releaseB();
    const releaseA2 = await a2;
    expect(order).toEqual(["b1", "a2"]);
    releaseA2();
    (await a3)();
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });

  it("admits more completed requests than the former per-project and global quotas", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 3, perProjectConcurrency: 2, maxQueuedPerProject: 5,
    });
    // Sequential releases never consume queue capacity. Completed work must
    // not prevent the next authorized call, even within the same window.
    for (let index = 0; index < 11_000; index++) {
      (await scheduler.acquire(index < 2_000 ? "project-a" : "project-" + (index % 10)))();
    }
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0, accepted: 11_000, rejected: 0 });
  });

  it("reserves queue bytes for a second authorized project when the first floods its backlog", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 1, perProjectConcurrency: 1,
      maxQueuedPerProject: 10, maxQueuedBytes: 64, queueTimeoutMs: 1000,
    }, 2);
    const a1 = await scheduler.acquire("project-a", 8);
    const a2 = scheduler.acquire("project-a", 32);
    await expect(scheduler.acquire("project-a", 32)).rejects.toMatchObject({
      code: "queue_full", status: 503,
    });
    const b1 = scheduler.acquire("project-b", 32);
    expect(scheduler.snapshot()).toMatchObject({ active: 1, queued: 2, queuedBytes: 64 });
    a1();
    const releaseB = await b1;
    expect(scheduler.snapshot().queued).toBe(1);
    releaseB();
    (await a2)();
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0, queuedBytes: 0 });
  });

  it("starts an independent project without charging its body to another project's backlog", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 2, perProjectConcurrency: 1, maxQueuedBytes: 128,
    }, 2);
    const first = await scheduler.acquire("a");
    const queued = scheduler.acquire("a", 61);
    try {
      // B needs no queue space even though 72 exceeds its 64-byte waiting allowance.
      const release = await scheduler.acquire("b", 72);
      expect(scheduler.snapshot()).toMatchObject({ active: 2, queued: 1, queuedBytes: 61 });
      await expect(scheduler.acquire("b", 72)).rejects.toMatchObject({ code: "queue_full" });
      const controller = new AbortController();
      const waiting = scheduler.acquire("b", 64, controller.signal);
      expect(scheduler.snapshot().queuedBytes).toBe(125);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ code: "queue_cancelled" });
      release();
      release();
      expect(scheduler.snapshot()).toMatchObject({ active: 1, queued: 1, queuedBytes: 61 });
    } finally {
      first();
      (await queued)();
      scheduler.close();
    }
    expect(scheduler.snapshot()).toEqual({ active: 0, queued: 0, queuedBytes: 0, accepted: 4, rejected: 2 });
  });

  it("preserves older eligible work and same-project FIFO when slots reopen", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 2, perProjectConcurrency: 1, maxQueuedBytes: 192,
    }, 3);
    const a = await scheduler.acquire("a");
    const b = await scheduler.acquire("b");
    const order: string[] = [];
    const wait = (id: string, tag: string) => scheduler.acquire(id, 8).then(release => {
      order.push(tag);
      return release;
    });
    const a2 = wait("a", "a2");
    const a3 = wait("a", "a3");
    const c = wait("c", "c");
    b(); // C is the only waiting project with capacity.
    const b2 = wait("b", "b2");
    (await c)();
    (await b2)();
    a();
    (await a2)();
    (await a3)();
    expect(order).toEqual(["c", "b2", "a2", "a3"]);
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0, queuedBytes: 0 });
  });

  it("bounds the queue, removes cancelled waiters and reuses capacity", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 1, perProjectConcurrency: 1,
      maxQueuedPerProject: 1, maxQueuedBytes: 48, queueTimeoutMs: 1000,
    });
    const releaseFirst = await scheduler.acquire("project-a", 16);
    const signal = new AbortController();
    const waiting = scheduler.acquire("project-a", 40, signal.signal);
    await expect(scheduler.acquire("project-a", 40)).rejects.toMatchObject({
      code: "queue_full", status: 503,
    });
    signal.abort();
    await expect(waiting).rejects.toMatchObject({ code: "queue_cancelled" });
    const pendingB = scheduler.acquire("project-b", 40);
    expect(scheduler.snapshot().queuedBytes).toBe(40);
    releaseFirst();
    (await pendingB)();
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0, queuedBytes: 0 });
  });

  it("bounds simultaneously retained zero-byte request metadata independently of project count", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 1, perProjectConcurrency: 1,
      maxQueuedPerProject: 1024, queueTimeoutMs: 60000,
    }, 40);
    const active = await scheduler.acquire("project-" + 0);
    const waiting: Promise<unknown>[] = [];
    try {
      for (let index = 0; index < 32_768; index++) {
        waiting.push(scheduler.acquire("project-" + (index % 40)).catch((error: unknown) => error));
      }
      expect(scheduler.snapshot()).toMatchObject({ queued: 32_768, queuedBytes: 0 });
      await expect(scheduler.acquire("project-39")).rejects.toMatchObject({
        code: "queue_full", status: 503,
      });
    } finally {
      scheduler.close();
      active();
      await Promise.all(waiting);
    }
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0, queuedBytes: 0 });
  });

  it("expires a queued admission without starting a worker or leaking a slot", async () => {
    const scheduler = new FairProjectScheduler({
      globalConcurrency: 1, perProjectConcurrency: 1,
      queueTimeoutMs: 15, maxQueuedPerProject: 1,
    });
    const release = await scheduler.acquire("project-a");
    await expect(scheduler.acquire("project-b")).rejects.toMatchObject({
      code: "queue_timeout", status: 503,
    });
    release();
    expect(scheduler.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });
});
