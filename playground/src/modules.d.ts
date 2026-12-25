// Resolved by playground/build.mjs: the list of examples generated from "Sample Files/".
declare module 'aws-viz-examples' {
  export interface Example {
    /** File name inside `examples/`, for example `s3-lambda.drawio`. */
    file: string;
    title: string;
    description: string;
    /** Module that holds the text of the diagram, relative to the page. */
    module: string;
  }
  const examples: Example[];
  export default examples;
}

// Resolved by playground/build.mjs: the plugins given with --plugin. Empty in the public playground.
declare module 'aws-viz-plugins' {
  const plugins: Array<{ file: string; plugin: unknown }>;
  export default plugins;
}
