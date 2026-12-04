// Legacy queries omit the limits and keep their original projection.
export const maxHomePageSize = 100;
export type HomePage = { crewLimit?: number | null; crewOffset?: number | null; moneyLimit?: number | null; moneyOffset?: number | null };

export function validHomePage(page: HomePage): boolean {
  const validLimit = (v: number | null | undefined) => v == null || (Number.isInteger(v) && v >= 1 && v <= maxHomePageSize);
  const validOffset = (v: number | null | undefined, limit: number | null | undefined) =>
    v == null || (Number.isInteger(v) && v >= 0 && (v === 0 || limit != null));
  return validLimit(page.crewLimit) && validLimit(page.moneyLimit)
    && validOffset(page.crewOffset, page.crewLimit) && validOffset(page.moneyOffset, page.moneyLimit);
}
