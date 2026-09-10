import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(here, '..', '..');

// DATA_DIR can be overridden (used by the test suite to stay off the real state).
export const DATA_DIR = process.env.HAI_BOT_DATA_DIR
  ? path.resolve(process.env.HAI_BOT_DATA_DIR)
  : path.join(ROOT, 'data');

export const USER_DATA_DIR = path.join(DATA_DIR, 'user-data-dir');
export const STATE_PATH = path.join(DATA_DIR, 'state.json');
export const LOG_PATH = path.join(DATA_DIR, 'bot.log');

// CONFIG_PATH can be overridden too (test suite uses a throwaway file).
export const CONFIG_PATH = process.env.HAI_BOT_CONFIG
  ? path.resolve(process.env.HAI_BOT_CONFIG)
  : path.join(ROOT, 'config.json');
