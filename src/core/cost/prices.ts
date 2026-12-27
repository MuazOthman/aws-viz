/**
 * Price data for cost estimates. The numbers live in `prices.generated.ts`, written by
 * `scripts/update-prices.js` from the public AWS price list, and ship with the package,
 * so an estimate needs no network and gives the same answer every time.
 */
import { GENERATED_PRICES } from './prices.generated.js';

/** One price, with where it came from so it can be checked against the price list. */
export interface Price {
  /** US dollars for one `unit`. */
  usd: number;
  /** The unit as AWS names it: 'Requests', 'GB-Mo', 'Lambda-GB-Second', ... */
  unit: string;
  /** SKU in the AWS price list, or 'manual' for a number entered by hand. */
  sku: string;
  /** Offer code and the filter that found the product. */
  filter: string;
  description?: string;
}

export interface RegionPrices {
  lambda: { request: Price; gbSecond: Price; requestArm: Price; gbSecondArm: Price };
  dynamodb: { readRequestUnit: Price; writeRequestUnit: Price; rcuHour: Price; wcuHour: Price; storageGbMonth: Price };
  s3: { storageGbMonth: Price; putRequest: Price; getRequest: Price };
  sqs: { standardRequest: Price; fifoRequest: Price };
  sns: { publish: Price; fifoPublish: Price; lambdaDelivery: Price; sqsDelivery: Price; httpDelivery: Price };
  eventBridge: { customEvent: Price; scheduledInvocation: Price };
  apiGateway: { httpRequest: Price; restRequest: Price; webSocketMessage: Price; webSocketConnectionMinute: Price };
  /** Not used by the built-in kinds yet; present where AWS lists them. */
  stepFunctions?: { stateTransition: Price; expressRequest: Price; expressGbSecond: Price };
  kinesis?: { shardHour: Price; putPayloadUnit: Price; onDemandStreamHour: Price; onDemandIngestGb: Price; onDemandRetrievalGb: Price };
}

export interface PriceData {
  /** Publication date of the newest offer file used, YYYY-MM-DD. */
  date: string;
  currency: 'USD';
  /** 'manual' means the numbers were typed in, not read from the price list. */
  source: 'aws-price-list' | 'manual';
  /** False for numbers that have not been checked against the AWS price list. */
  verified: boolean;
  note?: string;
  /** The offer files the numbers came from. */
  offers: Record<string, { version: string; publicationDate: string; url: string }>;
  regions: Record<string, RegionPrices>;
}

/** Shown with every estimate made from prices that are not verified. */
export const UNVERIFIED_PRICES_WARNING = "Prices were entered by hand and have not been checked against AWS's price list.";

/** Every price the estimator reads. A region is usable only if it has all of them. */
export const REQUIRED_PRICES: { [S in keyof RegionPrices]?: string[] } = {
  lambda: ['request', 'gbSecond', 'requestArm', 'gbSecondArm'],
  dynamodb: ['readRequestUnit', 'writeRequestUnit', 'rcuHour', 'wcuHour', 'storageGbMonth'],
  s3: ['storageGbMonth', 'putRequest', 'getRequest'],
  sqs: ['standardRequest', 'fifoRequest'],
  sns: ['publish', 'fifoPublish', 'lambdaDelivery', 'sqsDelivery'],
  eventBridge: ['customEvent', 'scheduledInvocation'],
  apiGateway: ['httpRequest', 'webSocketMessage', 'webSocketConnectionMinute'],
};

/** The price data that ships with aws-viz. */
export function loadPrices(): PriceData {
  return GENERATED_PRICES;
}

/** Names such as 'lambda.gbSecond' that a region lacks or holds as something other than a price. */
export function missingPrices(data: PriceData, region: string): string[] {
  const prices = data.regions[region] as unknown as Record<string, Record<string, Price | undefined> | undefined> | undefined;
  const missing: string[] = [];
  for (const section of Object.keys(REQUIRED_PRICES).sort()) {
    for (const name of REQUIRED_PRICES[section as keyof RegionPrices] ?? []) {
      const p = prices?.[section]?.[name];
      if (!p || typeof p.usd !== 'number' || !Number.isFinite(p.usd) || p.usd < 0) missing.push(`${section}.${name}`);
    }
  }
  return missing;
}
