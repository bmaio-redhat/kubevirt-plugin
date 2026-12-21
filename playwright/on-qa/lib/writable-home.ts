import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * playwright-cli (playwright-core serverRegistry) mkdir's
 * `$XDG_CACHE_HOME` or `$HOME/.cache`. Jenkins agents often set
 * HOME=/home/jenkins which is not writable for the container user.
 */
export function ensureWritableOnQaHome(): void {
  const home = process.env.HOME || os.homedir();
  try {
    fs.mkdirSync(path.join(home, '.cache'), { recursive: true });
    if (!process.env.XDG_CACHE_HOME) {
      process.env.XDG_CACHE_HOME = path.join(home, '.cache');
    }
    return;
  } catch {
    // fall through
  }

  const fallback = path.join(process.env.WORKSPACE || process.cwd(), '.on-qa-home');
  fs.mkdirSync(path.join(fallback, '.cache'), { recursive: true });
  fs.mkdirSync(path.join(fallback, '.config'), { recursive: true });
  process.env.HOME = fallback;
  process.env.XDG_CACHE_HOME = path.join(fallback, '.cache');
  process.env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(fallback, '.config');
}
