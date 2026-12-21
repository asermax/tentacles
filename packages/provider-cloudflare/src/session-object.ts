import * as Cloudflare from "@alchemy.run/cloudflare";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { ParentChannel } from "@tentacles/contracts/parent-channel";
import { SessionHost } from "@tentacles/contracts/session-host";
import { SessionStorage } from "@tentacles/contracts/session-storage";
import { WakeTimer } from "@tentacles/contracts/wake-timer";
import { Session } from "@tentacles/core";
import type { Entry } from "@tentacles/worker-api/entries";
import {
  CreateSessionError,
  QuestionNotWaiting,
  SessionNotFound,
} from "@tentacles/worker-api/errors";
import { SessionId } from "@tentacles/worker-api/ids";
import { SessionState } from "@tentacles/worker-api/session-state";
import type { Answer, CreateSession, Prompt } from "@tentacles/worker-api/sessions";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { browserLayer, disabledBrowserLayer } from "./browser";
import { ClaudeObject } from "./claude-object";
import { claudeObjectClass, claudeObjectName } from "./claude-names";
import { codemodeSandboxClass, codeSandboxLayer } from "./codemode-sandbox";
import { sendableCode } from "./close-code";
import { modelProvidersLayer } from "./model-providers";
import { DeploymentConfig } from "./deployment";
import { previewRouterLayer } from "./preview-router";
import { RegistryObject, registryStoreLayer } from "./registry-object";
import { sessionBindingsOf } from "./session-bindings";
import { sessionDeletedReason } from "./session-deleted";
import { destroyWorkspace, workspaceLayer } from "./workspace";
import { previewPortHeader, workspaceObjectClass } from "./workspace-names";

/** The session operations the object answers over RPC; connect and preview go through fetch. */
export interface SessionOperations {
  readonly create: (request: CreateSession) => Effect.Effect<void, CreateSessionError>;
  readonly prompt: (request: Prompt) => Effect.Effect<void, SessionNotFound>;
  readonly answer: (request: Answer) => Effect.Effect<void, SessionNotFound | QuestionNotWaiting>;
  readonly close: () => Effect.Effect<void, SessionNotFound>;
  readonly messages: (count: number) => Effect.Effect<ReadonlyArray<Entry>, SessionNotFound>;
  readonly status: () => Effect.Effect<SessionState, SessionNotFound>;
  readonly delete: () => Effect.Effect<void>;
}

/** One object per session, named by its id. */
export class SessionObject extends Cloudflare.DurableObject<SessionObject, SessionOperations>()(
  "SessionObject",
  {
    errors: [SessionNotFound, QuestionNotWaiting, ...CreateSessionError.members],
  },
) {}

// A request the Worker passes to the object through fetch carries what it is for in a header,
// and keeps its own URL, which the preview forwards to the workspace as it came.
const routeHeader = "x-tentacles-session-route";
const notFoundHeader = "x-tentacles-session-not-found";

const FetchRoutes = {
  connect: "connect",
  preview: "preview",
} as const;

const encodeState = (sessionState: SessionState) =>
  Schema.encodeEffect(SessionState)(sessionState).pipe(Effect.map(JSON.stringify), Effect.orDie);

const notFound = () =>
  HttpServerResponse.text("Session not found", { status: 404, headers: { [notFoundHeader]: "1" } });

const objectDependencies = Effect.gen(function* () {
  // The Claude object is yielded so the Worker binds it, which the environment carries by name.
  return {
    state: yield* Cloudflare.DurableObjectState,
    registries: yield* RegistryObject,
    claude: yield* ClaudeObject,
    ai: yield* Cloudflare.Workers.AI(),
    browser: yield* Cloudflare.Browser("BROWSER"),
    cdpSecret: yield* Config.Redacted("TENTACLES_CDP_SECRET").pipe(Effect.orDie),
    deployment: yield* DeploymentConfig.pipe(Effect.orDie),
    workerEnvironment: yield* Cloudflare.WorkerEnvironment,
  };
}).pipe(
  Effect.provide(Layer.mergeAll(Cloudflare.Workers.AIBinding, Cloudflare.Workers.BrowserBinding)),
);

export const SessionObjectLive = SessionObject.make(
  Effect.map(
    objectDependencies,
    ({ state, registries, ai, browser, cdpSecret, deployment, workerEnvironment }) =>
      Effect.gen(function* () {
        const raw = state.raw;

        const bindings = yield* sessionBindingsOf(workerEnvironment);

        const sessionId = yield* Schema.decodeUnknownEffect(SessionId)(raw.id.name).pipe(
          Effect.orDie,
        );

        const storage = yield* Effect.promise(() => openDurableObjectSqliteStorage(raw.storage));

        // Raw bindings for the Promise-based clients that pi-ai and pi-codemode bring.
        const claudeObjects = bindings[claudeObjectClass];

        const codemodeSandboxes = bindings[codemodeSandboxClass];

        const workspaces = bindings[workspaceObjectClass];

        const contracts = Layer.mergeAll(
          Layer.succeed(
            SessionStorage,
            SessionStorage.of({ storage: () => Effect.succeed(storage) }),
          ),
          Layer.succeed(
            WakeTimer,
            WakeTimer.of({
              set: (at) => Effect.promise(() => raw.storage.setAlarm(at)),
              clear: () => Effect.promise(() => raw.storage.deleteAlarm()),
            }),
          ),
          Layer.succeed(
            ParentChannel,
            ParentChannel.of({
              send: (sessionState) =>
                Effect.gen(function* () {
                  const text = yield* encodeState(sessionState);

                  // A socket that is closing throws on send; the others still get the state.
                  yield* Effect.forEach(raw.getWebSockets(), (socket) =>
                    Effect.try(() => socket.send(text)).pipe(Effect.ignore),
                  );
                }),
            }),
          ),
          workspaceLayer(workspaces, sessionId),
          deployment.hasPreviews
            ? browserLayer(deployment, yield* browser.raw, cdpSecret, raw.storage)
            : disabledBrowserLayer,
          previewRouterLayer(deployment),
          registryStoreLayer(registries),
          modelProvidersLayer(
            yield* ai.raw,
            deployment.gatewayId,
            () => claudeObjects.getByName(claudeObjectName),
            sessionId,
          ),
          codeSandboxLayer(codemodeSandboxes, sessionId),
        );

        // The harness lives as long as the object's instance, so its scope is never closed.
        const sessionHandle = yield* Session.make(sessionId).pipe(
          Effect.provide(contracts),
          Scope.provide(Scope.makeUnsafe()),
        );

        // delete has core stop the session, then destroys its workspace object, and last removes what
        // this object stored: a destroy that fails leaves the session whole for the next try. The
        // abort at the end drops this instance, and rejects the call with sessionDeletedReason.
        return {
          create: (request: CreateSession) => sessionHandle.create(request),

          prompt: (request: Prompt) => sessionHandle.prompt(request),
          answer: (request: Answer) => sessionHandle.answer(request),
          close: () => sessionHandle.close(),
          messages: (count: number) => sessionHandle.messages(count),
          status: () => sessionHandle.status(),
          delete: () =>
            sessionHandle.delete().pipe(
              Effect.andThen(destroyWorkspace(workspaces, sessionId)),
              Effect.andThen(
                Effect.promise(async () => {
                  await raw.storage.deleteAll();

                  // abort() discards writes not yet committed, so the deletion is flushed first.
                  await raw.storage.sync();

                  raw.abort(sessionDeletedReason);
                }),
              ),
            ),

          fetch: Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest.pipe(
              Effect.flatMap(HttpServerRequest.toWeb),
              Effect.orDie,
            );

            switch (request.headers.get(routeHeader)) {
              case FetchRoutes.connect: {
                const sessionState = yield* sessionHandle.status();
                const [upgradeResponse, socket] = yield* Cloudflare.upgrade();

                yield* socket.send(yield* encodeState(sessionState));

                return upgradeResponse;
              }

              case FetchRoutes.preview: {
                const headers = new Headers(request.headers);
                const port = Number(headers.get(previewPortHeader));

                headers.delete(routeHeader);
                headers.delete(previewPortHeader);

                const previewResponse = yield* sessionHandle.preview(
                  port,
                  new Request(request, { headers }),
                );

                return HttpServerResponse.raw(previewResponse, { status: previewResponse.status });
              }

              default:
                return HttpServerResponse.text("Not found", { status: 404 });
            }
          }).pipe(Effect.catchTag("SessionNotFound", () => Effect.succeed(notFound()))),

          alarm: () => sessionHandle.wake(),

          webSocketClose: (socket: Cloudflare.WebSocket, code: number, reason: string) =>
            socket.close(sendableCode(code), reason),
        };
      }),
  ),
);

/** SessionHost for the Worker: each session is its object, reached by name. */
export const sessionHostLayer = (sessions: Cloudflare.DurableObject<SessionObject>) => {
  const session = (sessionId: SessionId) => sessions.getByName(sessionId);

  const throughFetch = (sessionId: SessionId, request: Request, headers: Record<string, string>) =>
    Effect.gen(function* () {
      const routed = new Request(request);

      for (const [headerName, headerValue] of Object.entries(headers)) {
        routed.headers.set(headerName, headerValue);
      }

      const sessionResponse = yield* session(sessionId)
        .fetch(HttpServerRequest.fromWeb(routed))
        .pipe(Effect.map(HttpServerResponse.toWeb), Effect.orDie);

      if (sessionResponse.headers.has(notFoundHeader)) {
        return yield* new SessionNotFound({ sessionId });
      }

      return sessionResponse;
    });

  return Layer.succeed(
    SessionHost,
    SessionHost.of({
      create: (sessionId, request) => session(sessionId).create(request),
      prompt: (sessionId, request) => session(sessionId).prompt(request),
      answer: (sessionId, request) => session(sessionId).answer(request),
      close: (sessionId) => session(sessionId).close(),
      messages: (sessionId, count) => session(sessionId).messages(count),
      status: (sessionId) => session(sessionId).status(),
      delete: (sessionId) =>
        session(sessionId)
          .delete()
          .pipe(
            // The stub wraps the rejection, whose message ends with the abort's reason.
            Effect.catchCause((cause) => {
              const failure = Cause.squash(cause);

              return Predicate.isError(failure) && failure.message.endsWith(sessionDeletedReason)
                ? Effect.void
                : Effect.failCause(cause);
            }),
          ),
      connect: (sessionId, request) =>
        throughFetch(sessionId, request, { [routeHeader]: FetchRoutes.connect }),
      preview: (sessionId, port, request) =>
        throughFetch(sessionId, request, {
          [routeHeader]: FetchRoutes.preview,
          [previewPortHeader]: String(port),
        }),
    }),
  );
};
