import { useEffect, useRef, useState } from 'react';
import { api, connectionScope } from './transport.js';
import type { DirectoryListing } from '../shared/directories.js';
import { recentDirectories } from './recent-directories.js';
import { completeDirectory, completionQuery } from './directory-completion.js';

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
  const completionRequest = useRef<AbortController | null>(null);
  const currentValue = useRef(value);
  currentValue.current = value;
  const [matches, setMatches] = useState<DirectoryListing['folders']>([]);
  const recent = !sessionId ? recentDirectories(connectionScope()) : [];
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
  useEffect(
    () => () => {
      request.current?.abort();
      completionRequest.current?.abort();
    },
    [],
  );
  const complete = async () => {
    const typed = currentValue.current;
    const query = completionQuery(typed);
    if (!query) return;
    completionRequest.current?.abort();
    const abort = new AbortController();
    completionRequest.current = abort;
    setError('');
    try {
      const listing = await api<DirectoryListing>('/api/directories', {
        method: 'POST',
        signal: abort.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: query.parent }),
      });
      if (abort.signal.aborted || currentValue.current !== typed) return;
      const result = completeDirectory(typed, listing);
      setMatches(result.matches.length > 1 ? result.matches : []);
      if (result.value !== typed) onChange(result.value);
    } catch (cause) {
      if (!abort.signal.aborted && currentValue.current === typed) setError((cause as Error).message);
    }
  };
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
          onChange={(e) => {
            completionRequest.current?.abort();
            setMatches([]);
            onChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Tab' && canBrowse && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void complete();
            }
          }}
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
          : canBrowse
            ? 'Choose an existing project folder on this machine. Press Tab to complete a path.'
            : 'Choose an existing project folder on this machine.'}
      </small>
      {matches.length > 1 && (
        <div className="directory-suggestions" aria-label="Matching folders">
          {matches.map((folder) => (
            <button
              key={folder.path}
              type="button"
              disabled={disabled}
              onClick={() => {
                setMatches([]);
                onChange(`${folder.path}/`);
              }}
            >
              {folder.name}/
            </button>
          ))}
        </div>
      )}
      {error && !open && <p className="warning" role="alert">{error}</p>}
      {recent.length > 0 && (
        <div className="recent-directories" aria-label="Recent locations">
          <span>Recent locations</span>
          {recent.map((path) => (
            <button key={path} type="button" disabled={disabled} title={path} onClick={() => onChange(path)}>
              {path}
            </button>
          ))}
        </div>
      )}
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
