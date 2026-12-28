/** How to turn an `AWS::Lambda::Function` into the SAM function aws-viz writes. Said by import and by plan. */
export const CONVERT_FUNCTION =
  'Change its Type to AWS::Serverless::Function and rename the properties SAM names differently: Code to CodeUri (or InlineCode, ImageUri), TracingConfig to Tracing, DeadLetterConfig to DeadLetterQueue, and Tags from a list to a map. CloudFormation updates the same function.';
