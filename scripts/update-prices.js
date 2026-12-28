#!/usr/bin/env node
/**
 * Downloads the public AWS price list and writes the few prices aws-viz needs to
 * src/core/cost/prices.generated.ts.
 *
 *   node scripts/update-prices.js             write the data module
 *   node scripts/update-prices.js --dry-run   print it instead
 *   node scripts/update-prices.js --out <file>
 *
 * The price list (the "Price List Bulk API") is a set of public files that need no credentials:
 *   https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<OfferCode>/current/<region>/index.json
 *
 * No dependencies. Honours HTTPS_PROXY (and NODE_EXTRA_CA_CERTS, which Node.js reads itself).
 * AWS publishes new versions of its price lists all the time, mostly without changing a price aws-viz uses.
 * The file is only written when something else than the versions and dates of the lists changed, so the weekly
 * workflow only opens a pull request when there is something to look at. The date in the file is therefore that
 * of the list in which a price last changed.
 *
 * Every price is found by an exact filter (usage type, and operation or another attribute where the
 * usage type alone is ambiguous). If a required price is missing, or a filter matches more than one
 * product, the script fails and writes nothing: it never guesses.
 */
'use strict';

import fs, { realpathSync } from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import tls from 'tls';

const HOST = 'https://pricing.us-east-1.amazonaws.com';

/** Regions in the data module, with the prefix AWS puts on usage types in that region. */
const REGIONS = {
  'us-east-1': 'USE1',
  'us-west-2': 'USW2',
  'eu-west-1': 'EU',
  'eu-central-1': 'EUC1',
  'ap-southeast-1': 'APS1',
  'ap-southeast-2': 'APS2',
  'me-central-1': 'MEC1',
};

/**
 * What to extract. `usage` lists the usage types that mean this price, without the region prefix
 * (AWS names some of them differently from region to region). `where` narrows by product attributes.
 * The price taken is the first tier that is not free: free tiers and volume discounts are not modelled.
 */
const OFFERS = [
  {
    offer: 'AWSLambda', section: 'lambda', required: true,
    prices: {
      request: { usage: ['Request'] },
      gbSecond: { usage: ['Lambda-GB-Second'] },
      requestArm: { usage: ['Request-ARM'] },
      gbSecondArm: { usage: ['Lambda-GB-Second-ARM'] },
    },
  },
  {
    offer: 'AmazonDynamoDB', section: 'dynamodb', required: true,
    prices: {
      readRequestUnit: { usage: ['ReadRequestUnits'] },
      writeRequestUnit: { usage: ['WriteRequestUnits'] },
      rcuHour: { usage: ['ReadCapacityUnit-Hrs'] },
      wcuHour: { usage: ['WriteCapacityUnit-Hrs'] },
      storageGbMonth: { usage: ['TimedStorage-ByteHrs'] },
    },
  },
  {
    offer: 'AmazonS3', section: 's3', required: true,
    prices: {
      storageGbMonth: { usage: ['TimedStorage-ByteHrs'], where: { volumeType: 'Standard' } },
      putRequest: { usage: ['Requests-Tier1'] },
      getRequest: { usage: ['Requests-Tier2'] },
    },
  },
  {
    offer: 'AWSQueueService', section: 'sqs', required: true,
    prices: {
      standardRequest: { usage: ['Requests-RBP', 'Requests-Tier1'] },
      fifoRequest: { usage: ['Requests-FIFO-RBP', 'Requests-FIFO-Tier1'] },
    },
  },
  {
    offer: 'AmazonSNS', section: 'sns', required: true,
    prices: {
      publish: { usage: ['Requests-Tier1'] },
      fifoPublish: { usage: ['F-Request-Tier1'] },
      lambdaDelivery: { usage: ['DeliveryAttempts-LAMBDA'] },
      sqsDelivery: { usage: ['DeliveryAttempts-SQS'] },
      httpDelivery: { usage: ['DeliveryAttempts-HTTP'] },
    },
  },
  {
    offer: 'AWSEvents', section: 'eventBridge', required: true,
    prices: {
      customEvent: { usage: ['Event-64K-Chunks'], where: { operation: 'PutEvents' } },
      scheduledInvocation: { usage: ['ScheduledInvocation'] },
    },
  },
  {
    offer: 'AmazonApiGateway', section: 'apiGateway', required: true,
    prices: {
      httpRequest: { usage: ['ApiGatewayHttpRequest'] },
      restRequest: { usage: ['ApiGatewayRequest'] },
      webSocketMessage: { usage: ['ApiGatewayMessage'] },
      webSocketConnectionMinute: { usage: ['ApiGatewayMinute'] },
    },
  },
  // Not used by the nine built-in kinds yet. Left out of a region, with a warning, if AWS does not list them there.
  {
    offer: 'AmazonStates', section: 'stepFunctions', required: false,
    prices: {
      stateTransition: { usage: ['StateTransition'] },
      expressRequest: { usage: ['StepFunctions-Request'] },
      expressGbSecond: { usage: ['StepFunctions-GB-Second'] },
    },
  },
  {
    offer: 'AmazonKinesis', section: 'kinesis', required: false,
    prices: {
      shardHour: { usage: ['Storage-ShardHour'] },
      putPayloadUnit: { usage: ['PutRequestPayloadUnits'] },
      onDemandStreamHour: { usage: ['OnDemand-StreamHour'] },
      onDemandIngestGb: { usage: ['OnDemand-BilledIncomingBytes'] },
      onDemandRetrievalGb: { usage: ['OnDemand-BilledOutgoingBytes'] },
    },
  },
];

/** Offer files are a few hundred KB each per region. Anything far larger means the layout changed. */
const MAX_BYTES = 256 * 1024 * 1024;

// ------------------------------------------------------------------------------------------------
// Download

function proxyFor(url) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy) return undefined;
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
  const host = new URL(url).hostname;
  if (noProxy.some((n) => n === '*' || host === n || host.endsWith(n.startsWith('.') ? n : `.${n}`))) return undefined;
  return new URL(proxy);
}

/** Opens a TLS connection to the target through an HTTP proxy, with CONNECT. */
function tunnel(proxy, target) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${target.hostname}:443` };
    if (proxy.username) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
    const request = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${target.hostname}:443`,
      headers,
    });
    request.setTimeout(60000, () => request.destroy(new Error('the proxy did not answer in 60 seconds')));
    request.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy refused the connection to ${target.hostname} (HTTP ${response.statusCode})`));
        return;
      }
      const secure = tls.connect({ socket, servername: target.hostname }, () => resolve(secure));
      secure.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

async function download(url) {
  const target = new URL(url);
  const proxy = proxyFor(url);
  const socket = proxy ? await tunnel(proxy, target) : undefined;
  return new Promise((resolve, reject) => {
    const options = { headers: { 'User-Agent': 'aws-viz-update-prices', Accept: 'application/json' }, agent: false };
    if (socket) options.createConnection = () => socket;
    const request = https.get(url, options, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(Object.assign(new Error(`HTTP ${response.statusCode} for ${url}`), { status: response.statusCode }));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) request.destroy(new Error(`${url} is larger than ${MAX_BYTES} bytes`));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      response.on('error', reject);
    });
    request.setTimeout(120000, () => request.destroy(new Error(`${url} did not answer in 120 seconds`)));
    request.on('error', reject);
  });
}

async function downloadJson(url) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return JSON.parse(await download(url));
    } catch (e) {
      last = e;
      // Refusals are final; only failures of the connection are worth another try.
      if (e.status !== undefined && e.status < 500 && e.status !== 429) break;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw last;
}

// ------------------------------------------------------------------------------------------------
// Extraction

function baseUsage(usagetype, prefix) {
  return usagetype.startsWith(`${prefix}-`) ? usagetype.slice(prefix.length + 1) : usagetype;
}

/** The first tier that costs something, or the first tier if the product is free. */
function firstPaidTier(offerFile, sku) {
  const terms = Object.values((offerFile.terms && offerFile.terms.OnDemand && offerFile.terms.OnDemand[sku]) || {});
  if (terms.length !== 1) return undefined;
  const tiers = Object.values(terms[0].priceDimensions)
    .filter((d) => d.pricePerUnit && d.pricePerUnit.USD !== undefined)
    .sort((a, b) => Number(a.beginRange) - Number(b.beginRange));
  if (tiers.length === 0) return undefined;
  return tiers.find((d) => Number(d.pricePerUnit.USD) > 0) || tiers[0];
}

function extract(offerFile, spec, prefix, problems, where) {
  const matches = Object.values(offerFile.products).filter((p) => {
    const a = p.attributes || {};
    if (typeof a.usagetype !== 'string' || !spec.usage.includes(baseUsage(a.usagetype, prefix))) return false;
    return Object.entries(spec.where || {}).every(([k, v]) => a[k] === v);
  });
  const filter = `usagetype=${spec.usage.join('|')}${Object.entries(spec.where || {}).map(([k, v]) => `, ${k}=${v}`).join('')}`;
  if (matches.length !== 1) {
    problems.push(`${where}: ${matches.length} products match ${filter}`);
    return undefined;
  }
  const tier = firstPaidTier(offerFile, matches[0].sku);
  if (!tier) {
    problems.push(`${where}: no on-demand USD price for SKU ${matches[0].sku}`);
    return undefined;
  }
  const usd = Number(tier.pricePerUnit.USD);
  if (!Number.isFinite(usd) || usd < 0) {
    problems.push(`${where}: price '${tier.pricePerUnit.USD}' is not a number`);
    return undefined;
  }
  return {
    usd,
    unit: tier.unit,
    sku: matches[0].sku,
    filter: `${offerFile.offerCode}: usagetype=${matches[0].attributes.usagetype}${Object.entries(spec.where || {}).map(([k, v]) => `, ${k}=${v}`).join('')}${Number(tier.beginRange) > 0 ? `, tier from ${tier.beginRange}` : ''}`,
    description: String(tier.description || '').replace(/\s+/g, ' ').trim(),
  };
}

// ------------------------------------------------------------------------------------------------
// Output

export function render(data) {
  return (
    '// Generated by scripts/update-prices.js from the public AWS price list. Do not edit by hand.\n' +
    '// Prices are in USD, per the unit shown, for the first tier that is not free.\n' +
    "import type { PriceData } from './prices.js';\n\n" +
    `export const GENERATED_PRICES: PriceData = ${JSON.stringify(data, null, 2)};\n`
  );
}

/**
 * True when the module `text` holds the same data as `data`, apart from the version and the dates of the price lists.
 * Anything else counts as a change: a price, a unit, the product a price is taken from, a region that comes or goes.
 * So does a file that can't be read.
 */
export function sameExceptDates(text, data) {
  const undated = (d) => JSON.stringify({ ...d, date: '', offers: Object.fromEntries(Object.entries(d.offers).map(([name, { version: _v, publicationDate: _p, ...rest }]) => [name, rest])) });
  const start = text.indexOf(' = {');
  const end = text.lastIndexOf('};');
  if (start < 0 || end < start) return false;
  try {
    const old = JSON.parse(text.slice(start + 3, end + 1));
    // The words around the data (the header, the type) count too.
    return render(old) === text && undated(old) === undated(data);
  } catch {
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const outIndex = args.indexOf('--out');
  const out = outIndex >= 0 && args[outIndex + 1] ? path.resolve(args[outIndex + 1]) : path.join(import.meta.dirname, '..', 'src', 'core', 'cost', 'prices.generated.ts');

  const problems = [];
  const warnings = [];
  const offers = {};
  const regions = {};
  let latest = '';
  for (const region of Object.keys(REGIONS)) regions[region] = {};

  for (const o of OFFERS) {
    for (const [region, prefix] of Object.entries(REGIONS)) {
      const url = `${HOST}/offers/v1.0/aws/${o.offer}/current/${region}/index.json`;
      let file;
      try {
        file = await downloadJson(url);
      } catch (e) {
        if (o.required) throw new Error(`Could not download ${url}: ${e.message}`);
        warnings.push(`${o.section} is left out of ${region}: ${e.message}`);
        continue;
      }
      process.stderr.write(`  ${o.offer} ${region}: version ${file.version}, published ${file.publicationDate}\n`);
      const local = [];
      const section = {};
      for (const [name, spec] of Object.entries(o.prices)) {
        const price = extract(file, spec, prefix, local, `${region} ${o.section}.${name}`);
        if (price) section[name] = price;
      }
      if (local.length > 0) {
        if (o.required) problems.push(...local);
        else warnings.push(`${o.section} is left out of ${region}: ${local.join('; ')}`);
        continue;
      }
      regions[region][o.section] = section;
      const published = String(file.publicationDate || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(published)) problems.push(`${o.offer} ${region}: no publication date`);
      if (published > latest) latest = published;
      const known = offers[o.offer];
      if (!known || published > known.publicationDate) offers[o.offer] = { version: String(file.version), publicationDate: published, url: `${HOST}/offers/v1.0/aws/${o.offer}/current/<region>/index.json` };
    }
  }

  for (const w of warnings) process.stderr.write(`warning: ${w}\n`);
  if (problems.length > 0) {
    process.stderr.write(`Nothing was written. The price list did not have what was expected:\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
    process.exit(1);
  }

  const data = {
    date: latest,
    currency: 'USD',
    source: 'aws-price-list',
    verified: true,
    note: 'On-demand prices from the AWS Price List Bulk API. First tier that is not free; free tiers and volume discounts are not modelled.',
    offers,
    regions,
  };
  const text = render(data);
  if (dryRun) {
    process.stdout.write(text);
    return;
  }
  const before = fs.existsSync(out) ? fs.readFileSync(out, 'utf-8') : undefined;
  if (before !== undefined && sameExceptDates(before, data)) {
    process.stderr.write(`No change: ${path.relative(process.cwd(), out)} has the prices of the current price lists (the newest is of ${latest}).\n`);
    return;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  process.stderr.write(`Wrote ${path.relative(process.cwd(), out)} (price list of ${latest}).\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main().catch((e) => {
    process.stderr.write(`update-prices failed: ${e.message}\nNothing was written.\n`);
    process.exit(1);
  });
}
