import type { Db } from 'mongodb';
import {
  analyticsReport,
  type AnalyticsFilters,
  type AnalyticsReport,
} from '../analytics/report.js';
import type { BrainStore } from '../brain/store.js';

export interface AnalyticsService {
  /** The report for the filters, over every repo that is not deleted. */
  report(filters: Omit<AnalyticsFilters, 'excludeRepos'>): Promise<AnalyticsReport>;
}

export function createAnalyticsService(options: {
  db: Db;
  store: () => Promise<BrainStore>;
}): AnalyticsService {
  return {
    async report(filters) {
      // A deleted repo leaves every answer, until it is restored or purged.
      const excludeRepos = await (await options.store()).deletedRepoIds();
      return analyticsReport(options.db, { ...filters, excludeRepos });
    },
  };
}
