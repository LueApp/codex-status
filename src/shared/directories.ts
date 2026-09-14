export interface DirectoryListing {
  path: string;
  parent: string | null;
  folders: { name: string; path: string }[];
  truncated: boolean;
}
