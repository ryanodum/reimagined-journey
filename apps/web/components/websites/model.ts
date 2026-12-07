export type Section = {
  kind: string;
  heading?: string;
  body?: string;
  images?: { id: string; alt: string }[];
  items?: { title: string; body: string }[];
  formId?: string;
  autoReviews?:boolean;
  reviewIds?: string[];
  button?: { page: string; label: string };
};
export type Page = {
  id: string;
  parentId: string | null;
  position: number;
  slug: string;
  nav: string;
  title: string;
  description: string;
  sections: Section[];
};
export type Release = {
  id: string;
  siteId: string;
  subdomain: string;
  revision: number;
  version: number;
  state: string;
  reviewReason: string | null;
  theme: { accent: string; businessName: string; font: string; logoId?: string };
  chatEnabled: boolean;
  pages: Page[];
};
export type Sources = {
  forms: { id: string; name: string }[];
  reviews: { id: string; author: string; rating: number; body: string }[];
};
export const full =
  'id siteId subdomain revision version state reviewReason theme chatEnabled pages{id parentId position slug nav title description sections}';
export const list = 'id siteId subdomain revision version state';
