import { forwardRef } from 'react';
import type { ReactNode } from 'react';

export interface ButtonProps {
  variant?: 'primary' | 'ghost';
  children: ReactNode;
  onClick(): void;
}

export function Button({ variant = 'primary', children, ...rest }: ButtonProps) {
  return <button data-variant={variant} {...rest}>{children}</button>;
}

export const IconButton = forwardRef(function IconButton(props, ref) {
  return null;
});
