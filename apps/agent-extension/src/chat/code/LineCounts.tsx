// Compact diff line counts shared by PanelChanges and the full-page Code card without pulling code.css or code.ts.
import './line-counts.css';

/** Added and removed line counts, as the diff colours them. */
export function LineCounts({added, removed}: {added: number | null; removed: number | null}) {
  if (added === null) return null;
  return (
    <span className="code-counts">
      {added > 0 ? <span className="code-added">{`+${added}`}</span> : null}
      {(removed ?? 0) > 0 ? <span className="code-removed">{`−${removed}`}</span> : null}
    </span>
  );
}
