'use client';
import {useEffect,useState} from 'react';
type Position={latitude:number;longitude:number;motion:string;observedAt:string;etaMinutes:number};
export function ArrivalStatus({token}:{token:string}){const [point,setPoint]=useState<Position|null>(null),[loading,setLoading]=useState(true);
 useEffect(()=>{let active=true;const update=async()=>{try{const r=await fetch('/api/arrival/'+encodeURIComponent(token),{cache:'no-store'});const p=r.ok?await r.json():null;if(active)setPoint(p)}catch{if(active)setPoint(null)}finally{if(active)setLoading(false)}};void update();const timer=setInterval(update,30000);return()=>{active=false;clearInterval(timer)}},[token]);
 if(loading)return <p role="status">Finding the latest vehicle update…</p>;if(!point)return <p role="status">Live tracking is unavailable or the appointment has ended.</p>;
 return <section><p>Estimated arrival at dispatch · {point.etaMinutes} minutes</p><p>Vehicle {point.motion} · Updated {new Date(point.observedAt).toLocaleTimeString()}</p><a rel="noreferrer" href={'https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(point.latitude+','+point.longitude)}>Open the latest position on Google Maps</a></section>;}

