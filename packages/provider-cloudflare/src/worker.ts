import * as Cloudflare from "@alchemy.run/cloudflare";
import { Scheduler } from "@tentacles/contracts/scheduler";
import { cleanup, previewHandler, SessionsHandlersLive } from "@tentacles/core";
import { TentaclesApi } from "@tentacles/worker-api/api";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { HttpApiBuilder } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { apiKeyLayer } from "./api-key";
import { ClaudeObject } from "./claude-object";
import { codemodeSandboxClass } from "./codemode-sandbox";
import { DeploymentConfig } from "./deployment";
import { egress } from "./egress";
import { isPreviewHost, previewTokenOf } from "./preview-router";
import { RegistryObject, RegistryObjectLive, registryStoreLayer } from "./registry-object";
import { cloudflareScheduler } from "./scheduler";
import { SessionObject, SessionObjectLive, sessionHostLayer } from "./session-object";
import { WorkerScripts } from "./worker-scripts";
import { workspaceObjectClass } from "./workspace-names";

const respond = (response: Response) =>
  HttpServerResponse.raw(response, { status: response.status });

const notFound = () => HttpServerResponse.text("Not found", { status: 404 });

/**
 * The tentacles Worker. Its routes run in a fixed order: a preview host, then the egress hosts the
 * Claude container reaches through the loopback (which carry no API key), and only then the API
 * behind the key. Effect's request URL holds only the path, so the host comes from
 * the Web request.
 */
export default class TentaclesWorker extends Cloudflare.Worker<TentaclesWorker>()(
  "TentaclesWorker",
  Effect.gen(function* () {
    const workerScripts = yield* WorkerScripts;

    const { name, apiHost, zone, previewRoute, hasCustomDomain, hasPreviews } =
      yield* DeploymentConfig;

    // The codemode and Workspace Workers host these classes, so scripts and workspaces run off the
    // session objects' threads.
    return {
      name,
      main: import.meta.url,
      observability: { enabled: true },
      domain: hasCustomDomain ? apiHost : null,
      routes: hasPreviews ? [{ pattern: previewRoute, zoneName: zone }] : [],
      env: {
        [codemodeSandboxClass]: Cloudflare.DurableObject(codemodeSandboxClass, {
          scriptName: workerScripts.codemodeScript,
        }),
        [workspaceObjectClass]: Cloudflare.DurableObject(workspaceObjectClass, {
          scriptName: workerScripts.workspaceScript,
        }),
      },
    };
  }),
  Effect.gen(function* () {
    const sessions = yield* SessionObject;
    const registries = yield* RegistryObject;

    // The session objects call the Claude object, and the egress tells it when a call ended; an
    // isolate that wakes for the Claude object alone builds the Worker's init, which has to register
    // its class.
    const claudeObjects = yield* ClaudeObject;
    const deployment = yield* DeploymentConfig;
    const apiKey = yield* Config.Redacted("TENTACLES_API_KEY");

    // The session objects read the browser and its signing secret; the Worker that hosts them
    // declares both bindings.
    yield* Cloudflare.Browser("BROWSER");
    yield* Config.Redacted("TENTACLES_CDP_SECRET");

    const egressRoute = yield* egress(claudeObjects);
    const scheduler = yield* cloudflareScheduler;

    const contracts = Layer.mergeAll(sessionHostLayer(sessions), registryStoreLayer(registries));

    yield* Effect.flatMap(Effect.service(Scheduler), (jobs) =>
      jobs.daily(cleanup.pipe(Effect.provide(contracts))),
    ).pipe(Effect.provide(scheduler));

    const api = yield* HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(TentaclesApi).pipe(
        Layer.provide(SessionsHandlersLive),
        Layer.provide(apiKeyLayer(apiKey)),
        Layer.provide(contracts),
        Layer.provide(HttpServer.layerServices),
      ),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest.pipe(
          Effect.flatMap(HttpServerRequest.toWeb),
          Effect.orDie,
        );

        const url = new URL(request.url);

        if (isPreviewHost(deployment, url.hostname)) {
          return yield* Option.match(previewTokenOf(deployment, url.hostname), {
            onNone: () => Effect.succeed(notFound()),
            onSome: (token) =>
              previewHandler(token, request).pipe(Effect.map(respond), Effect.provide(contracts)),
          });
        }

        const egressResponse = egressRoute(request);

        if (Option.isSome(egressResponse)) {
          return respond(yield* egressResponse.value);
        }

        if (url.pathname.startsWith("/api/")) {
          return yield* api;
        }

        return notFound();
      }),
    };
  }).pipe(
    Effect.provide(
      SessionObjectLive.pipe(
        Layer.provideMerge(RegistryObjectLive),
        Layer.merge(Cloudflare.Workers.CronEventSourceLive),
        Layer.merge(Cloudflare.Workers.BrowserBinding),
      ),
    ),
  ),
) {}
