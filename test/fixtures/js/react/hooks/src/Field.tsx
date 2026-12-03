import { memo, type Ref } from 'react';

export default memo(function Field({ label, ref }: { label: string; ref?: Ref<HTMLInputElement> }) {
  return <input aria-label={label} />;
});
