import { createWorkspaceError, isWorkspaceError } from "@cloudflare/computer";
import { describe, expect, it } from "@effect/vitest";

import { isWorkspaceReset } from "../src/computer/workspace-reset";

const isReset = (cause: unknown) => isWorkspaceReset(cause, isWorkspaceError);

describe("a workspace call's failure", () => {
  it("is a reset when the platform says the object's code was updated", () => {
    expect(isReset(new Error("Durable Object reset because its code was updated."))).toBe(true);
  });

  it("is a reset when that message is the cause of a wrapping error", () => {
    const wrappingError = new Error("The tool call failed", {
      cause: new Error("Durable Object reset because its code was updated."),
    });

    expect(isReset(wrappingError)).toBe(true);
  });

  it("is a reset when the object's execution context is gone, as it is in local runs", () => {
    expect(
      isReset(new Error("The execution context which hosts this callback is no longer running.")),
    ).toBe(true);
  });

  it("is a reset when the network connection was lost", () => {
    expect(isReset(new Error("Network connection lost."))).toBe(true);
  });

  it("is a reset when the peer closed the WebSocket with 1006", () => {
    expect(isReset(new Error("Peer closed WebSocket: 1006"))).toBe(true);
  });

  it("is a reset when Computer's RPC session was shut down", () => {
    expect(isReset(new Error("RPC session was shut down by disposing the main stub"))).toBe(true);
  });

  it("is not a reset when its only sign is a retryable flag", () => {
    expect(isReset(Object.assign(new Error("The call failed"), { retryable: true }))).toBe(false);
  });

  it("is not a reset when Computer marks it as a workspace error, whatever its message", () => {
    const missingPathError = createWorkspaceError(
      "ENOENT",
      "no such path",
      "/workspace/repo/websocket closed.log",
    );

    expect(isReset(missingPathError)).toBe(false);
  });

  it("is not a reset when it is any other error", () => {
    expect(isReset(new Error("Something else failed"))).toBe(false);
  });
});
