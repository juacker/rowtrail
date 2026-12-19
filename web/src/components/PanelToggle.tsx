import type { Ref } from 'react';
import { strings } from '../i18n/strings';

interface Props {
  panelId: string;
  expanded: boolean;
  onToggle: () => void;
  ref?: Ref<HTMLButtonElement>;
}

/** Shows or hides the connections panel. It sits outside the panel, so it stays reachable while the panel is hidden. */
export function PanelToggle({ panelId, expanded, onToggle, ref }: Props) {
  const s = strings.connections;
  return (
    <button ref={ref} type="button" className="panel-toggle" aria-label={s.panelToggle} aria-expanded={expanded}
      aria-controls={panelId} title={expanded ? s.hidePanel : s.showPanel} onClick={onToggle}>
      <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" />
        <rect x="2" y="3" width="4" height="10" fill="currentColor" opacity={expanded ? 1 : 0.25} />
      </svg>
    </button>
  );
}
