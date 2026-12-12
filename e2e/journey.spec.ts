import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';

/**
 * The whole user journey from the brief, in a real browser:
 * sign up → upload → summary + AI-instruction warning → cited answer → source
 * → refusal → new version → privacy between accounts → delete.
 * Runs with the offline mock AI (extractive answers), so it checks the product
 * behaviour, not answer quality.
 */
const V1 = path.resolve('samples/v1/Acme customer policy.pdf');
const V2 = path.resolve('samples/v2/Acme customer policy.pdf');
const run = Date.now();

async function signUp(page: Page, email: string) {
  await page.goto('/signup');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('e2e-password-1');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Drop files or click to upload')).toBeVisible();
}

async function ask(page: Page, question: string) {
  await page.getByPlaceholder(/Ask a question/).fill(question);
  await page.keyboard.press('Enter');
}

test('upload, ask with citations, version, isolate, delete', async ({ page, browser }) => {
  // No request may leave localhost: the app must not contact third parties.
  const external: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host) && !r.url().startsWith('data:')) external.push(r.url());
  });

  await signUp(page, `owner-${run}@example.com`);

  // Upload, wait for processing, inspect what's in the document.
  await page.locator('input[type=file][multiple]').setInputFiles(V1);
  const card = page.locator('li', { hasText: 'Acme customer policy' });
  await expect(card.getByText('v1', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Details' }).click();
  await expect(card.getByText('What’s in it')).toBeVisible();
  await expect(card.getByText(/instructions aimed at an AI assistant/)).toBeVisible();

  // A cited answer, and the exact source passage behind it.
  await ask(page, 'What is the monthly price of the Gold plan?');
  const answer = page.locator('div.rounded-xl', { hasText: 'Sources' }).last();
  await expect(answer).toContainText('$199');
  await answer.getByRole('button', { name: /\[1\]/ }).first().click();
  const source = page.getByRole('dialog', { name: 'Source' });
  await expect(source).toContainText('Acme customer policy');
  await expect(source).toContainText('p. 1');
  await expect(source.locator('table')).toContainText('Gold');
  await page.keyboard.press('Escape');

  // Not in the documents → an explicit refusal, not a guess.
  await ask(page, 'Who won the football world cup in 1998?');
  await expect(page.getByText(/couldn.t find|could not find/i).last()).toBeVisible();

  // Same-named upload → asked whether it's a new version → answers switch to v2.
  await page.locator('input[type=file][multiple]').setInputFiles(V2);
  await expect(page.getByRole('dialog', { name: 'New version?' })).toBeVisible();
  await page.getByRole('button', { name: 'Upload as new version' }).click();
  await expect(card.getByText('v2', { exact: true })).toBeVisible();
  await ask(page, 'How many days do customers have to request a refund?');
  await expect(page.locator('div.rounded-xl', { hasText: 'Sources' }).last()).toContainText('30 days');
  await expect(page.getByText(/Based on an older version/).first()).toBeVisible();

  // Another account sees nothing.
  const other = await browser.newPage();
  await signUp(other, `stranger-${run}@example.com`);
  await expect(other.getByText('No documents yet.')).toBeVisible();
  await other.close();

  // Delete → document gone, answers built from it removed.
  await card.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(page.getByText('No documents yet.')).toBeVisible();
  await expect(page.getByText(/This answer was removed because a document it was based on has been deleted/).first()).toBeVisible();
  await expect(page.getByText('$199')).toHaveCount(0);

  expect(external, 'requests to third-party hosts').toEqual([]);
});

test('personal key selection is reversible and limited to this tab', async ({ page }) => {
  await signUp(page, `settings-${run}@example.com`);
  const settings = page.getByRole('button', { name: /AI settings/ });
  await page.getByRole('button', { name: 'Add an API key' }).click();
  const field = page.getByLabel(/API key$/, { exact: false }).and(page.locator('input'));
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill('sample-personal-key');
  await page.getByLabel('Answer provider').selectOption('gemini');
  await expect(field).toHaveValue('');
  await field.fill('sample-gemini-key');
  await page.getByRole('button', { name: 'Use in this tab' }).click();
  await expect(settings).toContainText('Google Gemini');
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('sample-gemini-key');
  await settings.click();
  await page.getByRole('button', { name: 'Clear key' }).click();
  await expect(settings).toContainText('Extractive demo');
  await settings.click();
  await page.getByLabel('Answer provider').selectOption('anthropic');
  await field.fill('sample-claude-key');
  await page.getByRole('button', { name: 'Use in this tab' }).click();
  await expect(settings).toContainText('Anthropic Claude');
  await page.reload();
  await expect(settings).toContainText('Extractive demo');
});
