# aws-viz-plugin-example

A worked example of an aws-viz plugin. Copy this folder to start your own.

It adds one kind (an Amazon Location place index), one connection (Function → Place index) and one
review rule. `index.js` is commented line by line. It works with the SAM, CDK and Terraform targets, and
with functions in Java when `plugin-java` is used too. It also has a cost, limits, metrics and import from
templates and Terraform state.

## Try it

```bash
npm install --save-dev ./path/to/plugin-example
```

Add it to `aws-viz.config.json`:

```json
{ "version": 1, "plugins": ["aws-viz-plugin-example"] }
```

In draw.io, add any shape, name it, and give it the property `aws-viz.kind` with the value
`example.location.placeindex` (Edit Data, Ctrl/Cmd+M). Draw an arrow from a function to it. Then:

```bash
npx @muazothman/aws-viz plan --plugins
npx @muazothman/aws-viz cost --plugins
```

Or open the playground and choose `index.js` under "Plugins".

## Rules for plugins

- A plugin is code and runs with your permissions. aws-viz loads plugins only when you ask for
  it: see [Loading plugins](../../docs/extending.md#loading-plugins).
- Give the kind and the rule an `emit` entry for CDK and Terraform, or people using them get a warning
  instead of your service. See [Extending aws-viz](../../docs/extending.md).
- Use only what `@muazothman/aws-viz` exports: `defineKind`, `defineConnection`, `definePlugin` and
  the types. Compute permissions in `resolve`, as exact actions on exact resources.
- Give every kind and rule its documentation fields; the supported-services table is generated from them.
