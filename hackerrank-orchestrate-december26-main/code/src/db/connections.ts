import path from 'node:path';
import Database from 'better-sqlite3';

export interface DatasetConnections {
  datasetDir: string;
  caseScopes: Database.Database;
  ads: Database.Database;
  deliveryReport: Database.Database;
  outcomeReports: Database.Database;
  secondaryReports: Database.Database;
  adLimits: Database.Database;
  abTests: Database.Database;
  videoSegmentMetrics: Database.Database;
  close(): void;
}

export function resolveDefaultDatasetDir(): string {
  // Default assumes running from `code/` or repo root
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, 'dataset'),
    path.resolve(cwd, '..', 'dataset'),
  ];
  for (const c of candidates) {
    try {
      // Check case_scopes.sqlite exists synchronously via Database attempt or fs
      const db = new Database(path.join(c, 'case_scopes.sqlite'), {
        readonly: true,
        fileMustExist: true,
      });
      db.close();
      return c;
    } catch {
      // continue
    }
  }
  throw new Error(`Could not locate dataset/ directory from cwd=${cwd}`);
}

export function openDatasetConnections(datasetDir = resolveDefaultDatasetDir()): DatasetConnections {
  const open = (filename: string) =>
    new Database(path.join(datasetDir, filename), {
      readonly: true,
      fileMustExist: true,
    });

  const caseScopes = open('case_scopes.sqlite');
  const ads = open('ads.sqlite');
  const deliveryReport = open('delivery_report.sqlite');
  const outcomeReports = open('outcome_reports.sqlite');
  const secondaryReports = open('secondary_reports.sqlite');
  const adLimits = open('ad_limits.sqlite');
  const abTests = open('ab_tests.sqlite');
  const videoSegmentMetrics = open('video_segment_metrics.sqlite');

  return {
    datasetDir,
    caseScopes,
    ads,
    deliveryReport,
    outcomeReports,
    secondaryReports,
    adLimits,
    abTests,
    videoSegmentMetrics,
    close() {
      caseScopes.close();
      ads.close();
      deliveryReport.close();
      outcomeReports.close();
      secondaryReports.close();
      adLimits.close();
      abTests.close();
      videoSegmentMetrics.close();
    },
  };
}
