import type { Command } from '../command';
import { commands as ciCommands } from './ci';
import { coreCommands } from './core';
import { commands as costCommands } from './cost';
import { commands as driftCommands } from './drift';
import { commands as extraCommands } from './extras';
import { commands as importCommands } from './import';
import { commands as liveCommands } from './live';
import { commands as mcpCommands } from './mcp';
import { commands as pipelineCommands } from './pipeline';
import { commands as renderCommands } from './render';
import { commands as reviewCommands } from './review';
import { commands as simulateCommands } from './simulate';
import { commands as switchCommands } from './switch';

/** Every command of the CLI. A new command is a file in this folder, added to this list. */
export const commands: Command[] = [...coreCommands, ...reviewCommands, ...renderCommands, ...costCommands, ...importCommands, ...driftCommands, ...simulateCommands, ...mcpCommands, ...ciCommands, ...pipelineCommands, ...extraCommands, ...switchCommands, ...liveCommands];
