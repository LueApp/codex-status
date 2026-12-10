import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ATTACHMENT_COUNT,
  attachmentPathSchema,
  ATTACHMENT_LIMIT,
  attachmentBytes,
  isImageAttachment,
  type Attachment,
} from '../shared/attachments.js';

import {
  droppedFiles,
  clipboardFiles,
  unreadableClipboardFiles,
  folderPasteHelp,
  attachmentLimitMessage,
  type SelectedFile,
} from './attachment-files.js';

import { UPLOAD_COUNT, UPLOAD_LIMIT, type UploadedTransfer } from '../shared/uploads.js';
import { uploadTransfer, cancelTransfer } from './upload-transfer.js';
import { useApiClient } from './ApiContext.js';

export function Attachments({
  canUpload,
  uploads,
  retainedUploads,
  onUploaded,
  items,
  onChange,
  onReading,
  disabled,
  children,
}: {
  canUpload: boolean;
  uploads: UploadedTransfer[];
  retainedUploads?: UploadedTransfer[];
  onUploaded: (uploads: UploadedTransfer[]) => void;
  items: Attachment[];
  onChange: (items: Attachment[]) => void;
  onReading: (value: boolean) => void;
  disabled: boolean;
  children: ReactNode;
}) {
  const client = useApiClient();
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const reading = useRef(false);
  const transfer = useRef<AbortController | null>(null);
  const previewUrls = useRef(new Set<string>());
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  const [progress, setProgress] = useState('');
  useEffect(
    () => () => {
      transfer.current?.abort();
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
    },
    [],
  );
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function add(source: File[] | Promise<SelectedFile[]>) {
    if (disabled || reading.current) return;
    reading.current = true;
    setLoading(true);
    onReading(true);
    setError('');
    if (canUpload) transfer.current = new AbortController();
    try {
      const files = Array.isArray(source)
        ? source.map((file) => ({ file, relativePath: file.webkitRelativePath || undefined }))
        : await source;
      if (!files.length) return;
      if (canUpload) {
        if (uploads.length >= 8)
          throw new Error('Up to eight transfers can be attached to a message.');
        if (
          files.length > UPLOAD_COUNT ||
          files.reduce((sum, item) => sum + item.file.size, 0) > UPLOAD_LIMIT
        )
          throw new Error('Choose up to 1,000 files totaling 256 MiB or less per transfer.');
        const controller = transfer.current!;
        controller.signal.throwIfAborted();
        const paths = new Set<string>();
        for (const { file, relativePath } of files) {
          const path = relativePath ?? file.name;
          if (!attachmentPathSchema.safeParse(path).success)
            throw new Error('A file path is unsupported or too long. Rename it and try again.');
          if (paths.has(path))
            throw new Error(`Duplicate path: ${path}. Select these files separately.`);
          paths.add(path);
        }
        setProgress('Preparing transfer…');
        const result = await uploadTransfer(
          files,
          controller.signal,
          (bytes, total) => {
            setProgress(
              `Uploading: ${Math.floor((bytes / Math.max(total, 1)) * 100)}% · ${(bytes / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MiB`,
            );
          },
          client,
        );
        if (controller.signal.aborted) {
          void cancelTransfer(result.id, client).catch(() => {});
          return;
        }
        const urls = files
          .filter(({ file }) => isImageAttachment(file) && file.size <= ATTACHMENT_LIMIT)
          .slice(0, 8)
          .map(({ file }) => {
            const url = URL.createObjectURL(file);
            previewUrls.current.add(url);
            return url;
          });
        setPreviews((previous) => ({ ...previous, [result.id]: urls }));
        onUploaded([...uploads, result]);
        return;
      }
      if (
        items.length + files.length > ATTACHMENT_COUNT ||
        items.reduce((n, item) => n + attachmentBytes(item.data), 0) +
          files.reduce((n, item) => n + item.file.size, 0) >
          ATTACHMENT_LIMIT
      )
        throw new Error(attachmentLimitMessage);
      const paths = new Set(items.map((item) => item.relativePath).filter(Boolean));
      for (const { relativePath } of files) {
        if (!relativePath) continue;
        if (!attachmentPathSchema.safeParse(relativePath).success)
          throw new Error(
            'A folder path is unsupported or too long. Rename it or attach individual files.',
          );
        if (paths.has(relativePath))
          throw new Error(`Already attached: ${relativePath}. Remove it before adding it again.`);
        paths.add(relativePath);
      }
      const additions = await Promise.all(
        files.map(
          ({ file, relativePath }) =>
            new Promise<Attachment>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () =>
                resolve({
                  name: file.name,
                  ...(relativePath ? { relativePath } : {}),
                  type: file.type,
                  data: String(reader.result).split(',')[1] ?? '',
                });
              reader.onerror = () =>
                reject(new Error(`Could not read ${file.name}. Try selecting it again.`));
              reader.readAsDataURL(file);
            }),
        ),
      );
      onChange([...items, ...additions]);
    } catch (cause) {
      setError(
        transfer.current?.signal.aborted
          ? 'Transfer cancelled. Select the files to try again.'
          : (cause as Error).message,
      );
    } finally {
      transfer.current = null;
      setProgress('');
      reading.current = false;
      setLoading(false);
      onReading(false);
    }
  }
  return (
    <div
      className="attachment-area"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (!disabled && !reading.current)
          void add(
            droppedFiles(
              event.dataTransfer,
              canUpload ? UPLOAD_COUNT : ATTACHMENT_COUNT,
              canUpload ? UPLOAD_LIMIT : ATTACHMENT_LIMIT,
            ),
          );
      }}
      onPaste={(event) => {
        if (disabled || reading.current) return;
        const files = clipboardFiles(
          event.clipboardData,
          canUpload ? UPLOAD_COUNT : ATTACHMENT_COUNT,
          canUpload ? UPLOAD_LIMIT : ATTACHMENT_LIMIT,
        );
        if (files) {
          event.preventDefault();
          void add(files);
        } else if (unreadableClipboardFiles(event.clipboardData)) setError(folderPasteHelp);
      }}
    >
      <fieldset disabled={disabled || loading}>
        {children}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Choose attachments"
          onChange={(event) => {
            void add(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <input
          ref={folderPicker}
          type="file"
          hidden
          multiple
          aria-label="Choose folder"
          {...{ webkitdirectory: '' }}
          onChange={(event) => {
            void add(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <div className="attachment-actions">
          <button type="button" onClick={() => picker.current?.click()}>
            Attach images or files
          </button>
          <button type="button" onClick={() => folderPicker.current?.click()}>
            Attach folder
          </button>
        </div>
        <details className="attachment-help">
          <summary>
            {canUpload ? 'Up to 1,000 files · 256 MiB per transfer' : 'Up to 8 files · 4 MiB total'}
          </summary>
          <small>
            {canUpload
              ? 'Files transfer to the connected machine; your message references their saved location. Up to 1,000 files / 256 MiB per transfer. Remote transfer quotas also apply.'
              : 'Drop files or folders here, or paste an image. Up to 8 files, 4 MiB total, including folder contents.'}{' '}
            Drop files or folders here, or paste files and images. Folder paste works only when your
            browser provides directory contents; otherwise use Attach folder or drag-and-drop. Empty
            folders are omitted.
          </small>
        </details>
        {uploads.map((upload) => (
          <div className="uploaded-transfer" key={upload.id}>
            <strong>
              Uploaded · {upload.files.length} {upload.files.length === 1 ? 'file' : 'files'} ·{' '}
              {(upload.files.reduce((sum, file) => sum + file.size, 0) / 1024 / 1024).toFixed(1)}{' '}
              MiB
            </strong>
            <div className="upload-previews">
              {previews[upload.id]?.map((url) => (
                <img key={url} src={url} alt="Uploaded image preview" />
              ))}
            </div>
            <label>
              Saved location on the connected machine
              <input
                aria-label="Saved upload location"
                readOnly
                value={upload.url}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <small>
              This location is accessible on that machine. Unsent uploads expire after 24 hours.
            </small>
            <details>
              <summary>Files</summary>
              <ul>
                {upload.files.map((file) => (
                  <li key={file.path}>{file.path}</li>
                ))}
              </ul>
            </details>
            <button
              type="button"
              aria-label={`Remove transfer ${upload.id}`}
              onClick={() => {
                onUploaded(uploads.filter((item) => item.id !== upload.id));
                for (const url of previews[upload.id] ?? []) {
                  URL.revokeObjectURL(url);
                  previewUrls.current.delete(url);
                }
                setPreviews((previous) => {
                  const next = { ...previous };
                  delete next[upload.id];
                  return next;
                });
                if (retainedUploads?.some((item) => item.id === upload.id)) return;
                void cancelTransfer(upload.id, client).catch(() =>
                  setError(
                    'Removed from this message. The stored transfer will expire if it has not been used.',
                  ),
                );
              }}
            >
              Remove transfer
            </button>
          </div>
        ))}
        {items.length > 0 && (
          <ul className="attachment-list">
            {items.map((item, index) => (
              <li key={index}>
                {isImageAttachment(item) && (
                  <img src={`data:${item.type};base64,${item.data}`} alt="" />
                )}
                <span>
                  {item.relativePath ?? item.name}{' '}
                  <small>{Math.ceil(attachmentBytes(item.data) / 1024)} KiB</small>
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${item.relativePath ?? item.name}`}
                  onClick={() => onChange(items.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      {loading && (
        <div role="status">
          <small>{progress || 'Reading attachments…'}</small>
          {canUpload && (
            <button type="button" onClick={() => transfer.current?.abort()}>
              Cancel transfer
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
