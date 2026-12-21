import { describe, expect, it } from "@effect/vitest";
import { nativeModel } from "@earendil-works/pi-claude-code/src/model-catalog.ts";
import { CLAUDE_MODELS } from "@tentacles/model-catalog/anthropic.models";

import { resolveModel } from "../src/resolve-model";

describe("a model of the shared catalog", () => {
  it.each(Object.values(CLAUDE_MODELS))(
    "$id is asked of the CLI by its exact id, with the catalog's limits",
    async ({ id, contextWindow, maxTokens }) => {
      expect(await resolveModel(id)).toMatchObject({ id, contextWindow, maxTokens });
      expect(nativeModel(id)).toBe(id);
    },
  );
});
