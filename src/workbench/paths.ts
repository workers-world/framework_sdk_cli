import { homedir } from 'node:os';
import { join } from 'node:path';

export const WORKBENCH_CACHE_DIRNAME = 'workbench';

export function workbenchCacheDir(home = homedir()): string {
    return join(home, '.cache', 'ww', WORKBENCH_CACHE_DIRNAME);
}

export function reviewInboxPath(home = homedir()): string {
    return join(workbenchCacheDir(home), 'review-inbox.json');
}

export function daemonPidPath(home = homedir()): string {
    return join(workbenchCacheDir(home), 'daemon.pid');
}

export function daemonSocketPath(home = homedir()): string {
    return join(workbenchCacheDir(home), 'daemon.sock');
}

export function daemonMetaPath(home = homedir()): string {
    return join(workbenchCacheDir(home), 'daemon.json');
}
