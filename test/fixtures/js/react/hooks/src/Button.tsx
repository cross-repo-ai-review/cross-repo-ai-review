import { forwardRef, type ReactNode } from 'react';

interface ButtonProps {
  variant?: 'primary' | 'ghost';
  onClick(): void;
  children: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'primary', ...rest }, ref) {
  return <button ref={ref} data-variant={variant} {...rest} />;
});
