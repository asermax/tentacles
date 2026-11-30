import type * as Computer from "@cloudflare/computer";
import * as Predicate from "effect/Predicate";

import type { WorkspaceObject } from "../workspace-worker";
import { isWorkspaceReset } from "./workspace-reset";

type ForwardedMember = "fs" | "runtime";

type Methods<Outcome = unknown> = Record<string, (...args: unknown[]) => Promise<Outcome>>;

// Every method of Computer's file system client says whether it only reads. The record is checked
// against the client's methods, so a Computer upgrade that adds one stops the build here until the
// new method is placed.
const fsMethodEffects = {
  readFile: "reads",
  stat: "reads",
  lstat: "reads",
  readlink: "reads",
  readdir: "reads",
  find: "reads",
  ls: "reads",
  grep: "reads",
  writeFile: "changes",
  mkdir: "changes",
  rm: "changes",
  rename: "changes",
  chmod: "changes",
  symlink: "changes",
} as const satisfies Record<keyof Computer.LazyWorkspaceClient["fs"], "reads" | "changes">;

const fsMethodEffectsByName: ReadonlyMap<string, string> = new Map(Object.entries(fsMethodEffects));

// A method Computer adds that this list does not know is treated as one that changes files.
const isSafeToRun = (member: ForwardedMember, name: string) =>
  member === "runtime" || fsMethodEffectsByName.get(name) === "reads";

/**
 * The message of the error a file system call that changes files fails with when the workspace
 * object reset under it. The call is not run again, because the reset may have come after the
 * object applied it, and the tool that made the call words the failure for the agent.
 */
export const changeInterruptedMessage =
  "The connection to the workspace was lost while a change to its files ran.";

/**
 * The members of Computer's client the tools call, and the test of whether a failed call means the
 * workspace object reset.
 */
export interface RecoveringWorkspace extends Pick<Computer.LazyWorkspaceClient, ForwardedMember> {
  readonly isReset: (cause: unknown) => boolean;
}

/**
 * Computer's client for one workspace object, rebuilt when the object resets. Computer's client
 * keeps the RPC capability it loaded from the object, which a reset breaks for good, so a call that
 * fails with a reset disposes the client and takes a new one from a fresh stub, so the next call
 * works. A call that only reads runs once more on the new client and its second failure goes back
 * as it is. A call that changes files is not run again and fails with `changeInterruptedMessage`,
 * and a call of the runtime is always run again, since the exec tool decides what a command that
 * started is owed.
 *
 * The first client is awaited here because only a loaded client knows the workspace's backends,
 * which the exec tool is built from. The backends are those of the object's code, so every later
 * client answers the same list.
 */
export const recoveringWorkspace = async (
  stub: () => DurableObjectStub<WorkspaceObject>,
  computer: Pick<typeof Computer, "getWorkspace" | "isWorkspaceError">,
): Promise<RecoveringWorkspace> => {
  const firstClient = computer.getWorkspace(stub());
  const loadedBackends = (await firstClient).runtime.backends();

  let currentClient = firstClient;

  const isReset = (cause: unknown) => isWorkspaceReset(cause, computer.isWorkspaceError);

  const callWithRecovery = async <Outcome>(
    call: (client: Computer.LazyWorkspaceClient) => Promise<Outcome>,
    isRunAgainSafe: boolean,
  ) => {
    const attemptedClient = currentClient;

    try {
      return await call(attemptedClient);
    } catch (error) {
      if (!isReset(error)) {
        throw error;
      }

      if (currentClient === attemptedClient) {
        attemptedClient[Symbol.dispose]();
        currentClient = computer.getWorkspace(stub());
      }

      if (!isRunAgainSafe) {
        throw new Error(changeInterruptedMessage, { cause: error });
      }

      return await call(currentClient);
    }
  };

  // Forwards the way Computer's own lazy client does: every name is a method, called on whichever
  // client is current, except the ones the recovering client answers itself.
  const forwardMember = <Member extends ForwardedMember>(
    member: Member,
    ownMethods: ReadonlyMap<string, unknown> = new Map(),
  ) =>
    new Proxy(firstClient[member], {
      get: (_target, name) => {
        if (Predicate.isSymbol(name) || name === "then") {
          return undefined;
        }

        if (ownMethods.has(name)) {
          return ownMethods.get(name);
        }

        return (...args: unknown[]) =>
          callWithRecovery(
            async (client) =>
              // SAFETY: Computer's client answers every method of its members as a promise of its
              // result, which is how its own forwarding proxy calls them.
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              (client[member] as Methods)[name]?.(...args),
            isSafeToRun(member, name),
          );
      },
    });

  return {
    fs: forwardMember("fs"),
    runtime: forwardMember("runtime", new Map([["backends", () => loadedBackends]])),
    isReset,
  };
};
