import type { Input } from "alchemy/Input";
import * as Context from "effect/Context";

/**
 * The script names of the Workers whose Durable Object classes the tentacles Worker binds. The
 * stack provides the other Workers' outputs, so Alchemy deploys those Workers first. Inside the
 * running Worker the names are placeholders, since the bindings are not read there.
 */
export const WorkerScripts = Context.Reference<{
  readonly codemodeScript: Input<string>;
  readonly workspaceScript: Input<string>;
}>("tentacles/WorkerScripts", {
  defaultValue: () => ({
    codemodeScript: "codemode",
    workspaceScript: "workspace",
  }),
});
