import * as React from 'react';

/** The desktop rail brand from the Office reference. Place inside the product home link. */
export function FieldworkWordmark() {
  return (
    <span className="fw-wordmark">
      <span className="fw-wordmark__mark" aria-hidden="true" />
      <span>Fieldwork</span>
    </span>
  );
}
