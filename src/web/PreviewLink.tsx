import { useState, type ReactNode } from 'react';
import { localhostURL, type PreviewOpened } from '../shared/preview.js';
import { useApiClient } from './ApiContext.js';

export function PreviewLink({ href, children }: { href: string; children: ReactNode }) {
  const client = useApiClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [preview, setPreview] = useState<PreviewOpened | null>(null);
  const url = localhostURL(href);
  if (!url || !client.canPreview?.() || !client.openPreview)
    return (
      <a href={href} target={href.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">
        {children}
      </a>
    );
  return (
    <span className="preview-link">
      <button
        type="button"
        disabled={busy || !client.isAvailable()}
        title={`Open ${url.href} on this session’s PC`}
        onClick={async () => {
          const popup = window.open('about:blank', '_blank');
          if (!popup) {
            setError('Allow pop-ups for this site, then open the preview again.');
            return;
          }
          popup.opener = null;
          popup.document.title = 'Opening private preview';
          popup.document.body.textContent = 'Connecting to the session’s PC…';
          if (preview && preview.expiresAt > Date.now()) {
            popup.location.replace(preview.pageUrl);
            return;
          }
          setBusy(true);
          setError('');
          try {
            const opened = await client.openPreview!(url.href);
            setPreview(opened);
            popup.location.replace(opened.url);
          } catch (cause) {
            popup.close();
            setError((cause as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {children}{' '}
        <span className="preview-link-label">{busy ? 'Opening…' : 'Open preview ↗'}</span>
      </button>
      {preview && (
        <button
          className="preview-close"
          type="button"
          disabled={busy}
          title={`Close the preview on ${preview.machine}`}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await client.closePreview?.(preview.id);
              setPreview(null);
            } catch (cause) {
              setError((cause as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Stop preview
        </button>
      )}
      {error && (
        <span className="warning" role="alert">
          {error}{' '}
          <a href="/guide.html#remote-previews" target="_blank" rel="noopener noreferrer">
            Preview setup
          </a>
        </span>
      )}
    </span>
  );
}
