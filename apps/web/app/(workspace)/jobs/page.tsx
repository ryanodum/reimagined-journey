import { legacyModulesEnabled } from '../../../../../packages/contracts/src/launch-scope.ts';
import { JobDirectory } from '../../../components/jobs/Directory';

export default function Page() {
  return <>
    {legacyModulesEnabled() && <nav><a href="/projects">Commercial projects</a></nav>}
    <JobDirectory />
  </>;
}
