import { legacyModulesEnabled } from '../../../../../packages/contracts/src/launch-scope.ts';
import { InventoryPanel } from '../../../components/InventoryPanel';
export default function InventoryPage() {
  return <>
    {legacyModulesEnabled() && <nav><a href="/inventory/replenishment">Truck replenishment</a></nav>}
    <InventoryPanel />
  </>;
}
