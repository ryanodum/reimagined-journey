'use client';
import { useEffect, useState, type CSSProperties } from 'react';
import { badgeText, initials } from './model';
export type Brand = {
  displayName: string;
  logoUrl: string | null;
  primaryColor: string | null;
  accentColor: string | null;
};
export function usePublicBrand(tenant: string) {
  const [brand, setBrand] = useState<Brand | null>(null);
  useEffect(() => {
    setBrand(null);
    if (!tenant) return;
    const controller = new AbortController();
    fetch('/api/hub/brand?tenant=' + encodeURIComponent(tenant), {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (r) => {
        if (r.ok) {
          const data = await r.json();
          if (!controller.signal.aborted) setBrand(data);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [tenant]);
  return brand;
}
export function brandStyle(brand: Brand | null | undefined): CSSProperties {
  return {
    '--tenant-primary': brand?.primaryColor,
    '--tenant-accent': brand?.accentColor,
    '--tenant-on-primary': badgeText(brand?.primaryColor),
  } as CSSProperties;
}
export function BrandHeading({ brand }: { brand?: Brand | null }) {
  useEffect(() => {
    if (brand) document.title = brand.displayName;
  }, [brand]);
  return (
    brand && (
      <header
        className="header"
        style={{
          ...brandStyle(brand),
          paddingInline: '1rem',
          borderTop: '3px solid var(--tenant-primary, #ddd)',
          borderBottom: '2px solid var(--tenant-accent, #ddd)',
        }}
      >
        <div className="wordmark">
          {brand.logoUrl ? (
            <img className="tenant-logo" src={brand.logoUrl} alt="" />
          ) : (
            <span className="symbol" aria-hidden="true">
              {initials(brand.displayName)}
            </span>
          )}
          <strong>{brand.displayName}</strong>
        </div>
      </header>
    )
  );
}
