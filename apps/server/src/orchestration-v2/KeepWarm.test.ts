import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EventSink from "./EventSink.ts";
import { keepWarmPingAt } from "./KeepWarm.ts";
import * as KeepWarmService from "./KeepWarmService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const NOW_MS = Date.parse("2026-11-05T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("warm-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function projection(
  cache: { readonly ttlMs?: number; readonly expiresInMs?: number } = {
    ttlMs: 5 * MINUTE_MS,
    expiresInMs: 5 * MINUTE_MS,
  },
): {
  -readonly [Key in keyof OrchestrationV2ThreadProjection]: OrchestrationV2ThreadProjection[Key];
} {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Warm thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: 20_000,
          ...(cache.ttlMs === undefined ? {} : { promptCacheTtlMs: cache.ttlMs }),
          ...(cache.expiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(cache.expiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    visibleTurnItems: [],
    updatedAt: at(),
  };
}

describe("keepWarmPingAt", () => {
  it("pings a minute before a 5m cache expires and three minutes before a 1h one", () => {
    expect(keepWarmPingAt(projection(), NOW_MS)).toEqual({
      runId,
      pingAtMs: NOW_MS + 4 * MINUTE_MS,
    });
    expect(
      keepWarmPingAt(projection({ ttlMs: 60 * MINUTE_MS, expiresInMs: 60 * MINUTE_MS }), NOW_MS),
    ).toEqual({ runId, pingAtMs: NOW_MS + 57 * MINUTE_MS });
  });

  it("waits out a snooze that ends before the cache expires", () => {
    const snoozed = (untilMs: number) => {
      const data = projection();
      data.thread = { ...data.thread, snoozedUntil: at(untilMs) };
      return keepWarmPingAt(data, NOW_MS)?.pingAtMs ?? null;
    };
    expect(snoozed(2 * MINUTE_MS)).toBe(NOW_MS + 4 * MINUTE_MS);
    expect(snoozed(4.5 * MINUTE_MS)).toBe(NOW_MS + 4.5 * MINUTE_MS);
    expect(snoozed(5 * MINUTE_MS)).toBeNull();
  });

  it("skips cold or unknown caches, other providers, goals, failures, and archived or settled threads", () => {
    expect(keepWarmPingAt(projection({ ttlMs: 5 * MINUTE_MS, expiresInMs: 0 }), NOW_MS)).toBeNull();
    expect(keepWarmPingAt(projection({}), NOW_MS)).toBeNull();
    const codex = projection();
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(keepWarmPingAt(codex, NOW_MS)).toBeNull();
    const goal = projection();
    goal.providerThreads = [
      { ...goal.providerThreads[0]!, goal: { objective: "Ship it", status: "active" } },
    ];
    expect(keepWarmPingAt(goal, NOW_MS)).toBeNull();
    const failed = projection();
    failed.runs = [{ ...failed.runs[0]!, status: "failed" }];
    expect(keepWarmPingAt(failed, NOW_MS)).toBeNull();
    for (const paused of [{ archivedAt: at() }, { settledAt: at() }]) {
      const data = projection();
      data.thread = { ...data.thread, ...paused };
      expect(keepWarmPingAt(data, NOW_MS)).toBeNull();
    }
  });
});

function seedEvents(data: ReturnType<typeof projection>): Array<OrchestrationV2DomainEvent> {
  const occurredAt = at();
  return [
    {
      id: EventId.make("seed:thread"),
      type: "thread.created",
      threadId,
      occurredAt,
      payload: data.thread,
    },
    {
      id: EventId.make("seed:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt,
      payload: data.providerThreads[0]!,
    },
    {
      id: EventId.make("seed:run"),
      type: "run.created",
      threadId,
      runId,
      occurredAt,
      payload: data.runs[0]!,
    },
    {
      id: EventId.make("seed:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt,
      payload: data.providerTurns[0]!,
    },
  ];
}

function makeKeepWarmRuntime(input: {
  readonly settings: Partial<Parameters<typeof ServerSettings.layerTest>[0]>;
  readonly onScan: () => void;
  readonly onHistoryRead: () => void;
  readonly onDispatch: (commandId: string) => void;
}) {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "keep-warm" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: SqlitePersistence.layerMemory,
      runEffectWorker: false,
      settings: input.settings,
    },
  );
  const layerProjectionStore = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...store,
        listActiveShellIndex: (...args) =>
          store.listActiveShellIndex(...args).pipe(Effect.tap(() => Effect.sync(input.onScan))),
        getThreadRecords: (targetThreadId, fields, options) =>
          store
            .getThreadRecords(targetThreadId, fields, options)
            .pipe(Effect.tap(() => Effect.sync(input.onHistoryRead))),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  const layerOrchestrator = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Orchestrator.OrchestratorV2.of({
        ...orchestrator,
        dispatch: (command) =>
          Effect.sync(() => {
            input.onDispatch(command.commandId);
            return { sequence: 1, storedEvents: [] };
          }),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.mergeAll(
    baseRuntime,
    ServerSettings.layerTest(input.settings),
    layerProjectionStore,
    layerOrchestrator,
  );
}

const makeSignals = Effect.gen(function* () {
  const dispatched: Array<string> = [];
  const scanned = yield* Deferred.make<void>();
  const armed = yield* Deferred.make<void>();
  const done = yield* Deferred.make<void>();
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        // A newer event interrupts the timer it replaces.
        if (span.name === "KeepWarmService.pingWhenDue" && Exit.isSuccess(exit)) {
          Deferred.doneUnsafe(done, Effect.void);
        }
      };
      return span;
    },
  });
  return {
    dispatched,
    scanned,
    armed,
    done,
    tracer,
    hooks: {
      onScan: () => Deferred.doneUnsafe(scanned, Effect.void),
      onHistoryRead: () => Deferred.doneUnsafe(armed, Effect.void),
      onDispatch: (commandId: string) => dispatched.push(commandId),
    },
  };
});

describe("KeepWarmService", () => {
  it.effect.each([
    { name: "a thread turned on", override: true, instanceDefault: false, pings: 1 },
    { name: "a thread turned off", override: false, instanceDefault: true, pings: 0 },
    { name: "the instance default", override: null, instanceDefault: true, pings: 1 },
    { name: "the off default", override: null, instanceDefault: false, pings: 0 },
  ] as const)("pings for $name", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = projection();
      const data = { ...base, thread: { ...base.thread, keepContextWarm: test.override } };
      const signals = yield* makeSignals;
      const runtimeLayer = makeKeepWarmRuntime({
        settings: {
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { keepContextWarm: test.instanceDefault },
            },
          },
        },
        ...signals.hooks,
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const service = yield* KeepWarmService.make;
        yield* service.start();
        yield* Deferred.await(signals.scanned);
        yield* sink.write({
          events: [
            ...seedEvents(data),
            {
              id: EventId.make("completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        if (test.pings === 1) {
          yield* Deferred.await(signals.armed);
          yield* TestClock.adjust(3 * MINUTE_MS);
          expect(signals.dispatched).toEqual([]);
          yield* TestClock.adjust(MINUTE_MS);
        }
        yield* Deferred.await(signals.done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(signals.tracer));
      expect(signals.dispatched).toEqual(
        test.pings === 1 ? ["server:keep-warm:warm-thread:run-1"] : [],
      );
    }),
  );

  it.effect("arms threads that were already idle when the server starts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = projection();
      const data = { ...base, thread: { ...base.thread, keepContextWarm: true } };
      const signals = yield* makeSignals;
      const runtimeLayer = makeKeepWarmRuntime({ settings: {}, ...signals.hooks });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEvents(data) });
        const service = yield* KeepWarmService.make;
        yield* service.start();
        yield* Deferred.await(signals.armed);
        yield* TestClock.adjust(4 * MINUTE_MS);
        yield* Deferred.await(signals.done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(signals.tracer));
      expect(signals.dispatched).toEqual(["server:keep-warm:warm-thread:run-1"]);
    }),
  );
});
