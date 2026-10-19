import { useState } from 'react';

export function useExchangeFolding() {
  const [state, setState] = useState({ folded: true, overrides: new Map<string, boolean>() });
  return {
    isFolded: (id: string) => state.overrides.get(id) ?? state.folded,
    toggle: (id: string) =>
      setState((current) => ({
        ...current,
        overrides: new Map(current.overrides).set(
          id,
          !(current.overrides.get(id) ?? current.folded),
        ),
      })),
    setAll: (folded: boolean) => setState({ folded, overrides: new Map() }),
  };
}

export function FoldingControls({
  setAll,
  disabled,
}: {
  setAll: (folded: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="folding-controls" role="group" aria-label="Exchange folding">
      <button type="button" disabled={disabled} onClick={() => setAll(true)}>
        Fold all
      </button>
      <button type="button" disabled={disabled} onClick={() => setAll(false)}>
        Expand all
      </button>
    </div>
  );
}
