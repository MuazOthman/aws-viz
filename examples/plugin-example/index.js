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
// It also says what the service costs (`cost`), how it behaves under load and in a failure (`simulate`),
// which CloudWatch metrics it has (`live`) and how it is read from a template or Terraform state (`import`).
//
// To use it: add "aws-viz-plugin-example" to "plugins" in aws-viz.config.json and install the package.
// Plugins are code, so aws-viz loads them only when asked: see README.md for the command line, the GitHub
// Action, the MCP server and the playground.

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
      // `aws-viz cost`. Usage is written on the shape as cost.searches=1M/month, or follows from the arrows.
      cost: {
        usage: [{ name: 'searches', aliases: ['requests'], type: 'rate', doc: 'Searches.', example: '1M/month' }],
        priceSource: 'an example price of $0.50 for 1,000 searches, not taken from the AWS price list.',
        estimate: () => ({ usd: (use) => (use('searches') / 1000) * 0.5, excluded: ['results that are stored, which have another price'] }),
      },
      // `aws-viz simulate`
      simulate: {
        capacity: (r, load) => [
          { what: 'Searches', value: load.perSecond, unit: 'requests/second', limit: 100, varies: true, source: 'https://docs.aws.amazon.com/general/latest/gr/location.html, rate of SearchPlaceIndexForText, for the whole account and region.' },
        ],
        whileUnavailable: () => 'Nothing is kept: a search that fails is lost unless the function tries again.',
      },
      // `aws-viz live`. The names of the dimensions are not in the AWS documentation we could check: compare them
      // with your CloudWatch console before you rely on them. Wrong ones show as "no data".
      live: {
        metrics: (r, physicalId) => {
          const metric = (key, label, metricName, more) => ({ key, label, namespace: 'AWS/Location', metricName, dimensions: { OperationName: 'SearchPlaceIndexForText', ResourceName: physicalId }, stat: 'Sum', unit: 'count', ...more });
          return [
            metric('searches', 'Searches', 'CallCount'),
            metric('errors', 'Errors', 'ErrorCount', { failureOf: 'searches' }),
            metric('latency', 'Latency', 'CallLatency', { stat: 'Average', unit: 'ms' }),
          ];
        },
      },
      // `aws-viz import`: settings from the CloudFormation properties, and what a Terraform resource is in CloudFormation.
      import: {
        settings: (r) => (r.properties.DataSource === 'Esri' ? {} : { provider: r.properties.DataSource }),
        terraform: {
          aws_location_place_index: {
            arn: 'index_arn',
            names: ['index_name'],
            read: (r, ctx) => ({ type: 'AWS::Location::PlaceIndex', properties: { IndexName: r.attributes.index_name, DataSource: r.attributes.data_source, Tags: ctx.tags() } }),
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
      // One search for each run of the function, for the cost estimate.
      cost: { feeds: () => [{ metric: 'searches', from: 'requests' }] },
      simulate: {
        // A search is a question and an answer: nothing is triggered by it.
        follow: () => ({ reason: 'The function searches the index and waits for the answer.', ends: true }),
        delivery: () => ({ mode: 'sync', retries: 'by the AWS SDK, up to 3 attempts' }),
      },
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
