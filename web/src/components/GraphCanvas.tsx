import type { RowRef } from '../api';
import { strings } from '../i18n/strings';

interface Props {
  selected: RowRef | null;
}

/** Placeholder for the sigma.js/graphology canvas (milestone M1). */
export function GraphCanvas({ selected }: Props) {
  return (
    <section className="graph-canvas" aria-label={strings.canvas.title} data-testid="graph-canvas">
      <div className="graph-placeholder">
        {selected ? <div className="node-preview">{selected.label}</div> : null}
        <p>{strings.canvas.placeholder}</p>
        <p className="muted">{strings.canvas.hint}</p>
      </div>
    </section>
  );
}
