import { shareRecorded } from './lock.js';
import type { AppModel } from './model.js';

/**
 * The part of a model that aws-viz writes. A shape or arrow with `existing` only shows something the template
 * already has: it is reviewed, simulated, priced and drawn like any other, and nothing is ever written for it.
 * So everything that writes starts from this, and everything that looks at the architecture from the whole model.
 */
export function managedModel(model: AppModel): AppModel {
  const [resources, connections] = [model.resources.filter((r) => r.existing === undefined), model.connections.filter((c) => c.existing === undefined)];
  if (resources.length === model.resources.length && connections.length === model.connections.length) return model;
  const out: AppModel = { ...model, resources, connections };
  shareRecorded(model, out);
  return out;
}

/** The model without the arrows that stand for something that is gone from the template: nothing goes along them. */
export function withoutMissing(model: AppModel): AppModel {
  if (!model.connections.some((c) => c.missing)) return model;
  const out: AppModel = { ...model, connections: model.connections.filter((c) => !c.missing) };
  shareRecorded(model, out);
  return out;
}
