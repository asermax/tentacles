import {
  getWorkspace,
  isWorkspaceError,
  type WorkspaceRuntimeEvent,
  type WorkspaceRuntimeResult,
} from "@cloudflare/computer";
import { describe, expect, it } from "@effect/vitest";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ExecResult } from "../src/computer/exec-result";
import type { RecoveringWorkspace } from "../src/computer/recovering-workspace";
import { isWorkspaceReset } from "../src/computer/workspace-reset";
import { workspaceTools } from "../src/computer/workspace-tools";
import {
  sendFollowUp,
  idleSession,
  notesPath,
  scriptedPrompt,
  toolResults,
  writeNotes,
} from "./sessions";

const notesCall = writeNotes("alpha\nbeta needle\ngamma\n");

const isReset = (cause: unknown) => isWorkspaceReset(cause, isWorkspaceError);

const decodeExecResult = Schema.decodeUnknownSync(Schema.fromJsonString(ExecResult));

const execResultOf = (output: string | undefined) =>
  decodeExecResult(output ?? "", { onExcessProperty: "error" });

type HandleResult = () => Promise<Pick<WorkspaceRuntimeResult, "status" | "exitCode">>;

// A handle whose first read gives one line of stdout and whose second ends the stream as the given
// function does, with the given answer to result().
const partialHandle = (
  endStream: (controller: ReadableStreamDefaultController) => void,
  result: HandleResult,
) => {
  let isFirstRead = true;

  return Object.assign(
    new ReadableStream<WorkspaceRuntimeEvent<"utf8"> | WorkspaceRuntimeEvent>({
      pull: (controller) => {
        if (!isFirstRead) {
          endStream(controller);

          return;
        }

        isFirstRead = false;
        controller.enqueue({ id: "partial", seq: 0, name: "stdout", value: "partial\n" });
      },
    }),
    {
      id: "partial",
      backend: "shell",
      result,
      kill: async () => undefined,
      [Symbol.dispose]: () => undefined,
    },
  );
};

const failingHandle = (failure: Error) =>
  partialHandle(
    (controller) => controller.error(failure),
    () => Promise.reject(new Error("The failed command has no result")),
  );

const endedWithoutExitHandle = (result: HandleResult) =>
  partialHandle((controller) => controller.close(), result);

// Runs the workspace tools' exec on the shell over a client whose runtime.exec is the given one,
// and gives how often it was called and what the tool answered.
const runExecTool = async (startCommand: () => Promise<object>) => {
  const loadedClient = await getWorkspace(env.WorkspaceObject.getByName(crypto.randomUUID()));
  let execCalls = 0;

  // SAFETY: the fake replaces only exec, with one that answers the handle the tool reads (its
  // events and a result() with only a status and an exit code); the loaded client's own members
  // answer the rest.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const recoveringWorkspace = {
    fs: loadedClient.fs,
    runtime: {
      ...loadedClient.runtime,
      exec: () => {
        execCalls += 1;

        return startCommand();
      },
    },
    isReset,
  } as RecoveringWorkspace;

  const tools = await Effect.runPromise(workspaceTools(recoveringWorkspace));
  const execTool = tools.find(({ name }) => name === "exec");

  if (execTool == null) {
    throw new Error("The workspace tools have no exec");
  }

  type Execute = typeof execTool.execute;

  // SAFETY: the exec tool reads only the call id and the live output from the api, and nothing
  // from the context.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const callableTool = execTool as {
    execute(
      args: Parameters<Execute>[0],
      api: Pick<Parameters<Execute>[1], "callId" | "output">,
      context: Partial<Parameters<Execute>[2]>,
    ): ReturnType<Execute>;
  };

  const toolResult = await callableTool.execute(
    { command: "echo partial; sleep 5", backend: "shell" },
    { callId: "exec-call", output: () => undefined },
    {},
  );

  const [execContent] = toolResult.output ?? [];

  return {
    execCalls,
    isError: toolResult.isError,
    execResult: execResultOf(
      execContent != null && "text" in execContent ? execContent.text : undefined,
    ),
  };
};

const changeInterruptedText = (tool: string, path: string) =>
  `The ${tool} of ${path} may or may not have been applied: the connection to the workspace was lost while it ran. Check ${path} before running it again.`;

const resetWorkspaceObject = (sessionId: string) =>
  env.WorkspaceObject.getByName(sessionId)
    .restart()
    .catch(() => undefined);

describe("the workspace's tools", () => {
  it("mark the tools that only read as safe to replay and the others as unsafe", async () => {
    const client = await getWorkspace(env.WorkspaceObject.getByName(crypto.randomUUID()));

    const tools = await Effect.runPromise(
      workspaceTools({ fs: client.fs, runtime: client.runtime, isReset }),
    );

    expect(Object.fromEntries(tools.map(({ name, replay }) => [name, replay]))).toEqual({
      read: "safe",
      ls: "safe",
      find: "safe",
      grep: "safe",
      write: "unsafe",
      edit: "unsafe",
      delete: "unsafe",
      exec: "unsafe",
    });
  });

  it("act on the workspace object's files", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(
      sessionId,
      null,
      scriptedPrompt([
        notesCall,
        { name: "read", arguments: { path: notesPath } },
        { name: "ls", arguments: { path: "/workspace/repo" } },
        { name: "grep", arguments: { path: "/workspace/repo", query: "needle" } },
      ]),
    );

    const fileToolResults = await toolResults(sessionId);

    expect(fileToolResults.map(({ isError }) => isError)).toEqual([false, false, false, false]);
    expect(fileToolResults[1]?.output).toContain("beta needle");
    expect(fileToolResults[2]?.output).toContain("notes.txt");
    expect(fileToolResults[3]?.output).toContain("needle");

    const workspaceFiles = await env.WorkspaceObject.getByName(sessionId).files();

    expect(workspaceFiles.find(({ path }) => path === notesPath)?.text).toBe(
      "alpha\nbeta needle\ngamma\n",
    );
  });

  it("run a command on the shell and return its output and exit code", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(
      sessionId,
      null,
      scriptedPrompt([{ name: "exec", arguments: { command: "echo hi", backend: "shell" } }]),
    );

    const [execToolResult] = await toolResults(sessionId);

    expect(execToolResult?.isError).toBe(false);
    expect(execResultOf(execToolResult?.output)).toEqual(
      ExecResult.cases.ran.make({
        command: "echo hi",
        backend: "shell",
        exitCode: 0,
        stdout: "hi\n",
        stderr: "",
      }),
    );
    expect(execToolResult?.output).not.toContain("_tag");
  });

  it("report a non-zero exit as an error with both streams", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(
      sessionId,
      null,
      scriptedPrompt([
        {
          name: "exec",
          arguments: { command: "echo out; echo err >&2; exit 3", backend: "shell" },
        },
      ]),
    );

    const [execToolResult] = await toolResults(sessionId);

    expect(execToolResult?.isError).toBe(true);
    expect(execResultOf(execToolResult?.output)).toMatchObject({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
    });
  });

  it("read a file after the workspace object resets", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(sessionId, null, scriptedPrompt([notesCall]));
    await resetWorkspaceObject(sessionId);
    await sendFollowUp(
      sessionId,
      scriptedPrompt([{ name: "read", arguments: { path: notesPath } }]),
    );

    const [readResult] = (await toolResults(sessionId)).slice(-1);

    expect(readResult?.isError).toBe(false);
    expect(readResult?.output).toContain("beta needle");
  });

  it("report a write as possibly applied when the workspace object resets on its write, then write again", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(sessionId, null, "Say done.");
    await env.WorkspaceObject.getByName(sessionId).resetOnNextCalls(1, "writeFile");
    await sendFollowUp(sessionId, scriptedPrompt([writeNotes("written during the reset\n")]));

    const [failedWrite] = (await toolResults(sessionId)).slice(-1);
    const workspaceObject = env.WorkspaceObject.getByName(sessionId);

    expect(failedWrite?.isError).toBe(true);
    expect(failedWrite?.output).toBe(changeInterruptedText("write", notesPath));
    expect((await workspaceObject.fileCallCountsByMethod()).writeFile ?? 0).toBeLessThanOrEqual(1);

    await sendFollowUp(sessionId, scriptedPrompt([writeNotes("written after the reset\n")]));

    const [recoveredWrite] = (await toolResults(sessionId)).slice(-1);
    const workspaceFiles = await workspaceObject.files();

    expect(recoveredWrite?.isError).toBe(false);
    expect(workspaceFiles.find(({ path }) => path === notesPath)?.text).toBe(
      "written after the reset\n",
    );
  });

  it("report a delete as possibly applied when the workspace object resets, then delete again", async () => {
    const sessionId = crypto.randomUUID();
    const deletePrompt = scriptedPrompt([{ name: "delete", arguments: { path: notesPath } }]);

    await idleSession(sessionId, null, scriptedPrompt([notesCall]));
    await resetWorkspaceObject(sessionId);
    await sendFollowUp(sessionId, deletePrompt);

    const [failedDelete] = (await toolResults(sessionId)).slice(-1);

    expect(failedDelete?.isError).toBe(true);
    expect(failedDelete?.output).toBe(changeInterruptedText("delete", notesPath));

    await sendFollowUp(sessionId, deletePrompt);

    const [recoveredDelete] = (await toolResults(sessionId)).slice(-1);
    const workspaceFiles = await env.WorkspaceObject.getByName(sessionId).files();

    expect(recoveredDelete?.isError).toBe(false);
    expect(workspaceFiles.some(({ path }) => path === notesPath)).toBe(false);
  });

  it("run a command on the shell after the workspace object resets", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(sessionId, null, "Say done.");
    await resetWorkspaceObject(sessionId);
    await sendFollowUp(
      sessionId,
      scriptedPrompt([{ name: "exec", arguments: { command: "echo hi", backend: "shell" } }]),
    );

    const [execToolResult] = (await toolResults(sessionId)).slice(-1);

    expect(execToolResult?.isError).toBe(false);
    expect(execResultOf(execToolResult?.output)).toMatchObject({ exitCode: 0, stdout: "hi\n" });
  });

  it("report an error when the workspace object resets on a read and on its retry, then read again", async () => {
    const sessionId = crypto.randomUUID();
    const readNotesPrompt = scriptedPrompt([{ name: "read", arguments: { path: notesPath } }]);

    await idleSession(sessionId, null, scriptedPrompt([notesCall]));
    await env.WorkspaceObject.getByName(sessionId).resetOnNextCalls(2);
    await sendFollowUp(sessionId, readNotesPrompt);

    const [failedRead] = (await toolResults(sessionId)).slice(-1);

    expect(failedRead?.isError).toBe(true);

    await sendFollowUp(sessionId, readNotesPrompt);

    const [recoveredRead] = (await toolResults(sessionId)).slice(-1);

    expect(recoveredRead?.isError).toBe(false);
    expect(recoveredRead?.output).toContain("beta needle");
  });

  it("report a missing path without running the read again", async () => {
    const sessionId = crypto.randomUUID();
    const missingPath = "/workspace/repo/missing.txt";

    await idleSession(
      sessionId,
      null,
      scriptedPrompt([{ name: "read", arguments: { path: missingPath } }]),
    );

    const [readResult] = await toolResults(sessionId);

    expect(readResult?.isError).toBe(true);
    expect(readResult?.output).toContain(missingPath);
    expect((await env.WorkspaceObject.getByName(sessionId).fileCallCountsByMethod()).stat).toBe(1);
  });

  it("report a command that started when the connection is lost without running it again", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () =>
      failingHandle(new Error("Durable Object reset because its code was updated.")),
    );

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.interrupted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: null,
        stdout: "partial\n",
        stderr: "",
        error:
          "The command started on the shell backend, but the connection to the workspace was lost before it finished. It may have run in part or in full: check its effects before running it again.",
      }),
    );
  });

  it("report a command that fails partway with the output so far and the failure's message", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () =>
      failingHandle(new Error("The output stream broke")),
    );

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.interrupted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: null,
        stdout: "partial\n",
        stderr: "",
        error: "The output stream broke",
      }),
    );
  });

  it("report a command whose events end without an exit code as ran when its result completed", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(async () => ({ status: "completed", exitCode: 0 })),
    );

    expect(execCalls).toBe(1);
    expect(isError).toBe(false);
    expect(execResult).toEqual(
      ExecResult.cases.ran.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: 0,
        stdout: "partial\n",
        stderr: "",
      }),
    );
  });

  it("report a command whose events end without an exit code as ran with a failing code of its result", async () => {
    const { execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(async () => ({ status: "completed", exitCode: 7 })),
    );

    expect(isError).toBe(true);
    expect(execResult).toMatchObject({ exitCode: 7, stdout: "partial\n" });
    expect(ExecResult.guards.ran(execResult)).toBe(true);
  });

  it("report a command whose events end without an exit code as interrupted when its result is cancelled", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(async () => ({ status: "cancelled", exitCode: 0 })),
    );

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.interrupted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: null,
        stdout: "partial\n",
        stderr: "",
        error: "The command on the shell backend ended without an exit code: cancelled.",
      }),
    );
  });

  it("report a command whose events end without an exit code as interrupted when its result is failed", async () => {
    const { execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(async () => ({ status: "failed", exitCode: 1 })),
    );

    expect(isError).toBe(true);
    expect(execResult).toMatchObject({
      exitCode: null,
      error: "The command on the shell backend ended without an exit code: failed.",
    });
    expect(ExecResult.guards.interrupted(execResult)).toBe(true);
  });

  it("report a command whose events end without an exit code as interrupted by a lost connection when its result fails with a reset", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(() =>
        Promise.reject(new Error("Durable Object reset because its code was updated.")),
      ),
    );

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.interrupted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: null,
        stdout: "partial\n",
        stderr: "",
        error:
          "The command started on the shell backend, but the connection to the workspace was lost before it finished. It may have run in part or in full: check its effects before running it again.",
      }),
    );
  });

  it("report a command whose events end without an exit code as interrupted with the message of a result that fails", async () => {
    const { execResult, isError } = await runExecTool(async () =>
      endedWithoutExitHandle(() => Promise.reject(new Error("The result could not be read"))),
    );

    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.interrupted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        exitCode: null,
        stdout: "partial\n",
        stderr: "",
        error: "The result could not be read",
      }),
    );
  });

  it("report a command that did not start with the failure's message", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () => {
      throw new Error("The container would not start");
    });

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.notStarted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        error: "The command did not start on the shell backend: The container would not start",
      }),
    );
  });

  it("report a command that did not start when its start fails with a reset", async () => {
    const { execCalls, execResult, isError } = await runExecTool(async () => {
      throw new Error("Durable Object reset because its code was updated.");
    });

    expect(execCalls).toBe(1);
    expect(isError).toBe(true);
    expect(execResult).toEqual(
      ExecResult.cases.notStarted.make({
        command: "echo partial; sleep 5",
        backend: "shell",
        error:
          "The command did not start on the shell backend: Durable Object reset because its code was updated.",
      }),
    );
  });

  it("report a command that did not start when the workspace object resets on its start and on its retry, then run a command again", async () => {
    const sessionId = crypto.randomUUID();

    const echoPrompt = scriptedPrompt([
      { name: "exec", arguments: { command: "echo hi", backend: "shell" } },
    ]);

    await idleSession(sessionId, null, "Say done.");
    await env.WorkspaceObject.getByName(sessionId).resetOnNextCalls(2);
    await sendFollowUp(sessionId, echoPrompt);

    const [failedExec] = (await toolResults(sessionId)).slice(-1);

    expect(failedExec?.isError).toBe(true);

    const failedExecResult = execResultOf(failedExec?.output);

    expect(ExecResult.guards.notStarted(failedExecResult)).toBe(true);
    expect(failedExecResult).toMatchObject({
      command: "echo hi",
      backend: "shell",
      error: expect.stringMatching(/^The command did not start on the shell backend: ./),
    });

    await sendFollowUp(sessionId, echoPrompt);

    const [recoveredExec] = (await toolResults(sessionId)).slice(-1);

    expect(recoveredExec?.isError).toBe(false);
    expect(execResultOf(recoveredExec?.output)).toMatchObject({ exitCode: 0, stdout: "hi\n" });
  });

  it("reach the same workspace after the session object restarts", async () => {
    const sessionId = crypto.randomUUID();

    await idleSession(sessionId, null, scriptedPrompt([notesCall]));
    await env.SessionObject.getByName(sessionId)
      .restart()
      .catch(() => undefined);
    await sendFollowUp(
      sessionId,
      scriptedPrompt([{ name: "read", arguments: { path: notesPath } }]),
    );

    const afterRestartResults = await toolResults(sessionId);

    expect(afterRestartResults.at(-1)?.output).toContain("beta needle");
  });
});
