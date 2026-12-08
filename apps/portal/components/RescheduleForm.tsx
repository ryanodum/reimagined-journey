'use client';
export type Preferences = { windows: string[]; note: string };
export function RescheduleForm({
  busy,
  submit,
}: {
  busy: boolean;
  submit: (p: Preferences) => Promise<void>;
}) {
  return (
    <details>
      <summary>Request a different time</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          void submit({
            windows: fields
              .getAll('window')
              .map(String)
              .map((s) => s.trim())
              .filter(Boolean),
            note: String(fields.get('note') ?? ''),
          });
        }}
      >
        <fieldset disabled={busy}>
          <legend>When would work for you?</legend>
          <p>Suggest two or three dates and time ranges, for example Monday, May 5 from 9 to 11 AM.</p>
          {[1, 2, 3].map((n) => (
            <label key={n}>
              Preferred window {n}
              {n === 3 ? ' (optional)' : ''}
              <input name="window" required={n < 3} maxLength={160} />
            </label>
          ))}
          <label>
            Note (optional)
            <textarea name="note" maxLength={1000} />
          </label>
          <button>Send preferred times</button>
        </fieldset>
      </form>
    </details>
  );
}
