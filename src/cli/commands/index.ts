import type { Command } from '../command.js';
import { commands as ciCommands } from './ci.js';
import { coreCommands } from './core.js';
import { commands as costCommands } from './cost.js';
import { commands as driftCommands } from './drift.js';
import { commands as extraCommands } from './extras.js';
import { commands as importCommands } from './import.js';
import { commands as liveCommands } from './live.js';
import { commands as mcpCommands } from './mcp.js';
import { commands as pipelineCommands } from './pipeline.js';
import { commands as renderCommands } from './render.js';
import { commands as reviewCommands } from './review.js';
import { commands as simulateCommands } from './simulate.js';
import { commands as switchCommands } from './switch.js';

/** Every command of the CLI. A new command is a file in this folder, added to this list. */
export const commands: Command[] = [...coreCommands, ...reviewCommands, ...renderCommands, ...costCommands, ...importCommands, ...driftCommands, ...simulateCommands, ...mcpCommands, ...ciCommands, ...pipelineCommands, ...extraCommands, ...switchCommands, ...liveCommands];
