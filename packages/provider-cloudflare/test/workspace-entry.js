// The Workspace Worker's main module as the tests bundle it: the deployed module's exports, with
// the workspace object extended by the reads a test makes, which no operation of the deployed object
// answers.
import {
  WorkspaceObject as DeployedWorkspaceObject,
  WorkspaceProxy,
  WorkspaceServiceProxy,
} from "../src/workspace-worker.ts";
import { ContainerBackend } from "@cloudflare/computer/backends/container";
import { workspaceDirectory } from "@tentacles/worker-api/archive-kinds";
import { permissionBits } from "@tentacles/worker-api/archives";

export { default } from "../src/workspace-worker.ts";

export { WorkspaceProxy, WorkspaceServiceProxy };

// The workspace files' calls that the tests count and reset on. Others, such as the object's own
// setup, run untouched.
const instrumentedFileMethods = ["readFile", "writeFile", "stat", "readdir"];

// Persisted because a reset clears the object's memory, and the retry must find the count the
// first attempt left.
const pendingResetsKey = "test.pendingResets";

const resetMethodKey = "test.resetMethod";

// What a call in flight when the platform resets the object fails with.
const resetReason = "Durable Object reset because its code was updated.";

export class WorkspaceObject extends DeployedWorkspaceObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.#instrumentFileCalls();
  }

  countsByFileMethod = {};

  // Aborts the object, as a platform reset does: the next call runs on a new instance.
  restart() {
    this.ctx.abort(resetReason);
  }

  // Makes the object reset on each of its next `resetCount` calls to the workspace files, instead of
  // running them. With a method, only the calls to that method count.
  async resetOnNextCalls(resetCount, method) {
    this.ctx.storage.kv.put(pendingResetsKey, resetCount);

    if (method == null) {
      this.ctx.storage.kv.delete(resetMethodKey);
    } else {
      this.ctx.storage.kv.put(resetMethodKey, method);
    }

    await this.ctx.storage.sync();
  }

  // How many calls to the workspace files this instance received, by method.
  fileCallCountsByMethod() {
    return this.countsByFileMethod;
  }

  #instrumentFileCalls() {
    const workspaceFs = this.workspace.fs;

    for (const method of instrumentedFileMethods) {
      const originalMethod = workspaceFs[method].bind(workspaceFs);

      workspaceFs[method] = async (...args) => {
        this.countsByFileMethod[method] = (this.countsByFileMethod[method] ?? 0) + 1;

        const pendingResets = this.ctx.storage.kv.get(pendingResetsKey) ?? 0;
        const resetMethod = this.ctx.storage.kv.get(resetMethodKey);

        if (pendingResets > 0 && (resetMethod == null || resetMethod === method)) {
          this.ctx.storage.kv.put(pendingResetsKey, pendingResets - 1);

          await this.ctx.storage.sync();

          this.ctx.abort(resetReason);
        }

        return originalMethod(...args);
      };
    }
  }

  // Makes the next destroy fail without touching anything, as a destroy that throws does.
  failNextDestroy() {
    this.shouldFailDestroy = true;
  }

  async destroy() {
    if (this.shouldFailDestroy === true) {
      this.shouldFailDestroy = false;

      throw new Error("The workspace could not be destroyed");
    }

    return super.destroy();
  }

  // The instance sizes the container backend asks the host for when it starts a container. The
  // host here records the launch and refuses it, so no container starts.
  async requestedInstances() {
    const requestedInstances = [];

    this.getWorkspaceContainer = () => ({
      exitInfo: async () => null,
      start: async ({ instance }) => {
        requestedInstances.push(instance);

        throw new Error("The test workspace starts no container");
      },
    });

    await this.containerBackend.connect().catch(() => undefined);

    return requestedInstances;
  }

  // The environment the container backend gives a command whose caller set the given variables.
  // computerd cannot run here, so the base backend's connection is replaced for the call by one that
  // records the exec it receives.
  async containerExecEnvironment(callerEnvironment) {
    const baseConnect = Object.getOwnPropertyDescriptor(ContainerBackend.prototype, "connect");
    let receivedEnvironment;

    Object.defineProperty(ContainerBackend.prototype, "connect", {
      ...baseConnect,
      value: async () => ({
        rpc: {
          sync: {},
          shell: {
            exec: async ({ env }) => {
              receivedEnvironment = env;
            },
          },
        },
        close: async () => {},
      }),
    });

    try {
      const { rpc } = await this.containerBackend.connect();

      await rpc.shell.exec({ command: "true", env: callerEnvironment });
    } finally {
      Object.defineProperty(ContainerBackend.prototype, "connect", baseConnect);
    }

    return receivedEnvironment;
  }

  // The given paths that exist in the object as directories, empty ones included.
  async directoriesAmong(paths) {
    const stats = await Promise.all(
      paths.map((path) => this.workspace.fs.stat(path).catch(() => null)),
    );

    return paths.filter((_, index) => stats[index]?.isDirectory === true);
  }

  // Every path under /workspace with its mode, and each file's text, as the object holds them.
  async files() {
    const hasWorkspace = await this.workspace.fs.stat(workspaceDirectory).then(
      () => true,
      () => false,
    );

    if (!hasWorkspace) {
      return [];
    }

    const foundEntries = await this.workspace.fs.find(workspaceDirectory, "**");

    return Promise.all(
      foundEntries
        .filter(({ type }) => type === "file")
        .map(async ({ path }) => {
          const stat = await this.workspace.fs.stat(path);

          return {
            path,
            mode: stat.mode & permissionBits,
            size: stat.size,
            text: await this.workspace.fs.readFile(path, "utf8"),
          };
        }),
    );
  }
}
