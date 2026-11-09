import { request, api } from './transport.js';
import { UPLOAD_CHUNK, type UploadedTransfer } from '../shared/uploads.js';
import type { SelectedFile } from './attachment-files.js';
import type { ApiClient } from './api-client.js';
type TransferClient = Pick<ApiClient, 'api' | 'request'>;
const defaultClient = { api, request };

async function post<T>(
  path: string,
  body: unknown,
  signal: AbortSignal,
  client: TransferClient,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await client.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      });
      const result = await response.json();
      if (response.ok) return result;
      if (response.status < 500 || attempt >= 2)
        throw new TransferError(result.error ?? 'Upload failed');
    } catch (error) {
      if (signal.aborted || error instanceof TransferError || attempt >= 2) throw error;
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        1000 * (attempt + 1),
      );
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}
class TransferError extends Error {}
export async function cancelTransfer(id: string, client: TransferClient = defaultClient) {
  return client.api(`/api/uploads/${id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
}
export async function uploadTransfer(
  files: SelectedFile[],
  signal: AbortSignal,
  progress: (bytes: number, total: number) => void,
  client: TransferClient = defaultClient,
): Promise<UploadedTransfer> {
  const id = crypto.randomUUID();
  const total = files.reduce((sum, item) => sum + item.file.size, 0);
  try {
    const created = await post<{ offsets: number[] }>(
      '/api/uploads',
      {
        id,
        files: files.map(({ file, relativePath }) => ({
          path: relativePath ?? file.name,
          type: file.type,
          size: file.size,
        })),
      },
      signal,
      client,
    );
    let done = 0;
    progress(done, total);
    for (const [index, { file }] of files.entries()) {
      let offset = created.offsets[index];
      done += offset;
      while (offset < file.size) {
        signal.throwIfAborted();
        const end = Math.min(offset + UPLOAD_CHUNK, file.size);
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
          reader.readAsDataURL(file.slice(offset, end));
        });
        const result = await post<{ offset: number }>(
          `/api/uploads/${id}/chunk`,
          { index, offset, data },
          signal,
          client,
        );
        if (result.offset !== end)
          throw new TransferError('Unexpected upload offset. Select the files again.');
        done += end - offset;
        offset = end;
        progress(done, total);
      }
    }
    return await post<UploadedTransfer>(`/api/uploads/${id}/finish`, {}, signal, client);
  } catch (error) {
    // Cancellation is best effort; abandoned transfers also expire on the service.
    void cancelTransfer(id, client).catch(() => {});
    throw error;
  }
}
