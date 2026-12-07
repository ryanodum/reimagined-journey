'use client';
import { createContext, useContext } from 'react';
export type ReportTools = { insights: boolean; geography: boolean; schedules: boolean; custom: boolean };
export type StaffCard = {
  accessVersion:string;
  roleKey:string;
  memberName: string;
  businessName: string;
  region: string;
  currency: string;
  timezone: string;
  areas: string[];
  actions: string[];
  tools: string[];
  reportTools?: ReportTools;
};
export const officeContext = createContext<{ card: StaffCard | null; openNew: () => void }>({
  card: null,
  openNew: () => {},
});
export const useOffice = () => useContext(officeContext);
