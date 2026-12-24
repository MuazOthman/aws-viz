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
