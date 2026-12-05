import { homedir } from 'node:os';
import { join } from 'node:path';
import { commandName } from './branding.js';

export const defaultGrantStore = () => join(homedir(), `.${commandName}-grants`);
export const defaultRunStore = () => join(homedir(), `.${commandName}-runs`);
