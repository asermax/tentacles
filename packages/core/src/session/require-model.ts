import type { Models } from "@earendil-works/pi-ai";
import { InvalidWorkspace } from "@tentacles/worker-api/errors";
import type { Settings } from "@tentacles/worker-api/settings";
import * as Effect from "effect/Effect";

const listed = (ids: ReadonlyArray<{ readonly id: string }>) => ids.map(({ id }) => id).join(", ");

/**
 * Fails when no provider has the model the settings name, listing what there is. pi-durable finds it
 * out only once the first run starts, after create has already answered with a session.
 */
export const requireModel = (
  models: Models,
  { provider, model }: Pick<Settings, "provider" | "model">,
) => {
  if (models.getProvider(provider) == null) {
    return Effect.fail(
      new InvalidWorkspace({
        message: `There is no model provider "${provider}". The providers are: ${listed(models.getProviders())}`,
      }),
    );
  }

  return models.getModel(provider, model) == null
    ? Effect.fail(
        new InvalidWorkspace({
          message: `The provider "${provider}" has no model "${model}". Its models are: ${listed(models.getModels(provider))}`,
        }),
      )
    : Effect.void;
};
