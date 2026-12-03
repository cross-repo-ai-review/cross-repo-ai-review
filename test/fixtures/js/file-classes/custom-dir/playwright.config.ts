import path from 'node:path';
import { defineConfig } from '@playwright/test';

// The browser tests live in ./integration, a name no path pattern knows.
export default defineConfig({ testDir: path.join(__dirname, 'integration') });
