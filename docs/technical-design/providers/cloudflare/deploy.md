---
title: "Cloudflare deploy"
summary: "How the Cloudflare provider fills each contract: the Worker and its routes, the session and registry Durable Objects, the Workspace Worker with its workspace Durable Objects, the Codemode Worker, the shared Claude container, the outbound handlers, the deploy stack and how to add a deploy."
created: "2026-11-23"
---

# Cloudflare deploy

## 🔭 Overview

On Cloudflare, tentacles runs as one Worker that is the only entry point, one registry Durable Object for everything that spans sessions, one session Durable Object per session running pi-durable, a Workspace Worker with one workspace Durable Object per session holding the session's Computer workspace, a Codemode Worker for codemode scripts, and one Claude container shared by every session. Models other than Claude go through AI Gateway, and the preview's browser is a Browser Run browser opened through a binding. No container holds a credential: the workspace's git client and egress gateway, in the Workspace Worker, add the GitHub token, and the Claude container's outbound handler adds the subscription token. One Alchemy stack declares every resource.

## 🏗️ Architecture

```mermaid
flowchart LR
    subgraph dev["Developer machine"]
        Plugin@{ shape: stadium, label: "tentacles plugin<br/>helper" }
    end
    subgraph cf["Cloudflare"]
        Worker@{ shape: rect, label: "Worker<br/>API key, routes,<br/>preview route" }
        Registry@{ shape: rect, label: "Registry DO<br/>sessions per parent,<br/>each session's preview" }
        Session@{ shape: rect, label: "Session DO<br/>pi-durable Harness, SQLite,<br/>socket, alarm, workspace tools" }
        WsObj@{ shape: rect, label: "Workspace DO, Workspace Worker<br/>Computer workspace, git client,<br/>egress gateway with the CDP relay" }
        Shell@{ shape: rect, label: "Isolate shell<br/>Dynamic Worker" }
        Workspace@{ shape: rect, label: "Workspace container<br/>computerd, /workspace mount,<br/>agent-browser" }
        ClaudeObj@{ shape: rect, label: "Claude DO<br/>call count, idle stop" }
        Claude@{ shape: rect, label: "Claude container, shared<br/>relay and claude CLI" }
        Codemode@{ shape: rect, label: "Codemode Worker<br/>sandbox Durable Object" }
        Egress@{ shape: hex, label: "Claude outbound handlers<br/>subscription token, end report" }
    end
    Anthropic@{ shape: cloud, label: "Anthropic" }
    GitHub@{ shape: cloud, label: "GitHub" }
    Gateway@{ shape: cloud, label: "AI Gateway" }
    Browser@{ shape: cloud, label: "Browser Run" }

    Plugin -->|"requests, socket"| Worker
    Worker -->|"listings, preview lookups,<br/>cleanup drops the entry"| Registry
    Worker -->|"session requests by id,<br/>preview requests through fetch,<br/>cleanup deletes the session"| Session
    Session -->|"status changes,<br/>preview opened and cleared"| Registry
    Session -->|"setup, tool calls, preview fetch,<br/>delete, by session id"| WsObj
    WsObj -->|"exec, backend shell"| Shell
    WsObj -->|"exec, backend container,<br/>fetchPort"| Workspace
    Workspace -->|"every request, intercepted"| WsObj
    WsObj -->|"git client and gateway:<br/>GitHub token added"| GitHub
    WsObj -->|"CDP relay"| Browser
    Session -->|"binding: preview's browser"| Browser
    Session -->|"Claude calls"| ClaudeObj
    ClaudeObj -->|"start, forward, SIGTERM"| Claude
    Session -->|"other models"| Gateway
    Session -->|"codemode scripts"| Codemode
    Claude -->|"Anthropic calls, end reports"| Egress
    Egress -->|"subscription token added"| Anthropic
    Egress -->|"end report"| ClaudeObj
    Browser -->|"preview URL"| Worker

    classDef grey fill:#f3f4f6,stroke:#4b5563,color:#1f2937
    classDef blue fill:#dbeafe,stroke:#2563eb,color:#1f2937
    classDef green fill:#dcfce7,stroke:#16a34a,color:#1f2937
    classDef amber fill:#fef3c7,stroke:#d97706,color:#1f2937
    classDef violet fill:#ede9fe,stroke:#7c3aed,color:#1f2937
    class Plugin grey
    class Worker blue
    class Registry,Session,WsObj,Shell,Workspace,ClaudeObj,Claude,Codemode green
    class Egress amber
    class Anthropic,GitHub,Gateway,Browser violet
```

### 🚪 Worker

The Worker is the only way in. It checks the API key on every plugin request and socket, then routes it: listings and preview lookups go to the registry, and everything about one session goes to that session's Durable Object by its id. Its preview route turns a preview URL's token into a session and a port and hands the request to the session's Durable Object through the object's `fetch` ([preview-and-browser](preview-and-browser.md)). The API answers at `<name>.<zone>`, and previews at `<token>-<name>-preview.<zone>`, from the deploy's name and zone (see Adding and running a deploy). The Worker keeps no state of its own; the preview tokens live in the registry. A cron trigger on the Worker fires the daily cleanup job. [worker-api](../../worker-api.md) lists its calls and the session socket.

### 📒 Registry Durable Object

The registry is one Durable Object for the whole deploy, holding the entries [sessions](../../sessions.md) describes in SQLite. When the preview tool opens a preview, the registry generates the token, records it and the port on the session's entry, replacing any preview already open, and returns the token. When a run stops, the session tells the registry, which clears the session's preview.

### 🧠 Session Durable Object

Each session is one Durable Object keyed by its session id, and it fills four roles: `SessionHost`, `SessionStorage` (its SQLite), `WakeTimer` (its alarm) and `ParentChannel` (its WebSockets). It runs pi-durable's Harness over its SQLite, with the question tool and the `onWake` alarm that resumes a run after an eviction. The `Workspace` role lives in the session's workspace Durable Object, which the session object reaches by the same session id. At spawn, the session object calls the workspace object's `setUpWorkspace`. Every time it starts, it installs the workspace tools, which call the workspace object. It also hands the workspace object the preview requests ([computer-workspace](computer-workspace.md)). It sends each model call where the session's settings say: Claude models to the shared Claude container, other providers to AI Gateway through `env.AI`. It opens and closes the preview's Browser Run browser through its own binding. The daily cleanup job deletes a session through its Durable Object, which deletes its workspace Durable Object first, then clears its own storage and resets itself, so that the instance in memory stops answering for a session that no longer exists; the job then removes the session's registry entry itself. The delete call on the Worker's API runs the same two steps for one session.

### 🗂️ Workspace Worker and workspace Durable Object

The Workspace Worker is a separate Worker, like the Codemode Worker. Its main module exports the workspace Durable Object class, Computer's two entrypoints and a default handler, with a Worker Loader binding for the isolate shell. Each session has one workspace Durable Object, named by the session id, which holds the session's Computer workspace: its files in the object's SQLite, its git client and its container. A later start of the session reaches the same object, and nothing else ties the two. The Workspace Worker's default handler is the container's egress gateway, including the CDP relay, and it serves only requests that carry the props the workspace object's loopback sets. Deleting the session deletes the object: it stops its container and clears its storage, and a deletion waits for a setup still running ([computer-workspace](computer-workspace.md)).

> [!NOTE] Why the workspace has a Durable Object of its own
> Computer expects the class that hosts a workspace to carry its container mixin and the Worker to export its two entrypoints. The deploy stack generates the tentacles Worker's entry module and its session object class, and allows neither, so Computer inside the session object needs stand-ins that copy Computer's internals. A Worker with a hand-written main module, like the Codemode Worker, hosts Computer as Computer documents it, and costs one call between the two objects, about 8 to 12 ms.

> [!TIP] Considered and not chosen: the workspace inside the session object
> This option works. It loads Computer at run time, applies the mixin to a stand-in object, and uses stand-in entrypoints copied from Computer's private code. A Computer upgrade can change that code with nothing failing at build time.

### 🤖 Shared Claude container

One container runs pi-claude-code's relay and the claude CLI for every session, on the owner's Claude subscription. The Claude object, a Durable Object that no session owns, starts it on a call from any session, keeps it up while calls are in flight and stops it 15 minutes after the last call from any session. [claude-container](claude-container.md) explains how the object keeps it up, how the relay contains failures, and what each side logs.

### 🧪 Codemode sandbox

The scripts the agent writes with its codemode tool run in pi-durable's QuickJS sandbox, in a sandbox Durable Object of a separate Worker, which the Worker binds by name. Each session's scripts reach it from the session object, through the `CodeSandbox` contract, and call the workspace's tools by name.

### 🔐 Credentials and outbound handlers

No container holds a credential. The Claude container's outbound handler adds the Claude subscription token to every request to Anthropic. The relay sends its end report for each call to the internal host `tentacles.internal`, and a second handler passes the report to the Claude object ([claude-container](claude-container.md)). The workspace adds the GitHub token in two places outside the container, both in the Workspace Worker: its git client's fetch, for clone, fetch and push from the workspace Durable Object and the isolate shell, and its egress gateway, for every HTTPS request the container sends to github.com ([computer-workspace](computer-workspace.md)). The tokens are Worker secrets, as are the API key and the secret that signs CDP tokens. The tentacles Worker holds the API key, the Claude token and the CDP secret, and the Workspace Worker holds the GitHub token, the CDP secret and the Browser Run binding its relay uses. The session objects live in the tentacles Worker and open the preview's browser and sign its CDP tokens, so that Worker declares the Browser Run binding and the CDP secret as well. The author name and email every session commits with are deploy variables of the Workspace Worker, which reads them itself; they are not credentials, and [workspace](../../workspace.md) covers how they reach every git route.

> [!WARNING] Containers run where Cloudflare places them
> Containers are meant to run in North America (regions ENAM and WNAM), and nothing enforces it: Cloudflare offers no region setting for containers a Durable Object owns. A session started far from North America can get a container placed elsewhere, and nothing reports it.

## 🔌 Which part fills each contract

| Contract | On Cloudflare |
|---|---|
| `SessionHost` | the session Durable Object, reached by its id |
| `SessionStorage` | the session Durable Object's SQLite |
| `WakeTimer` | the session Durable Object's alarm |
| `ParentChannel` | the session Durable Object's WebSockets |
| `RegistryStore` | the registry Durable Object |
| `Workspace` | a Computer workspace in the session's workspace Durable Object, in the Workspace Worker, with the isolate shell and container backends; the session object builds the tools and calls the object ([computer-workspace](computer-workspace.md)) |
| `Browser` | Browser Run through the session object's binding; agent-browser reaches it through the CDP relay in the workspace's egress gateway ([preview-and-browser](preview-and-browser.md)) |
| `PreviewRouter` | the token subdomain `https://<token>-<name>-preview.<zone>`, served by the Worker's preview route and the registry |
| `ModelProviders` | the shared Claude container for Claude, where a call lost on the way fails with an error that pi-durable retries ([claude-container](claude-container.md)), and AI Gateway through `env.AI` for the rest |
| `Scheduler` | a cron trigger on the Worker |
| `CodeSandbox` | a Durable Object in the Codemode Worker |

## 📦 The deploy stack

The provider is the `provider-cloudflare` package. It shares the relay's protocol with the relay through the `relay-protocol` package, which the Worker and the relay's image each bundle. It exports an Alchemy stack, which a deploy runs on the stage and the Alchemy profile its variables name. The stack declares the Worker with its routes and cron trigger, the session and registry Durable Object classes, the Workspace Worker with the workspace Durable Object class, the workspace container's image and the Worker Loader binding, the Claude container, the Codemode Worker, the Browser Run and AI bindings, and the secrets and deploy variables. The tentacles Worker binds the workspace and codemode classes by their Workers' script names. The stack passes those names in through a `WorkerScripts` reference that holds the `workerName` outputs of the two Workers, so it deploys both Workers before the tentacles Worker. Alchemy evaluates the tentacles Worker's declaration inside the running Worker too, where no stack provides the reference; there the reference holds placeholder names, since the running Worker never reads those bindings. The stack builds the workspace image with the path of the interception certificate and the computerd release, which is the version of the Computer package. The code that runs in those resources builds the Layer of the contracts from the same declarations ([runtime-components](../../runtime-components.md)).

> [!NOTE] Why the script names come from the Workers' outputs
> The stack orders resources by the values one passes to another. A binding that names its Worker with a fixed string gives the stack nothing to order by, and Cloudflare checks that the class exists when the deploy uploads the binding, so a deploy that creates the tentacles Worker before the Worker that exports the class fails with `DurableObjectClassNotFound`. Passing each Worker's `workerName` output makes the stack create that Worker first.

## 🧠 The models a session can name

The `model-catalog` package holds the models of both providers as two generated files: the Claude models, by exact id, and the Workers AI models of AI Gateway. `pnpm run update-models` rewrites them from the catalog pi.dev serves, which is the one `pi update --models` reads, and the next deploy offers what they list. The Worker builds its providers from the files, and the relay resolves a Claude model from the same Claude file, so both sides know the same models ([claude-container](claude-container.md)).

The relay asks the CLI for a model by its exact id. pi-claude-code's own catalog asks by alias, such as `sonnet`, which the CLI resolves to its newest model, so a session set to an older version would run on a newer one.

> [!NOTE] Why the catalog is a checked-in copy
> pi.dev lists a new model before a pi-ai release does. A copy in the repository keeps a deploy reproducible and shows each added or removed model in a diff; reading pi.dev at run time would let a model a session uses disappear with no change here.

## 🚀 Adding and running a deploy

One checkout can deploy tentacles to several Cloudflare accounts. Each deploy has a name and an env file that git ignores, `.env.<name>.local` at the repository root, and `pnpm run deploy <name>` deploys with the values in it. Without a name, or with one that has no file, the command lists the deploys on the machine and stops. `.env.schema` declares every variable, and a deploy that leaves a required one out stops before touching anything.

| Variable | What it sets |
|---|---|
| `ALCHEMY_PROFILE` | the Alchemy profile, which holds the login to the Cloudflare account |
| `ALCHEMY_STAGE` | the stage the deploy's state is kept under; the deploy's name unless set |
| `TENTACLES_NAME` | the name of the Worker and the AI Gateway, and the prefix of the other Workers' names |
| `TENTACLES_ZONE` | the zone of the hosts: a domain in the account, or the account's `<subdomain>.workers.dev` for a deploy with no domain |
| `TENTACLES_PREVIEWS` | whether agents can open previews, which need a domain with a proxied wildcard DNS record, so they are always off on `workers.dev` ([preview-and-browser](preview-and-browser.md)) |
| `TENTACLES_API_KEY`, `TENTACLES_CDP_SECRET` | two random secrets of at least 32 characters, such as the output of `openssl rand -hex 32` |
| `TENTACLES_CLAUDE_TOKEN` | the Claude subscription token `claude setup-token` prints |
| `TENTACLES_GITHUB_TOKEN` | a GitHub token that can push to the repositories the agents work in |
| `TENTACLES_GIT_AUTHOR_NAME`, `TENTACLES_GIT_AUTHOR_EMAIL` | the identity of the agents' commits ([workspace](../../workspace.md)) |

To add a deploy:

1. In `apps/deploy`, create an Alchemy profile and log it in to the Cloudflare account. Wrangler's login does not carry over. Alchemy loads the stack to find its providers, and the stack needs `TENTACLES_PROVIDER`:

   ```sh
   pnpm exec alchemy profile create <profile>
   TENTACLES_PROVIDER=cloudflare pnpm exec alchemy profile edit --profile <profile> --add Cloudflare
   ```

2. Write `.env.<name>.local` with the variables above.
3. With Docker running, which builds the container images, run `pnpm run deploy <name>`. It prints the API's URL, which goes in the plugin's `TENTACLES_URL` with the same `TENTACLES_API_KEY` ([plugin](../../plugin.md)).

> [!WARNING] The state of a deploy lives on one machine
> Alchemy keeps each stage's state in `apps/deploy/.alchemy`, which git ignores. A deploy from another machine, or after the folder is lost, does not know the resources that exist. Two deploys that share a stage share its state, so one would change the other's resources.

> [!NOTE] Why the deploy drops the shell's variables
> varlock lets a variable set in the shell win over the env file. A Claude Code session with the plugin has `TENTACLES_API_KEY` set to the key of the deploy it talks to, so a deploy run from that session would publish another deploy's key. The command drops every variable `.env.schema` declares before it loads the file.

---

Related: [runtime-components](../../runtime-components.md), [claude-container](claude-container.md), [computer-workspace](computer-workspace.md), [preview-and-browser](preview-and-browser.md), [sessions](../../sessions.md), [worker-api](../../worker-api.md), [workspace](../../workspace.md)
