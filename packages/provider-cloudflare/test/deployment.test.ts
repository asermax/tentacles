import { describe, expect, it } from "@effect/vitest";
import { Browser } from "@tentacles/contracts/browser";
import * as Effect from "effect/Effect";

import { disabledBrowserLayer } from "../src/browser";
import { deploymentOf } from "../src/deployment";

describe("a deployment", () => {
  it("derives every name and host from its name and zone", () => {
    expect(deploymentOf({ name: "one", zone: "example.test", hasPreviews: true })).toMatchObject({
      apiHost: "one.example.test",
      previewRoute: "*-one-preview.example.test/*",
      gatewayId: "one",
      workspaceWorkerName: "one-workspace",
      codemodeWorkerName: "one-codemode",
    });
  });

  it("attaches no domain and has no previews on workers.dev", () => {
    expect(
      deploymentOf({ name: "one", zone: "account.workers.dev", hasPreviews: true }),
    ).toMatchObject({
      apiHost: "one.account.workers.dev",
      hasCustomDomain: false,
      hasPreviews: false,
    });
  });

  it.effect("tells the agent that it has no previews when they are off", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* Browser).open().pipe(Effect.flip);

      expect(failure.message).toBe("This tentacles deploy has no previews");
    }).pipe(Effect.provide(disabledBrowserLayer)),
  );
});
