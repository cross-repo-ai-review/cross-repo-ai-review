import { SharedCard } from '@acme/shared';

export function Page() {
  return (
    <shared-card title="x" count={3} onSelected={pick}>
      <b slot="top">t</b>
      text
    </shared-card>
  );
}
