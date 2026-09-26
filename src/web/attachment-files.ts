import { UPLOAD_COUNT, UPLOAD_LIMIT } from '../shared/uploads.js';

export interface SelectedFile {
  file: File;
  relativePath?: string;
}
export const attachmentLimitMessage =
  'Choose up to 8 files totaling 4 MiB or less (including files inside folders).';

export const folderPasteHelp =
  'The browser did not provide readable clipboard files or folders. Use Attach folder or drag the folder here instead. Pasting a path does not upload its contents.';

// Ordinary text paste must remain ordinary text, including paths in a prompt.
export function clipboardFiles(transfer: DataTransfer, count = UPLOAD_COUNT, limit = UPLOAD_LIMIT) {
  if (
    !Array.from(transfer.items ?? []).some((item) => item.kind === 'file') &&
    !transfer.files.length
  )
    return null;
  return droppedFiles(transfer, count, limit).catch((error: unknown) => {
    if (
      error instanceof DOMException ||
      (error instanceof Error && /Could not read/.test(error.message))
    )
      throw new Error(folderPasteHelp);
    throw error;
  });
}

export function unreadableClipboardFiles(transfer: DataTransfer) {
  const types = Array.from(transfer.types);
  return (
    !types.length ||
    types.includes('Files') ||
    types.includes('x-special/gnome-copied-files') ||
    /^file:\/\//im.test(transfer.getData('text/uri-list') || transfer.getData('text/plain'))
  );
}

// Capture entries during the drop/paste event: the browser clears DataTransfer afterward.
export function droppedFiles(
  transfer: DataTransfer,
  count = UPLOAD_COUNT,
  limit = UPLOAD_LIMIT,
): Promise<SelectedFile[]> {
  const entries = Array.from(transfer.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
  if (!entries.length) return Promise.resolve(Array.from(transfer.files).map((file) => ({ file })));
  return collect();
  async function collect() {
    const files: SelectedFile[] = [];
    let bytes = 0,
      visited = 0;
    function add(file: File, relativePath?: string) {
      bytes += file.size;
      if (files.length >= count || bytes > limit)
        throw new Error(`Choose up to ${count} files totaling ${limit / 1024 / 1024} MiB or less.`);
      files.push({ file, relativePath });
    }
    async function visit(entry: FileSystemEntry, parent = '', depth = 0): Promise<void> {
      if (++visited > 10000 || depth > 32)
        throw new Error('This folder has too many nested entries. Select a smaller folder.');
      const path = parent + entry.name;
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject),
        );
        add(file, parent ? path : undefined);
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        while (true) {
          const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
            reader.readEntries(resolve, reject),
          );
          if (!batch.length) break;
          for (const child of batch) await visit(child, path + '/', depth + 1);
        }
      }
    }
    for (const { entry, file } of entries) {
      if (entry) await visit(entry);
      else if (file) add(file);
      else throw new Error('Could not read the transferred item. Try Attach folder instead.');
    }
    if (!files.length)
      throw new Error('The folder contains no files. Empty folders are not attached.');
    return files;
  }
}
