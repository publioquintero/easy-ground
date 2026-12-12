import { ATTEMPT_REASONS, type AttemptReason } from '@easy-ground/core';

/**
 * Why the stop couldn't be delivered: one big tap per reason. Picking one finishes the stop
 * for today as a failed attempt (it can be undone, or reopened later from Stops).
 */
export function AttemptPicker({ onPick, onCancel }: { onPick: (reason: AttemptReason) => void; onCancel: () => void }) {
  return (
    <div className="fail-reasons" role="group" aria-label="Why not delivered">
      <p className="fail-title">Not delivered — why?</p>
      {ATTEMPT_REASONS.map(({ reason, label }) => (
        <button key={reason} className="button" onClick={() => onPick(reason)}>
          {label}
        </button>
      ))}
      <button className="button ghost fail-cancel" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
