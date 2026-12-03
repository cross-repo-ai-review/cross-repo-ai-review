import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface Prefs { theme: string; locale: string; setTheme(t: string): void }

export const usePrefsStore = create<Prefs>()(
  persist((set) => ({ theme: 'light', locale: 'en', setTheme: (theme) => set({ theme }) }), { name: 'prefs' }),
);

const useLocalStore = create(() => ({ hidden: true }));
