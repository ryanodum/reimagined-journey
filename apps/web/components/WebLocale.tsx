'use client';
import { createContext,useContext,useEffect,useMemo,useState,type ReactNode } from 'react';
import {spanish} from '../lib/es';
export type WebLocale = 'en'|'es';
type Preferences={locale:WebLocale;apply:(value:WebLocale)=>void;t:(label:string)=>string};
const context=createContext<Preferences>({locale:'en',apply:()=>{},t:label=>label});
export function WebLocaleProvider({initial,children}:{initial:WebLocale;children:ReactNode}){
  const [locale,apply]=useState<WebLocale>(initial);
  useEffect(()=>{apply(initial);},[initial]);
  useEffect(()=>{document.documentElement.lang=locale;return()=>{document.documentElement.lang='en';};},[locale]);
  const value=useMemo<Preferences>(()=>({locale,apply,t:label=>locale==='es' ? spanish[label]??label : label}),[locale]);
  return <context.Provider value={value}>{children}</context.Provider>;
}
export function useWebLocale(){return useContext(context);}
