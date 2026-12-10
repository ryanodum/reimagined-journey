import { legacyModulesEnabled } from '../../../../../packages/contracts/src/launch-scope.ts';
import Workforce from '../../../components/workforce/Workforce';
export default function WorkforcePage() {
  return <>
    <nav>
      {legacyModulesEnabled() && <>
        <a href="/workforce/business-units">Business units</a> · <a href="/workforce/dispatch-pro">Dispatch Pro</a> ·{' '}
      </>}
      <a href="/workforce/commissions">Technician commissions</a> · <a href="/inventory">Inventory</a>
    </nav>
    <Workforce />
  </>;
}
