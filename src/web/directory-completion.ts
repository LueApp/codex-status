import type { DirectoryListing } from '../shared/directories.js';

export function completionQuery(value: string) {
  if (value === '~') return { parent: '~', prefix: '' };
  const slash = value.lastIndexOf('/');
  if (slash < 0) return null;
  return { parent: value.slice(0, slash + 1) || '/', prefix: value.slice(slash + 1) };
}

export function completeDirectory(value: string, listing: DirectoryListing) {
  const query = completionQuery(value);
  if (!query) return { value, matches: [] as DirectoryListing['folders'] };
  const matches = listing.folders.filter((folder) => folder.name.startsWith(query.prefix));
  if (matches.length === 1) return { value: `${matches[0].path}/`, matches };
  if (matches.length < 2) return { value, matches };
  let prefix = matches[0].name;
  for (const folder of matches.slice(1)) {
    while (!folder.name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return {
    value:
      prefix.length > query.prefix.length ? `${listing.path.replace(/\/$/, '')}/${prefix}` : value,
    matches,
  };
}

export function completeKnownDirectory(value: string, paths: string[]) {
  const matches = [...new Set(paths.filter((path) => path.startsWith(value)))];
  if (matches.length === 1) return { value: `${matches[0].replace(/\/$/, '')}/`, matches };
  if (matches.length < 2) return { value, matches };
  let prefix = matches[0];
  for (const path of matches.slice(1))
    while (!path.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return { value: prefix.length > value.length ? prefix : value, matches };
}
