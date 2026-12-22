import { access, opendir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DirectoryListing } from '../shared/directories.js';

export class DirectoryError extends Error {}
export async function workingDirectory(input: string, allowRelative = false) {
  if (!input || input.length > 4000 || input.includes('\0'))
    throw new DirectoryError('Enter a folder path on the connected machine.');
  const expanded =
    input === '~' ? homedir() : /^~[\\/]/.test(input) ? join(homedir(), input.slice(2)) : input;
  if (!allowRelative && !isAbsolute(expanded))
    throw new DirectoryError(
      'Use an absolute folder path, or ~/ for the connected machine’s home folder.',
    );
  try {
    const path = await realpath(resolve(expanded));
    if (path.length > 4000)
      throw new DirectoryError('The resolved folder path is too long. Choose a shorter path.');
    if (!(await stat(path)).isDirectory())
      throw new DirectoryError('The selected path is a file. Choose a folder.');
    await access(path, constants.R_OK | constants.X_OK);
    return path;
  } catch (error) {
    if (error instanceof DirectoryError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new DirectoryError(
      code === 'ENOENT' || code === 'ENOTDIR'
        ? 'That folder does not exist on the connected machine.'
        : 'That folder cannot be accessed by the service on the connected machine.',
    );
  }
}

export async function listDirectories(
  input = homedir(),
  options?: { include: (name: string) => boolean; physicalOnly: boolean; limit: number },
): Promise<DirectoryListing> {
  const path = await workingDirectory(input);
  const limit = options?.limit ?? 100;
  const folders: DirectoryListing['folders'] = [];
  let scanned = 0,
    truncated = false;
  try {
    const dir = await opendir(path);
    for await (const entry of dir) {
      if (++scanned > 1000) {
        truncated = true;
        break;
      }
      if (options && !options.include(entry.name)) continue;
      const child = join(path, entry.name);
      let directory = entry.isDirectory();
      if (!options?.physicalOnly && entry.isSymbolicLink()) {
        try {
          directory = (await stat(child)).isDirectory();
        } catch {
          directory = false;
        }
      }
      if (directory && child.length <= 4000) folders.push({ name: entry.name, path: child });
      if (folders.length > limit) {
        truncated = true;
        break;
      }
    }
  } catch {
    throw new DirectoryError('Cannot list this folder. Enter a different path or go to Home.');
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path,
    parent: dirname(path) === path ? null : dirname(path),
    folders: folders.slice(0, limit),
    truncated,
  };
}
