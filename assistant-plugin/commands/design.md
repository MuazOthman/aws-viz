---
description: Draw an aws-viz diagram for a request, check it, fix it, and show the plan for approval
argument-hint: <what the application should do>
---

Design an AWS application as a draw.io diagram for this request:

$ARGUMENTS

Use the tools of the `aws-viz` MCP server. Work in this order and do not skip a step.

1. **Learn the rules.** Call `describe_conventions`. It lists the exact draw.io style of every supported shape, the direction arrows must point, the label grammar and the properties. Use `list_services` when you need the allowed values of a setting or an option. Use only shapes and arrows that are listed; do not invent others.

2. **Draw.** Write the diagram as a `.drawio` file in the project folder (ask for a name if there is already one and the request does not say which to change). Keep it small: one shape per resource, one arrow per relationship, labels as short names. If a draw.io MCP server is connected, you may use it to lay out the page or look up a shape, but the style strings that count are the ones from `describe_conventions`.

3. **Check.** Call `validate_diagram` on the file (or pass the XML as `diagram` before saving it). It returns diagnostics with a code, the shapes concerned (page and cell ID), and usually a hint or a ready-made fix.

4. **Correct.** Fix every error in the diagram and validate again. Repeat until `valid` is true. Do not argue with a diagnostic and do not work around one by deleting what the user asked for: if an error can't be fixed without changing the design, say so and ask.

5. **Show the plan.** Call `plan`, and show the user the plan text in full: resources added, changed and removed, permissions, files. Mention the warnings that remain and what they mean. If it helps the decision, add `review`, `estimate_cost` or `simulate_event`, and say plainly that these are models and estimates built from the diagram.

6. **Ask.** Ask the user whether to write these files. Do nothing until they answer.

7. **Write, only if approved.** Call `generate` with `confirm_hash` set to the `inputHash` of the plan the user approved. If it answers that files changed since the plan, show the new plan and ask again. Never reuse an approval for a different plan.

Rules that hold throughout:

- You never approve a plan on the user's behalf.
- If a plan would remove a table, bucket, queue or anything else that holds data, the server refuses. Tell the user what would be removed and that only they can run `aws-viz generate --allow-remove <name>` in a terminal. Do not look for another way.
- Never put secrets in a diagram.
- After writing, tell the user which handler files are theirs to fill in, and that `sam build` and `sam deploy` are the next steps. Do not deploy.
