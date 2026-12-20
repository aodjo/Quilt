export const PAGE_ANALYTICS_PERIODS = [7, 28, 90] as const;
export type PageAnalyticsPeriod = (typeof PAGE_ANALYTICS_PERIODS)[number];
export type AccountPageViewMode = 'anonymous' | 'record' | 'off';
export type PageViewMode = 'default' | 'record' | 'off';

export interface PageViewPreference {
  accountMode: AccountPageViewMode;
  pageMode: PageViewMode;
  workspaceEnabled: boolean;
}

export interface WorkspacePageAnalyticsPolicy {
  enabled: boolean;
}

export interface PageAnalyticsPoint {
  views: number;
  uniqueViewers: number;
}

export interface PageAnalyticsPerson {
  id: string;
  name: string;
  at: number;
}

export interface PageAnalytics extends PageAnalyticsPoint {
  days: (PageAnalyticsPoint & { date: string })[];
  viewers: PageAnalyticsPerson[];
  createdBy?: PageAnalyticsPerson;
  lastEditedBy?: PageAnalyticsPerson;
}
