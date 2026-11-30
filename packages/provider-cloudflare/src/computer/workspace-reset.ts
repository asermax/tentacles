import type * as Computer from "@cloudflare/computer";

const maximumCauseDepth = 8;

// The messages a workspace object's reset gives its callers, then the connection failures Computer
// itself retries on. Computer keeps its list private, so it is repeated here.
const resetMessages = [
  /reset because its code was updated/i,
  /this script has been upgraded/i,
  /network connection lost/i,
  /the execution context which hosts this callback is no longer running/i,
  /peer closed websocket: 1006/i,
  /rpc session was shut down/i,
  /rpc stub after it has been disposed/i,
  /rpc was canceled/i,
  /websocket is not open/i,
  /websocket closed/i,
  /socket hang up/i,
  /connection refused/i,
  /econnrefused/i,
  /econnreset/i,
  /network is unreachable/i,
  /container exited/i,
];

const errorsOf = (cause: unknown) => {
  const errors: Error[] = [];
  let current = cause;

  while (
    errors.length < maximumCauseDepth &&
    current instanceof Error &&
    !errors.includes(current)
  ) {
    errors.push(current);
    current = current.cause;
  }

  return errors;
};

/**
 * Whether a failed workspace call means the workspace object reset under the session: its error or
 * a cause under it carries a reset or connection message. An error Computer marks as a workspace
 * error is the workspace answering, so it is never a reset, and a `retryable` flag says nothing.
 * Computer's own `isWorkspaceError` is passed in because its module only loads in the Workers
 * runtime, while the stack imports this code in Node.
 */
export const isWorkspaceReset = (
  cause: unknown,
  isWorkspaceError: typeof Computer.isWorkspaceError,
) =>
  !isWorkspaceError(cause) &&
  errorsOf(cause).some(({ message }) => resetMessages.some((pattern) => pattern.test(message)));
