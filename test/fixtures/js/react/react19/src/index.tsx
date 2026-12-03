import type { Ref } from 'react';
export { ThemeName } from './Theme';

export function Input({ ref, label }: { ref?: Ref<HTMLInputElement>; label: string }) {
  return <input ref={ref} aria-label={label} />;
}
