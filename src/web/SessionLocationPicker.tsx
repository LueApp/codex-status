import { useEffect, useRef, useState } from 'react';

type Location = { path: string; count: number };

function LocationDialog({
  locations,
  value,
  onChange,
  onClose,
}: {
  locations: Location[];
  value: string;
  onChange: (path: string) => void;
  onClose: () => void;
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
          <h2 id="location-picker-title">Choose a session location</h2>
          <button aria-label="Close location picker" onClick={() => dialog.current?.close()}>
            ✕
          </button>
        </div>
        <p>Locations with saved sessions on the selected machines.</p>
        <input
          ref={searchInput}
          aria-label="Search locations"
          placeholder="Find a folder by name or path…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <button className="location-option" aria-pressed={!value} onClick={() => choose('')}>
          <span>All locations</span>
          <span>{locations.reduce((sum, location) => sum + location.count, 0)} sessions</span>
        </button>
        <div className="location-options" aria-label="Saved session locations">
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
              <span>{location.count} sessions</span>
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

export function SessionLocationPicker({
  locations,
  value,
  onChange,
  disabled = false,
}: {
  locations: Location[];
  value: string;
  onChange: (path: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="session-location-picker" aria-label="Session location">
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
          locations={locations}
          value={value}
          onChange={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
}
