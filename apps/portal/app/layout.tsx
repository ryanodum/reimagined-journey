import type {Metadata} from 'next';
import '@fsm/ui/fieldwork.css';
import './portal.css';
export const metadata:Metadata={title:'Client Hub | Fieldwork',robots:{index:false,follow:false},referrer:'no-referrer'};
export default function Layout({children}:{children:React.ReactNode}) {
  return <html lang="en"><body>{children}</body></html>;
}
