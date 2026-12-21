import { discoverClaudeModels } from "@earendil-works/pi-claude-code/src/claude-cli.ts";
import {
  modelFromDiscovery,
  type ClaudeCodeModel,
} from "@earendil-works/pi-claude-code/src/model-catalog.ts";
import { CLAUDE_MODELS } from "@tentacles/model-catalog/anthropic.models";

// pi-claude-code sends the CLI the value a model was registered with. Its own catalog registers aliases
// such as "sonnet", which the CLI resolves to its newest model, so each model is registered again under
// its exact id, and a request for 5.5 is never answered by 5.6.
const exactModel = ({
  api: _api,
  provider: _provider,
  baseUrl: _baseUrl,
  compat: _compat,
  ...metadata
}: (typeof CLAUDE_MODELS)[keyof typeof CLAUDE_MODELS]): ClaudeCodeModel => ({
  ...modelFromDiscovery({
    value: metadata.id,
    resolvedModel: metadata.id,
    displayName: metadata.name,
    description: metadata.name,
    supportsEffort: true,
    supportsAdaptiveThinking: true,
  }),
  ...metadata,
});

/** The Claude models a session can name, from the shared catalog. */
export const claudeModels: ReadonlyArray<ClaudeCodeModel> =
  Object.values(CLAUDE_MODELS).map(exactModel);

let discovered: Promise<ReadonlyArray<ClaudeCodeModel>> | undefined;

// An id the shared catalog lacks is looked up in the catalog the installed CLI serves. Asking spawns a
// CLI process, so the answer is kept; a failed ask is retried.
const cliModels = () => {
  if (discovered == null) {
    discovered = discoverClaudeModels().then((models) =>
      models.map((model) =>
        modelFromDiscovery({ ...model, value: model.resolvedModel ?? model.value }),
      ),
    );

    discovered.catch(() => {
      discovered = undefined;
    });
  }

  return discovered;
};

/** The model for an id from the shared catalog or the CLI's; undefined when both lack it. */
export const resolveModel = async (modelId: string): Promise<ClaudeCodeModel | undefined> =>
  claudeModels.find((model) => model.id === modelId) ??
  (await cliModels()).find((model) => model.id === modelId);
