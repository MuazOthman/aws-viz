/**
 * The draw.io styles aws-viz uses when it draws AWS shapes itself: in the shape library and in the patterns.
 * The strings for the nine original kinds are the ones in the sample diagrams; the others are the styles
 * draw.io's own AWS palette gives those shapes.
 */
import type { KindDefinition, ShapeMatcher } from '../kinds/registry.js';

const AWS = 'mxgraph.aws4.';
const strip = (name: string) => (name.startsWith(AWS) ? name.slice(AWS.length) : name);

const RESOURCE = (fill: string, name: string) =>
  `outlineConnect=0;fontColor=#232F3E;gradientColor=none;fillColor=${fill};strokeColor=none;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;pointerEvents=1;shape=${AWS}${name};`;

const ICON_POINTS = 'points=[[0,0,0],[0.25,0,0],[0.5,0,0],[0.75,0,0],[1,0,0],[0,1,0],[0.25,1,0],[0.5,1,0],[0.75,1,0],[1,1,0],[0,0.25,0],[0,0.5,0],[0,0.75,0],[1,0.25,0],[1,0.5,0],[1,0.75,0]];';
const ICON = (fill: string, name: string) =>
  `sketch=0;${ICON_POINTS}outlineConnect=0;fontColor=#232F3E;fillColor=${fill};strokeColor=#ffffff;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;shape=${AWS}resourceIcon;resIcon=${AWS}${name};`;

const GROUP_POINTS = 'points=[[0,0],[0.25,0],[0.5,0],[0.75,0],[1,0],[1,0.25],[1,0.5],[1,0.75],[1,1],[0.75,1],[0.5,1],[0.25,1],[0,1],[0,0.75],[0,0.5],[0,0.25]];';
const GROUP = (name: string, colours: string) =>
  `${GROUP_POINTS}outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=12;fontStyle=0;container=1;pointerEvents=0;collapsible=0;recursiveResize=0;shape=${AWS}group;grIcon=${AWS}${name};${colours}`;

/** Fill colours of draw.io's AWS palette, by the shape or icon name. Anything else is drawn in the AWS dark blue. */
const FILL: Record<string, string> = {
  // As in the sample diagrams.
  lambda_function: '#D05C17',
  endpoint: '#5A30B5',
  table: '#3334B9',
  queue: '#BC1356',
  topic: '#BC1356',
  event_time_based: '#BC1356',
  bucket: '#277116',
  bucket_with_objects: '#277116',
  client: '#232F3E',
  eventbridge_custom_event_bus_resource: '#B0084D',
  eventbridge_default_event_bus_resource: '#B0084D',
  // As in draw.io's palette.
  eventbridge_pipes: '#E7157B',
  parameter_store: '#E7157B',
  lambda: '#ED7100',
  dynamodb: '#C925D1',
  aurora: '#C925D1',
  rds: '#C925D1',
  s3: '#7AA116',
  sqs: '#E7157B',
  sns: '#E7157B',
  eventbridge: '#E7157B',
  eventbridge_scheduler: '#E7157B',
  api_gateway: '#8C4FFF',
  appsync: '#E7157B',
  step_functions: '#E7157B',
  express_workflow: '#E7157B',
  systems_manager: '#E7157B',
  cognito: '#DD344C',
  secrets_manager: '#DD344C',
  cloudfront: '#8C4FFF',
  kinesis: '#8C4FFF',
  kinesis_data_streams: '#8C4FFF',
  kinesis_data_firehose: '#8C4FFF',
  bedrock: '#01A88D',
};

const GROUP_COLOURS: Record<string, string> = {
  group_vpc: 'strokeColor=#248814;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#AAB7B8;dashed=0;',
  group_vpc2: 'strokeColor=#8C4FFF;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#AAB7B8;dashed=0;',
  group_region: 'strokeColor=#00A4A6;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#147EBA;dashed=1;',
  group_account: 'strokeColor=#CD2264;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#CD2264;dashed=0;',
  group_aws_cloud: 'strokeColor=#232F3E;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#232F3E;dashed=0;',
  group_aws_cloud_alt: 'strokeColor=#232F3E;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#232F3E;dashed=0;',
  group_security_group: 'grStroke=0;strokeColor=#00A4A6;fillColor=#E6F6F7;verticalAlign=top;align=left;spacingLeft=30;fontColor=#147EBA;dashed=0;',
};
const GROUP_DEFAULT = 'strokeColor=#879196;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;fontColor=#879196;dashed=0;';

/** The complete draw.io style for one shape name a kind declares. */
export function styleForShape(shape: ShapeMatcher): string {
  if (typeof shape === 'string') {
    const name = strip(shape);
    return RESOURCE(FILL[name] ?? '#232F3E', name);
  }
  if ('resIcon' in shape) {
    const name = strip(shape.resIcon);
    return ICON(FILL[name] ?? '#232F3E', name);
  }
  const name = strip(shape.grIcon);
  return GROUP(name, GROUP_COLOURS[name] ?? GROUP_DEFAULT);
}

/** The style of the first shape a kind declares: what the shape library and the patterns draw for it. */
export function styleForKind(kind: KindDefinition): string {
  return styleForShape(kind.shapes[0]);
}

/** The arrow of the sample diagrams. */
export const EDGE_STYLE = 'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;startArrow=none;startFill=0;strokeColor=#000000;';
