# aws-viz-plugin-example

A worked example of an aws-viz plugin. Copy this folder to start your own.

It adds one kind (an Amazon Location place index), one connection (Function → Place index) and one
review rule. `index.js` is commented line by line.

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
npx aws-viz plan --plugins
```

## Rules for plugins

- A plugin is code and runs with your permissions. aws-viz loads plugins only when you pass
  `--plugins`, or when VS Code says the workspace is trusted. The GitHub Action and the playground
  never load them.
- Use only what `@muazothman/aws-viz` exports: `defineKind`, `defineConnection`, `definePlugin` and
  the types. Compute permissions in `resolve`, as exact actions on exact resources.
- Give every kind and rule its documentation fields; the supported-services table is generated from them.
