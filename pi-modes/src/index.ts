import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { registerModes } from './modes.ts';

export default function (pi: ExtensionAPI) {
  registerModes(pi, loadConfig(join(getAgentDir(), 'extensions', 'pi-modes')));
}
