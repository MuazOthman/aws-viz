// A worked example of an aws-viz plugin.
//
// A plugin is a plain object with `kinds`, `rules` and `reviewRules`. It uses only the public
// definition format; it never reaches into the engine. This one adds Amazon Location place indexes:
//
//   - a shape becomes a place index when it has the property  aws-viz.kind = example.location.placeindex
//   - Function → Place index grants search access to that index only, and passes its name
//   - a review rule reports a place index that nothing uses
//
// It works with every target: `emit.sam` describes the CloudFormation, `emit.cdk` reuses that description,
// and `emit.terraform` writes HCL. A target without an entry reports the service instead of dropping it.
//
// To use it: add "aws-viz-plugin-example" to "plugins" in aws-viz.config.json and install the package.
// Plugins are code, so aws-viz loads them only when asked: `aws-viz plan --plugins`, or a trusted
// workspace in VS Code. The GitHub Action and the playground never load plugins.

const KIND = 'example.location.placeindex';
const FUNCTION = 'aws.lambda.function';

/** @type {import('@muazothman/aws-viz').Plugin} */
const plugin = {
  name: 'aws-viz-plugin-example',
  kinds: [
    {
      kind: KIND,
      title: 'Place index',
      suffix: 'PlaceIndex',
      stateful: false,
      // No draw.io shape exists for this service, so shapes declare the kind with a property.
      shapes: [],
      cfnTypes: ['AWS::Location::PlaceIndex'],
      settings: {
        provider: { type: 'string', enum: ['Esri', 'Here', 'Grab'], default: 'Esri', doc: 'Where the place data comes from.' },
      },
      arnSub: (r) => `\${${r.logicalId}.Arn}`,
      refSub: (r) => `\${${r.logicalId}}`,
      emit: {
        sam(r, ctx) {
          ctx.t.resource(r.id, r.logicalId, {
            Type: 'AWS::Location::PlaceIndex',
            Properties: { IndexName: { 'Fn::Sub': `\${EnvironmentName}-${r.logicalId}` }, DataSource: r.settings.provider },
          });
        },
        // The CDK app creates the CloudFormation resource above.
        cdk: 'cloudformation',
        // HCL, and what `${Places}` and `${Places.Arn}` mean in it.
        terraform(r, ctx) {
          const name = ctx.name(r.logicalId);
          return {
            hcl: `resource "aws_location_place_index" "${name}" {\n  index_name  = ${ctx.expression(`\${EnvironmentName}-${r.logicalId}`)}\n  data_source = "${r.settings.provider}"\n}`,
            attributes: { '': `aws_location_place_index.${name}.index_name`, Arn: `aws_location_place_index.${name}.index_arn` },
          };
        },
      },
      // Lets generated handlers reach the index.
      sdk: {
        env: 'IndexName',
        client: 'location',
        imports: ["import { LocationClient } from '@aws-sdk/client-location';"],
        declaration: 'export const location = new LocationClient({});',
        packages: ['@aws-sdk/client-location'],
        pyClient: 'location = boto3.client("location")',
        hint: (label, envProp) => `Search '${label}': await location.send(new SearchPlaceIndexForTextCommand({ IndexName: env.${envProp}, Text: '...' })) from '@aws-sdk/client-location'.`,
        pyHint: (label, envProp) => `'${label}': location.search_place_index_for_text(IndexName=env.${envProp}, Text='...')`,
        // For functions in a language another plugin adds.
        languages: {
          java: {
            client: 'location',
            imports: ['software.amazon.awssdk.services.location.LocationClient'],
            declaration: 'public static final LocationClient location = LocationClient.create();',
            packages: ['software.amazon.awssdk:location'],
            hint: (label, envProp) => `'${label}': Generated.location.searchPlaceIndexForText(b -> b.indexName(Generated.${envProp}()).text("..."))`,
          },
        },
      },
      docs: { summary: 'Looks up addresses and places.' },
      since: 'plugin',
    },
  ],
  rules: [
    {
      from: FUNCTION,
      to: KIND,
      intent: 'read',
      verbs: { search: { intent: 'read', doc: 'Search for places.' } },
      options: {},
      defaultDoc: 'Search',
      creates: '`geo:SearchPlaceIndexFor*` on that index, index name variable',
      since: 'plugin',
      // Permissions are computed once, here, so every output format gets the same ones.
      resolve(c, ctx) {
        const index = ctx.resource(c.to);
        c.grants.push({
          principal: c.from,
          target: c.to,
          actions: ['geo:SearchPlaceIndexForText', 'geo:SearchPlaceIndexForPosition', 'geo:SearchPlaceIndexForSuggestions'],
          resources: [ctx.arnSub(index)],
        });
      },
      emit: {
        sam(c, ctx) {
          const fn = ctx.resource(c.from);
          const index = ctx.resource(c.to);
          ctx.t.merge(['Resources', fn.logicalId, 'Properties', 'Environment', 'Variables', `${index.logicalId}IndexName`], ctx.ref(index));
        },
        // Permissions and environment variables are carried over; this arrow creates nothing else.
        cdk: 'cloudformation',
        terraform: () => '',
      },
    },
  ],
  reviewRules: [
    {
      code: 'EXAMPLE001',
      severity: 'warning',
      area: 'clarity',
      title: 'Place index is not used',
      explain: 'A place index that no function searches costs nothing, but it clutters the diagram.',
      check(ctx) {
        for (const r of ctx.model.resources) {
          if (r.kind === KIND && ctx.incoming(r).length === 0) ctx.diag('EXAMPLE001', `Place index '${r.label}' is not used by any function.`, [r], 'Draw an arrow from a function to it, or remove it.');
        }
      },
    },
  ],
};

module.exports = plugin;
