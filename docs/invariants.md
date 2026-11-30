---
title: "tentacles: invariants"
summary: "The rules every change to tentacles respects."
---

# tentacles: invariants

Each line is one rule. A rule is one sentence and links to the note that explains it, when one does. To make a change that breaks a rule, change the rule here first.

The sections below are the usual kinds of rule. Keep the ones this project has rules for, delete the others, and add a section when a rule fits none of them.

## 🧭 Product behaviour

- A prompt never answers or cancels a waiting question; it reaches the agent after the answer ([question-round-trip](technical-design/question-round-trip.md)).
- Deletion never touches a running or waiting session ([sessions](technical-design/sessions.md)).
- A session's status changes only in reaction to its pi-durable session, except a failed workspace setup at spawn, which leaves only the session's registry entry, marked failed ([sessions](technical-design/sessions.md)).

## 🖥️ Interface

- The plugin talks to tentacles only through the Worker API and the session socket ([plugin](technical-design/plugin.md)).

## 🏗️ System

- A session's alarm belongs to pi-durable, to resume a run after an eviction; nothing else schedules on it ([sessions](technical-design/sessions.md)).
- tentacles' shared logic depends on the provider contracts, never on a provider directly ([runtime-components](technical-design/runtime-components.md)).
- One Claude call's failure never ends another call or the relay process ([claude-container](technical-design/providers/cloudflare/claude-container.md)).
- The Claude container stays up while any call is in flight; only the Claude object's idle stop or the platform stops it ([claude-container](technical-design/providers/cloudflare/claude-container.md)).
- A Claude call lost on the way always reaches pi-durable as an error it retries ([claude-container](technical-design/providers/cloudflare/claude-container.md), [sessions](technical-design/sessions.md)).
- A workspace call lost to a reset of the workspace object runs once more on a new client before the agent sees an error, except a call that changes the workspace (an exec whose command started, a write, edit or delete), which reports the lost connection instead ([computer-workspace](technical-design/providers/cloudflare/computer-workspace.md)).
- A running Claude container always has the interception that adds the subscription token ([claude-container](technical-design/providers/cloudflare/claude-container.md)).
- A relay that received SIGTERM takes no new call ([claude-container](technical-design/providers/cloudflare/claude-container.md)).
- Every operation runs on the cheapest place that can do it: the workspace's own storage, then the isolate shell, then the container ([workspace](technical-design/workspace.md), [computer-workspace](technical-design/providers/cloudflare/computer-workspace.md)).

## 📜 Logging

- Every Claude call's start and end, every relay error and every signal the relay receives leaves a log line, and no log line carries a prompt or an output ([claude-container](technical-design/providers/cloudflare/claude-container.md)).

## 💽 Data

- A session's workspace is set up once, inside the session's initialization, before its first run ([workspace](technical-design/workspace.md)).
- A workspace's files live with its session until the session is deleted; only a container's own disk outside `/workspace` is disposable ([workspace](technical-design/workspace.md)).

## 🔒 Access and security

- Credentials never enter a container; they are added to outgoing requests outside the container, in the git client and at egress ([runtime-components](technical-design/runtime-components.md), [computer-workspace](technical-design/providers/cloudflare/computer-workspace.md)).
