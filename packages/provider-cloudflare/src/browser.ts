import { Browser, BrowserUnavailable } from "@tentacles/contracts/browser";
import * as Effect from "effect/Effect";
import { Base64Url } from "effect/encoding";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import { sendableCode } from "./close-code";
import type { Deployment } from "./deployment";

// Browser Run's maximum: the session closes after 20 minutes without a CDP message.
const keepAlive = 20 * 60_000;

const browserSessionKey = "browser-session";

const encoder = new TextEncoder();

const hmacKey = (secret: Redacted.Redacted) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(Redacted.value(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

// A token is the Browser Run session id and its HMAC under the deploy's CDP secret, so only the
// deploy's Workers can mint one, and the relay in the Workspace Worker keeps no state of its own.
export const signToken = async (secret: Redacted.Redacted, browserSessionId: string) => {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    encoder.encode(browserSessionId),
  );

  return `${browserSessionId}.${Base64Url.encode(new Uint8Array(signature))}`;
};

/** The Browser Run session id a token names, when its signature holds. */
const verifyToken = async (secret: Redacted.Redacted, token: string) => {
  const separator = token.lastIndexOf(".");

  if (separator === -1) {
    return Option.none<string>();
  }

  const browserSessionId = token.slice(0, separator);
  const signature = Base64Url.decode(token.slice(separator + 1));

  if (Result.isFailure(signature)) {
    return Option.none<string>();
  }

  const isSigned = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signature.success,
    encoder.encode(browserSessionId),
  );

  return isSigned ? Option.some(browserSessionId) : Option.none<string>();
};

/** What a session needs of the Browser Run binding. */
type BrowserSessions = Pick<BrowserRun, "acquire" | "closeSession">;

const closeQuietly = (browser: BrowserSessions, browserSessionId: string) =>
  browser.closeSession(browserSessionId).catch(() => {});

/** The browser of a deploy without previews: opening it fails with a reason the agent can read. */
export const disabledBrowserLayer = Layer.succeed(
  Browser,
  Browser.of({
    open: () =>
      Effect.fail(new BrowserUnavailable({ message: "This tentacles deploy has no previews" })),
    close: () => Effect.void,
  }),
);

/**
 * One session's browser: a Browser Run session acquired through the binding, its id kept in the
 * session object's storage so close finds it after an eviction. The caller closes the previous one
 * before opening another.
 */
export const browserLayer = (
  { apiHost }: Deployment,
  browser: BrowserSessions,
  secret: Redacted.Redacted,
  storage: DurableObjectStorage,
) => {
  const close = Effect.promise(async () => {
    const browserSessionId = storage.kv.get<string>(browserSessionKey);

    if (browserSessionId == null) {
      return;
    }

    await closeQuietly(browser, browserSessionId);
    storage.kv.delete(browserSessionKey);
  });

  return Layer.succeed(
    Browser,
    Browser.of({
      open: () =>
        Effect.tryPromise({
          try: async () => {
            const { sessionId } = await browser.acquire({ keepAlive });

            storage.kv.put(browserSessionKey, sessionId);

            return { cdpUrl: cdpUrl(apiHost, await signToken(secret, sessionId)) };
          },
          catch: (cause) => new BrowserUnavailable({ message: String(cause) }),
        }),
      close: () => close,
    }),
  );
};

const cdpPathPattern = /^\/cdp\/([^/]+)$/;

const cdpUrl = (apiHost: string, token: string) => `ws://${apiHost}/cdp/${token}`;

/** The token a CDP request's path carries, when it is the path Browser.open's URL names. */
export const cdpTokenOf = (pathname: string) => cdpPathPattern.exec(pathname)?.[1];

const forwardClose = (to: WebSocket) => (event: CloseEvent) =>
  to.close(sendableCode(event.code), event.reason);

/**
 * The workspace gateway's /cdp route: checks the token and bridges the caller's WebSocket to the
 * Browser Run session it names. agent-browser cannot trust the egress CA on its CDP connection, so
 * the container asks for it over plain ws:// and the gateway answers.
 */
export const cdpRelay =
  (browser: BrowserRun, secret: Redacted.Redacted) => async (token: string) => {
    const browserSessionId = await verifyToken(secret, token);

    if (Option.isNone(browserSessionId)) {
      return new Response("Not found", { status: 404 });
    }

    const connection = await browser.connectSession(browserSessionId.value);

    const upstream = await connection.webSocket.fetch("https://browser/", {
      headers: { Upgrade: "websocket" },
    });

    const remote = upstream.webSocket;

    if (remote == null) {
      return new Response(`Browser Run refused the session: ${upstream.status}`, { status: 502 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const local = pair[1];

    remote.accept();
    local.accept();

    remote.addEventListener("message", (event) => local.send(event.data));
    local.addEventListener("message", (event) => remote.send(event.data));

    remote.addEventListener("close", forwardClose(local));
    local.addEventListener("close", forwardClose(remote));

    return new Response(null, { status: 101, webSocket: client });
  };
