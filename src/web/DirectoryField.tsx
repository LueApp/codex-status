import { useEffect, useRef, useState } from 'react';
import { api } from './transport.js';
import type { DirectoryListing } from '../shared/directories.js';

export function DirectoryField({
  value,
  onChange,
  sessionId,
  onSaved,
  canBrowse,
  machine,
  disabled,
}: {
  value: string;
  onChange: (path: string) => void;
  sessionId?: string;
  onSaved: (path: string) => void;
  canBrowse: boolean;
  machine: string;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false),
    [listing, setListing] = useState<DirectoryListing | null>(null);
  const [browsePath, setBrowsePath] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!sessionId || !canBrowse) return;
    const abort = new AbortController();
    api<{ path: string }>('/api/session-location', {
      method: 'POST',
      signal: abort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
      .then((result) => {
        if (!abort.signal.aborted) onSaved(result.path);
      })
      .catch(() => {
        /* An explicit override still works if saved metadata is unavailable. */
      });
    return () => abort.abort();
  }, [sessionId, canBrowse, onSaved]);
  useEffect(() => () => request.current?.abort(), []);
  const load = async (path?: string) => {
    request.current?.abort();
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setError('');
    setListing(null);
    try {
      const result = await api<DirectoryListing>('/api/directories', {
        method: 'POST',
        signal: abort.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path || undefined }),
      });
      if (!abort.signal.aborted) {
        setListing(result);
        setBrowsePath(result.path);
      }
    } catch (cause) {
      if (!abort.signal.aborted) setError((cause as Error).message);
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  return (
    <section className="directory-field">
      <label>
        Start in · {machine}
        <input
          aria-label="Working directory"
          required={!sessionId}
          disabled={disabled}
          maxLength={4000}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={
            sessionId
              ? 'Saved session folder (or enter an override)'
              : '/absolute/path/on/the/connected/machine'
          }
        />
      </label>
      <small>
        {sessionId
          ? 'The saved folder is reused unless you change it.'
          : 'Choose an existing project folder on this machine.'}
      </small>
      {canBrowse && (
        <button
          type="button"
          className="browse-button"
          disabled={disabled}
          onClick={() => {
            setOpen(!open);
            if (!open) {
              setBrowsePath(value);
              void load(value);
            }
          }}
        >
          {open ? 'Close folder browser' : 'Browse folders'}
        </button>
      )}
      {!canBrowse && (
        <small>Enter a full path. Update the machine service to browse folders.</small>
      )}
      {open && (
        <div className="folder-browser" aria-label="Folders on connected machine">
          <div className="folder-address">
            <input
              aria-label="Browse path"
              value={browsePath}
              disabled={disabled}
              onChange={(e) => setBrowsePath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void load(browsePath);
                }
              }}
            />
            <button type="button" disabled={disabled || busy} onClick={() => void load(browsePath)}>
              Go
            </button>
          </div>
          <div className="folder-actions">
            <button type="button" disabled={disabled || busy} onClick={() => void load()}>
              Home
            </button>
            <button
              type="button"
              disabled={disabled || busy || !listing?.parent}
              onClick={() => void load(listing!.parent!)}
            >
              Parent folder
            </button>
          </div>
          {busy && <p role="status">Loading folders…</p>}
          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          {listing && (
            <>
              <p className="folder-current">{listing.path}</p>
              <ul>
                {listing.folders.map((folder) => (
                  <li key={folder.path}>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => void load(folder.path)}
                    >
                      {folder.name}/
                    </button>
                  </li>
                ))}
              </ul>
              {listing.folders.length === 0 && <p>No subfolders. You can select this folder.</p>}
              {listing.truncated && (
                <small>
                  Listing limited to 100 folders and 1,000 entries. Enter a full path to reach
                  another folder.
                </small>
              )}
              <button
                type="button"
                className="primary-button"
                disabled={disabled || busy}
                onClick={() => {
                  onChange(listing.path);
                  setOpen(false);
                }}
              >
                Use this folder
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
