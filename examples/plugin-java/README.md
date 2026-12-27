# aws-viz-plugin-java

A worked example of a plugin that adds a programming language. Functions become Maven projects with a
`Handler.java` that is yours and a `Generated.java` that follows the diagram. It works with every target.

```json
{ "version": 1, "plugins": ["aws-viz-plugin-java"], "handlers": { "language": "java" } }
```

```bash
npx @muazothman/aws-viz generate --plugins
```

To write only some functions in Java, leave `handlers.language` as it is and set `runtime` to `java25` on their shapes.

- **SAM** builds the code itself.
- **Terraform** builds it in `infra/build.sh`, if that file was created with the plugin loaded.
- **CDK** and others upload `target/function.jar`, so run `mvn package` in each function's folder first.

The library versions in the generated `pom.xml` were current when this example was written.
See [Extending aws-viz](../../docs/extending.md) for how to add another language.
