import type { FC, ReactNode } from 'react';

type CardProps = { title: string; children?: ReactNode };

export const Card: FC<CardProps> = ({ title, children }) => (
  <section>
    {title}
    {children}
  </section>
);
