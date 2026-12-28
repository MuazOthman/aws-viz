---
description: Explain in plain language what the diagram builds and how an event moves through it
argument-hint: [diagram file, or a question about the architecture]
---

Explain the architecture in the aws-viz diagram of this project. What was asked: $ARGUMENTS

Use the tools of the `aws-viz` MCP server. Nothing in this command changes a file.

1. Call `explain_architecture`. Its text is generated from the diagram and is the source of truth for what exists, what triggers what, and which permissions the arrows give. Do not add components or connections that it does not list.
2. Retell it for the reader: start with what the application does and where requests or events enter, then follow the main path, then the side paths. Keep the names from the diagram.
3. For "what happens when ..." questions, call `simulate_event` with the starting resource and a sample event, and walk through the steps it returns: what fired, what a filter stopped, how each hop is delivered and retried. Keep its assumptions: a function is a black box, assumed to perform each outgoing arrow once.
4. For "what if ... fails" questions, call `simulate_failure`.

Be clear about the limit of what you know: the diagram says how things are wired, not what the code in each function does. The simulation models AWS's documented behaviour; it does not run the code.
