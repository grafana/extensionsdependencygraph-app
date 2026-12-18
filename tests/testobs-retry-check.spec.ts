import { test, expect } from '@playwright/test';

test('testobs retry check', async ({}, testInfo) => {
  expect(testInfo.retry).toBeGreaterThan(0);
});
