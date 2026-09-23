import { useRef, useState, type ReactNode } from 'react';
import {
  ATTACHMENT_COUNT,
  ATTACHMENT_LIMIT,
  attachmentBytes,
  isImageAttachment,
  type Attachment,
} from '../shared/attachments.js';

export function Attachments({
  items,
  onChange,
  onReading,
  disabled,
  children,
}: {
  items: Attachment[];
  onChange: (items: Attachment[]) => void;
  onReading: (value: boolean) => void;
  disabled: boolean;
  children: ReactNode;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const reading = useRef(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function add(files: File[]) {
    if (disabled || reading.current || !files.length) return;
    setError('');
    if (
      items.length + files.length > ATTACHMENT_COUNT ||
      items.reduce((n, item) => n + attachmentBytes(item.data), 0) +
        files.reduce((n, file) => n + file.size, 0) >
        ATTACHMENT_LIMIT
    ) {
      setError('Choose up to 8 files totaling 4 MiB or less.');
      return;
    }
    reading.current = true;
    setLoading(true);
    onReading(true);
    try {
      const additions = await Promise.all(
        files.map(
          (file) =>
            new Promise<Attachment>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () =>
                resolve({
                  name: file.name,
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
      setError((cause as Error).message);
    } finally {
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
        void add(Array.from(event.dataTransfer.files));
      }}
      onPaste={(event) => {
        const files = Array.from(event.clipboardData.files);
        if (files.length) {
          event.preventDefault();
          void add(files);
        }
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
        <button type="button" onClick={() => picker.current?.click()}>
          Attach images or files
        </button>
        <small>Drop files here or paste an image. Up to 8 files, 4 MiB total.</small>
        {items.length > 0 && (
          <ul className="attachment-list">
            {items.map((item, index) => (
              <li key={index}>
                {isImageAttachment(item) && (
                  <img src={`data:${item.type};base64,${item.data}`} alt="" />
                )}
                <span>
                  {item.name} <small>{Math.ceil(attachmentBytes(item.data) / 1024)} KiB</small>
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${item.name}`}
                  onClick={() => onChange(items.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      {loading && <small role="status">Reading attachments…</small>}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
