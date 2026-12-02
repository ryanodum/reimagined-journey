'use client';
import { createContext, useContext } from 'react';
export type StaffCard = {
  memberName: string;
  businessName: string;
  region: string;
  timezone: string;
  areas: string[];
  actions: string[];
};
export const officeContext = createContext<{ card: StaffCard | null; openNew: () => void }>({
  card: null,
  openNew: () => {},
});
export const useOffice = () => useContext(officeContext);
