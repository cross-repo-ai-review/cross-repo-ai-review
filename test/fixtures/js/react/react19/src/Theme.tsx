import { createContext, use } from 'react';
import { FormRow } from 'forms-19';

const ThemeContext = createContext('light');

export function ThemeName() {
  const theme = use(ThemeContext);
  return <FormRow ref={null} label={theme} />;
}
