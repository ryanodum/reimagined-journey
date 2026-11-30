import type { Answer, Question } from './model';
export function QuestionField({
  q,
  value,
  files,
  onValue,
  onPhotos
}: {
  q: Question;
  value?: Answer;
  files?: File[];
  onValue: (value: Answer | undefined) => void;
  onPhotos: (photos: File[]) => boolean;
}) {
  const name = q.label + (q.required ? '' : ' (optional)');
  if (q.kind === 'images')
    return (
      <div className="upload">
        <label>
          {name}
          <input
            type="file"
            accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif"
            multiple
            onChange={(e) => {
              if (!onPhotos(Array.from(e.target.files ?? []))) e.currentTarget.value = '';
            }}
          />
        </label>
        <span className="muted">Up to 10 photos, 10 MB each.</span>
        {!!files?.length && (
          <div className="files">
            {files.map((f, i) => (
              <span key={i}>{f.name}</span>
            ))}
          </div>
        )}
      </div>
    );
  if (q.kind === 'multiple')
    return (
      <fieldset className="question">
        <legend>{name}</legend>
        {(q.choices ?? []).map((choice) => (
          <label className="check" key={choice}>
            <input
              type="checkbox"
              checked={Array.isArray(value) && value.includes(choice)}
              onChange={(e) => {
                const selected = Array.isArray(value) ? value : [];
                onValue(e.target.checked ? [...selected, choice] : selected.filter((c) => c !== choice));
              }}
            />
            {choice}
          </label>
        ))}
      </fieldset>
    );
  if (q.kind === 'boolean' || q.kind === 'single')
    return (
      <label>
        {name}
        <select
          required={q.required}
          value={value === undefined ? '' : String(value)}
          onChange={(e) => {
            const v = e.target.value;
            onValue(v === '' ? undefined : q.kind === 'boolean' ? v === 'true' : v);
          }}
        >
          <option value="">Choose an answer</option>
          {q.kind === 'boolean' ? (
            <>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </>
          ) : (
            (q.choices ?? []).map((c) => <option key={c}>{c}</option>)
          )}
        </select>
      </label>
    );
  if (q.kind === 'area') {
    const area = typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    return (
      <fieldset className="question">
        <legend>{name}</legend>
        <div className="form-grid">
          <label>
            Area
            <input
              type="number"
              min="0"
              step="any"
              required={q.required}
              value={area?.value ?? ''}
              onChange={(e) =>
                onValue(
                  e.target.value === ''
                    ? undefined
                    : { value: Number(e.target.value), unit: area?.unit ?? 'sqft' }
                )
              }
            />
          </label>
          <label>
            Unit
            <select
              value={area?.unit ?? 'sqft'}
              onChange={(e) => onValue({ value: area?.value ?? 0, unit: e.target.value })}
            >
              <option value="sqft">Square feet</option>
              <option value="sqm">Square metres</option>
              <option value="acre">Acres</option>
              <option value="hectare">Hectares</option>
            </select>
          </label>
        </div>
      </fieldset>
    );
  }
  return (
    <label>
      {name}
      <input
        type={q.kind === 'text' ? 'text' : q.kind}
        required={q.required}
        step={q.kind === 'number' ? 'any' : undefined}
        value={value === undefined ? '' : String(value)}
        onChange={(e) =>
          onValue(
            e.target.value === '' ? undefined : q.kind === 'number' ? Number(e.target.value) : e.target.value
          )
        }
      />
    </label>
  );
}
