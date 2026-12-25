---
description: Review the architecture in the diagram for security, reliability, cost and clarity
argument-hint: [diagram file]
---

Review the aws-viz diagram of this project. Diagram file, if one was named: $ARGUMENTS

Use the tools of the `aws-viz` MCP server. Nothing in this command changes a file.

1. Call `validate_diagram` (with `path` if a file was named: $ARGUMENTS). If it has errors, report them first: a review of a diagram that does not validate is not reliable.
2. Call `review`. Group the findings by area and put the most serious first. For each, say which shape it is about, why it matters in one sentence, and the concrete change to the diagram that resolves it (the hint or fix the tool returned).
3. Call `explain_architecture` and use it to check your own reading of the design: where events enter, what triggers what, and which permissions each arrow gives. Point out permissions that look wider than the design needs.
4. Where it adds something, call `simulate_failure` for the component whose failure would hurt most, and `simulate_capacity` if the user has given expected traffic. Say that these model AWS's documented behaviour and default limits from the diagram: they do not run the code and read nothing from the account.
5. If the user asks about cost, call `estimate_cost` and repeat its assumptions and exclusions with the figure.

Finish with a short list of suggested changes, ordered by value. Do not edit the diagram unless the user asks; if they do, validate it again afterwards and show the plan before anything is written.
