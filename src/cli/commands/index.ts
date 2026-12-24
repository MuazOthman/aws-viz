import type { Command } from '../command';
import { coreCommands } from './core';

/** Every command of the CLI. A new command is a file in this folder, added to this list. */
export const commands: Command[] = [...coreCommands];
