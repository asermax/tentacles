---
title: "Cloudflare workspace"
summary: "How the Cloudflare provider fills the Workspace contract with Cloudflare Computer: the isolate shell and container backends, /workspace held in the session's workspace Durable Object in the Workspace Worker, the git client and the egress gateway, the image, the container's lifecycle, and what the session does when its workspace object resets."
created: "2026-11-23"
---

# Cloudflare workspace

## 🔭 Overview

On Cloudflare, a session's workspace is a Cloudflare Computer workspace that lives in the session's own workspace Durable Object, in the Workspace Worker. The session object reaches that object by the session id. Its files sit in that object's SQLite and are mounted into the container at `/workspace`, at the same paths on both sides. The agent gets Computer's tools: file tools that work on the object's files directly, and `exec`, which runs a command on the isolate shell or the container. The session object builds the tools over Computer's client for that object, which it rebuilds when the object resets. One git client per workspace, with a fetch that adds the GitHub token, serves clone, fetch and push from the object, the shell and codemode; git run inside the container reaches GitHub through the egress gateway, which adds the token there. Computer and the platform run the container's lifecycle: it starts on the first command sent to it and stops when idle.

## 🖥️ The backends and what each can run

[Workspace](../../workspace.md) draws how a tool call reaches the files and the backends.

The workspace registers two backends, and `exec`'s `backend` parameter names one of them on each call:

| Backend | What it is | What it can run | Output |
|---|---|---|---|
| shell | just-bash in a Dynamic Worker, on the Durable Object's files | text tools such as grep, sed, sort and tar, and `git`, which forwards to the workspace git client; no node, npm or other binaries | the whole output when the command ends |
| container | a Cloudflare container running computerd, with the Durable Object's files mounted at `/workspace` | anything the image holds or the agent installs: node, npm, mise, real git, servers for a preview | each line as it is printed, from Computer's exec event stream |

The file tools, `read`, `ls`, `find`, `grep`, `write`, `edit` and `delete`, take no backend and work on the Durable Object's files. The provider sets `read`, `ls`, `find` and `grep` to replay safe and `write`, `edit`, `delete` and `exec` to unsafe.

The session object builds the tools whenever it starts. It awaits Computer's workspace client for the session's workspace Durable Object once, to read the backends. The tools run over a recovering wrapper that forwards each call to the current client. After a reset of the workspace object, the wrapper builds a new client from a fresh stub. A call that only reads runs once more on it, and a second failure goes back to the agent as the tool's error. The wrapper does not run a `write`, `edit` or `delete` again. The agent gets the lost connection as the tool's error, and the next call runs on the new client. The files survive a reset, since they live in the object's storage. The file tools are Computer's own pi tools over the wrapper, each wrapped as a pi-durable registration: its `execute` passes the call's id and abort signal to Computer's tool and returns the tool's content as the output, with its error flag; the wrapper drops the details Computer adds. `exec` keeps Computer's declaration but uses the provider's own `execute`, which reads the client's exec events, so the output arrives as the command prints it. Computer's own `exec` returns only when the command ends. Stopping a call kills its command.

The provider writes each backend's description, which Computer puts in front of its own text, so the agent picks a backend from what the real setup can do. Where Computer's built-in text does not match the setup, such as the shell's "no direct network", the provider's description corrects it. The provider leaves long commands on the shell, and their output comes back when they end.

`exec` hands the harness each stdout and stderr event in the order it arrives, then the result, whose output is one JSON object. A result with an `error` field means the tool failed, and the provider sets the error flag. The other fields record how far the command got:

| The command | Fields | `error` |
|---|---|---|
| ran to the end | `command`, `backend`, `exitCode`, `stdout`, `stderr` | none |
| started, connection lost | the same fields, with the `stdout` and `stderr` printed so far and `exitCode` null, or the exit code when the exit event arrived before the connection was lost | "The command started on the `<backend>` backend, but the connection to the workspace was lost before it finished. It may have run in part or in full: check its effects before running it again." |
| started, no exit code | the same fields, with the `stdout` and `stderr` printed so far and `exitCode` null | "The command on the `<backend>` backend ended without an exit code: `<status>`." |
| never started | `command`, `backend` | "The command did not start on the `<backend>` backend: `<message>`" |

Computer reports a non-zero exit as a success, so the provider sets the error flag itself when the exit code is not 0. A command that started and then failed with another error answers with the fields of the "started, connection lost" row and the failure's message as its `error`. Nothing retries a command that has started. A command has started once the workspace hands back its handle, whether or not it has printed anything.

When the event stream ends with no exit event and no error, the tool asks the handle for its result. A completed status gives the fields of a command that ran to the end, with that exit code. A failed or cancelled status gives the "started, no exit code" row, with the status in the message. A result call that fails with a reset gives the "started, connection lost" row.

> [!NOTE] Why the shell's output arrives only at the end
> Computer's shell backend awaits just-bash's `exec` to completion and builds its event stream from the finished result, and just-bash has no output callback. A container command streams; a shell command cannot.

## 🔁 When the workspace object resets

The platform can reset a workspace object under a live session, for example when the Workspace Worker's code is updated. The reset breaks every client built before it and keeps the object's storage. The recovering wrapper tests the error of each failed call. When the error is a reset, the wrapper builds a new client whichever tool made the call, so the next call works. Calls that fail together on the same client share the one new client.

```mermaid
flowchart LR
    tc@{ shape: rect, label: "Tool call" }
    run@{ shape: rect, label: "Run on the current client" }
    reset@{ shape: diam, label: "Error is a reset?" }
    rebuild@{ shape: rect, label: "Build a new client from a fresh stub" }
    changes@{ shape: diam, label: "Call may have changed the workspace?" }
    retry@{ shape: rect, label: "Run the call once more on the new client" }
    ok@{ shape: rect, label: "Result goes to the agent" }
    fail@{ shape: rect, label: "Error goes to the agent" }
    lost@{ shape: rect, label: "Lost-connection error goes to the agent" }

    tc --> run
    run -->|succeeds| ok
    run -->|fails| reset
    reset -->|no| fail
    reset -->|yes| rebuild
    rebuild --> changes
    changes -->|no| retry
    changes -->|yes| lost
    retry -->|succeeds| ok
    retry -->|fails| fail

    classDef blue fill:#dbeafe,stroke:#2563eb,color:#1f2937
    classDef green fill:#dcfce7,stroke:#16a34a,color:#1f2937
    classDef red fill:#fee2e2,stroke:#dc2626,color:#1f2937

    class reset,changes blue
    class tc,run,rebuild,retry,ok green
    class fail,lost red
```

An error that Computer marks as a workspace error (`isWorkspaceError`) is never a reset. Any other error is a reset when the message of the error, or of a cause in its chain, matches one of these. The test reads at most 8 errors of the chain:

- the platform's reset messages, "reset because its code was updated" and "this script has been upgraded"
- "Network connection lost"
- "The execution context which hosts this callback is no longer running", the message a locally run object gives a reset call
- "Peer closed WebSocket: 1006"
- one of Computer's connection patterns: an RPC session shut down or cancelled, a disposed RPC stub, a WebSocket not open or closed, a socket hang up, a refused or reset connection, an unreachable network, an exited container

A `retryable` flag alone never counts.

A call that only reads runs once more: `read`, `ls`, `find` and `grep`, which are the tools marked replay safe, and the read part of `edit`. The wrapper does not run a call again when it may have changed the workspace: `write`, the write part of `edit`, `delete` and an `exec` whose command started. The file tools answer with the error `The <tool> of <path> may or may not have been applied: the connection to the workspace was lost while it ran. Check <path> before running it again.`

An `exec` call counts as one that only reads until the workspace hands back the command's handle. After a reset before that point, the wrapper runs the call once more, and a second failure gives the "never started" row. When the event stream or the result call fails with a reset after that point, the `exec` tool returns the fields of the "started, connection lost" row.

> [!NOTE] Why a call that may have changed the workspace is not retried
> The reset may come after the call did part or all of its work, and a second run repeats that work or conflicts with the changes the first run made. The tool reports the lost connection to the agent, which checks the effects before it runs the call again.

> [!NOTE] Why the wrapper builds a new client after a reset
> Computer's client keeps the RPC capability it loaded from the workspace object, and a reset breaks that capability permanently. The client clears its cache only when loading fails, so without a rebuild every later call fails until the session object itself restarts.

> [!TIP] Rejected: a new client for every call
> A new client per call adds calls to the workspace object on every tool call, whether a reset happened or not. A failed call would still need the reset test to tell a reset from another failure.

## 📂 `/workspace` in the Durable Object

The workspace's files live in the SQLite of the session's workspace Durable Object. computerd mounts them in the container at `/workspace` through FUSE, so `/workspace/repo`, `/workspace/skills` and `/workspace/context` have the same paths for the file tools, the shell and the container. Only `/workspace` is shared: anything the container writes elsewhere sits on the container's own disk and is lost when the container stops. The runtimes mise installs live outside `/workspace`, so the agent installs them again after a stop.

`node_modules` and every other tree an install writes under `/workspace` sync into the Durable Object like any other file, and the agent's instructions do not mention it.

> [!NOTE] Why `node_modules` stays in the synced workspace
> Keeping it on the container's disk would hide it from the file tools and the shell, and a stop would lose it. Syncing costs install time instead: an npm install took 11.4 s synced against 4.8 s on the container's disk.

At spawn, the session object calls the workspace Durable Object's `setUpWorkspace` with the setup's init values. The setup runs without starting a container. It checks the image and size. It then clones the repository into `/workspace/repo` through the git client and, at the same time, writes the skills and context files into `/workspace/skills` and `/workspace/context` through the workspace's file system. Once both end, it stores the image and size. With no repository it creates `/workspace/repo` empty, and it creates the skills and context folders when no files fill them. When a step fails, the object clears its storage and answers with the failure: its error name and message, as plain data. The session object decodes that answer into the typed error. A rejected call or an answer it cannot decode becomes `WorkspaceUnavailable`.

When the session is deleted, the workspace Durable Object stops its container, deletes its alarm, clears its storage and waits until the cleared storage is written.

The session object takes a fresh `getByName` stub for the workspace object for every client it builds, every setup, every preview request and every deletion. The setup and the deletion run one at a time through a promise chain inside the object, so a deletion that arrives during a setup waits for it.

> [!NOTE] Why the setup answers its failure instead of throwing it
> A call that throws reaches the session object as an untyped error, so the type of the failure would have to travel in the error's text. The setup answers with the failure as data instead, validated with the schema of the two setup errors on both sides.

> [!NOTE] Why the workspace object does not reset itself
> The `Workspace` in memory still believes its tables exist once the storage is cleared. Nothing calls it afterwards: a session id is never reused, a session whose setup failed is never set up again, and the only later call is the deletion, which clears storage and container without using Computer's tables.

> [!TIP] Rejected: blocking concurrency around the setup and the deletion
> `blockConcurrencyWhile` would also keep the two apart, but the clone streams a request body that never completes inside its callback, so the setup hangs. The promise chain gives the same order without it.

## 🔀 Git and egress

```mermaid
flowchart LR
  ag@{ shape: rect, label: "Agent" }
  so@{ shape: subproc, label: "Workspace git client
  (workspace Durable Object)" }
  sh@{ shape: rect, label: "Isolate shell" }
  ct@{ shape: rect, label: "Container" }
  gw@{ shape: rect, label: "Egress gateway" }
  gh@{ shape: rect, label: "github.com" }
  oh@{ shape: rect, label: "Other hosts" }
  so -->|"1 clone at setup, token added by the git fetch"| gh
  ag -->|"2 git in the shell"| sh
  sh -->|"3 forwards to the workspace git client"| so
  so -->|"4 fetch or push, token added"| gh
  ag -->|"5 git, npm, curl in the container"| ct
  ct -->|"6 every request, interception CA trusted"| gw
  gw -->|"7 token added to HTTPS requests"| gh
  gw -->|"8 passed unchanged"| oh
  classDef worker fill:#dbeafe,stroke:#2563eb,color:#1f2937
  classDef flow fill:#dcfce7,stroke:#16a34a,color:#1f2937
  classDef ext fill:#f3f4f6,stroke:#6b7280,color:#1f2937
  class ag worker
  class so,sh,ct,gw flow
  class gh,oh ext
```

The workspace git client clones at setup (1). Git run in the isolate shell (2) forwards to the same client (3), whose fetch adds the GitHub token (4); codemode scripts' git goes through the same client. Anything the agent runs in the container (5) goes through the egress gateway (6), which adds the token on github.com (7) and passes other hosts unchanged (8).

The egress gateway is Computer's `http-gateway` mode, fixed by the provider: Computer intercepts every outbound request from the container and hands it to the gateway. The gateway is the Workspace Worker's default handler. It lets all traffic through, adds the token only to HTTPS requests to github.com, and answers `/cdp/` requests with the CDP relay ([preview-and-browser](preview-and-browser.md)). The git client's fetch applies the same rule, so a plain-HTTP request to github.com carries no token. The workspace object reaches the gateway through a loopback to the Worker's own default handler with props that mark the request as the container's; a request without them gets a 404. The token never enters the container, its git config or its remote URLs.

The container trusts the gateway's interception certificate before the agent's first command runs. Cloudflare writes that certificate into the container only after the container starts, so the image's entrypoint waits for the file, up to 20 seconds, before it starts computerd. It then copies the certificate into the system trust store, which curl and git read, and writes npm's `cafile` into `/root/.npmrc`, which npm reads under the `HOME` that computerd passes on. When the certificate never appears, computerd starts once the wait ends.

> [!NOTE] Why the entrypoint waits in the foreground
> A wait in the background would let the first command after a cold start run before the certificate is trusted, and its first HTTPS request would fail.

Node reads neither the system trust store nor `.npmrc`, and computerd passes exec'd commands nothing but `HOME`, `PATH` and the working directory. The provider therefore sets `NODE_EXTRA_CA_CERTS` in the environment of every container command, pointing at the certificate's copy in the system certificate directory, and node's fetch accepts the intercepted connections.

The Workspace Worker reads the identity from its deploy variables. The provider sets it on the git client as its default identity and in the environment of every container command, as `GIT_AUTHOR_*` and `GIT_COMMITTER_*`. The two routes read different sources, so the provider sets both.

The identity and `NODE_EXTRA_CA_CERTS` reach a command through the container backend, which is Computer's, wrapped so that each command's environment gets both after the caller's own variables, which cannot override them.

> [!TIP] Rejected: cloning and pushing with git in the container
> Container git needs the container started and the interception certificate trusted, and pays a cold start before the first command. The git client in the Durable Object clones in under a second with no container, keeps the token outside every backend, and leaves container git to what the agent runs there.

## 📦 The image

The container runs the workspace image, built on Debian trixie-slim, with Computer's daemon added: computerd and FUSE (`fuse3` and `libfuse2t64`), on top of what the agent needs to install its own toolchain in any language: git, CA certificates, `curl`, `xz`, `unzip`, `bzip2`, `ps` and the `libatomic` library that prebuilt Node binaries load. `package.json` pins the version of the Computer package that the Worker bundles. The deploy builds the image with the computerd release of that same version, so the version is stated in one place. The entrypoint trusts the interception certificate and then runs computerd as the container's main process. The image also holds mise, a runtime manager that installs Node, Python, Go and other runtimes on demand, as in `mise use node@24`, with mise's shims directory on `PATH`. The image has no preinstalled language runtime, no Chrome and no Docker; the agent installs anything else it needs. The image's name is the `default` value of the session's image setting, and the size setting picks the container's instance type, as the container's lifecycle describes.

> [!WARNING] Agent commands can read computerd's secret
> computerd's environment, including its `RPC_CLIENT_SECRET`, is readable from `/proc/1/environ` by any command the agent runs. The secret only lets a caller drive the same container the agent already controls, so the provider accepts it.

## 🟢 The container's lifecycle

Computer and the platform run the container; the provider has no start, stop or keepalive call. The first command sent to the container starts it, Computer restarts it if computerd does not come up, and Cloudflare Containers stops it once the workspace Durable Object has been idle. Each start and restart asks for the instance type the session's size setting names. The setup stores the size, and a wrapper around Computer's container host adds it to every start and restart. A workspace with no stored size starts at `basic`.

> [!NOTE] Why a wrapper adds the size to each start
> Computer's container backend fixes its instance type when it is built, before any setup has stored the size the session asked for, and takes no function to read it later. The wrapper reads the stored size at each start and restart, so the first container and one after a restart get the requested size. A stop keeps `/workspace` and loses the running processes, including servers started for a preview, and anything outside `/workspace`. A cold start with the image cached takes about 1 to 3 seconds before the first command runs.

## 🧩 The Computer adapters

The code that adapts Computer 0.11.4 to this setup sits in one folder of the provider package, `packages/provider-cloudflare/src/computer/`, so an upgrade of the Computer package is reviewed in one place. The folder's README lists each adapter with the Computer API it intercepts or copies and why. There are five:

- the container backend wrapper, which adds the git identity and `NODE_EXTRA_CA_CERTS` to every container command
- the wrapper around the container host, which adds the stored size to every start and restart
- the tools, which wrap Computer's file tools and replace its `exec`
- the recovering wrapper, which wraps Computer's workspace client so that, after a reset, a call that only reads runs once more on a new client
- the reset test, which tells a reset of the workspace object from any other failure and repeats Computer's private list of connection failures

Each is described in the section of this note that covers what it changes. The Workspace Worker, the workspace object, the gateway and the session object use the adapters and stay outside the folder.

---

Related: [workspace](../../workspace.md), [deploy](deploy.md), [preview-and-browser](preview-and-browser.md), [runtime-components](../../runtime-components.md)
