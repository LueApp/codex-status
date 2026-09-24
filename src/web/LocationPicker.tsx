import { useEffect, useRef, useState } from 'react';

type Location = { path: string; count: number };

function LocationDialog({
  locations,
  value,
  onChange,
  onClose,
  kind,
}: {
  locations: Location[];
  value: string;
  onChange: (path: string) => void;
  onClose: () => void;
  kind: 'sessions' | 'tasks';
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  useEffect(() => {
    dialog.current?.showModal();
    searchInput.current?.focus();
  }, []);
  const matches = locations.filter((location) =>
    location.path.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  const choose = (path: string) => {
    onChange(path);
    dialog.current?.close();
  };
  return (
    <dialog
      ref={dialog}
      className="location-dialog"
      aria-labelledby="location-picker-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current.close();
      }}
    >
      <div className="location-dialog-body">
        <div className="location-picker-heading">
          <h2 id="location-picker-title">
            Choose a {kind === 'tasks' ? 'task' : 'session'} location
          </h2>
          <button aria-label="Close location picker" onClick={() => dialog.current?.close()}>
            ✕
          </button>
        </div>
        <p>
          Locations with {kind === 'tasks' ? 'tasks in this view' : 'saved sessions'} on the
          selected machines.
        </p>
        <input
          ref={searchInput}
          aria-label="Search locations"
          placeholder="Find a folder by name or path…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <button className="location-option" aria-pressed={!value} onClick={() => choose('')}>
          <span>All locations</span>
          <span>
            {locations.reduce((sum, location) => sum + location.count, 0)} {kind}
          </span>
        </button>
        <div
          className="location-options"
          aria-label={`${kind === 'tasks' ? 'Task' : 'Saved session'} locations`}
        >
          {matches.map((location) => (
            <button
              key={location.path}
              className="location-option"
              aria-pressed={value === location.path}
              onClick={() => choose(location.path)}
            >
              <span className="location-option-path">
                <strong>
                  {location.path.split(/[\\/]/).filter(Boolean).at(-1) || location.path}
                </strong>
                <span>{location.path}</span>
              </span>
              <span>
                {location.count} {kind}
              </span>
            </button>
          ))}
          {matches.length === 0 && (
            <p role="status">
              {locations.length
                ? 'No locations match your search.'
                : 'No saved locations available.'}
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function LocationPicker({
  locations,
  value,
  onChange,
  disabled = false,
  kind = 'sessions',
}: {
  locations: Location[];
  value: string;
  onChange: (path: string) => void;
  disabled?: boolean;
  kind?: 'sessions' | 'tasks';
}) {
  const [open, setOpen] = useState(false);
  return (
    <section
      className="session-location-picker"
      aria-label={kind === 'tasks' ? 'Task location' : 'Session location'}
    >
      <div>
        <span className="eyebrow">LOCATION</span>
        <p>{value || 'All locations'}</p>
      </div>
      <button disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        Choose location
      </button>
      {value && <button onClick={() => onChange('')}>Clear location</button>}
      {open && (
        <LocationDialog
          kind={kind}
          locations={locations}
          value={value}
          onChange={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
}
