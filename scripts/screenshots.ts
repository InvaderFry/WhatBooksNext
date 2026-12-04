// Drives the demo library in a real browser and saves screenshots to screenshots/ (gitignored),
// so wrapping, light/dark and keyboard focus can be looked at (PLAN.md §5). Uses the demo only,
// never the owner's library. Needs Playwright with a Chromium: `npx playwright install chromium`
// if your machine doesn't have one.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as typeof import('playwright');

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'screenshots');
const PORT = Number(process.env.SCREENSHOT_PORT ?? 4877);
const BASE = `http://localhost:${PORT}`;

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api/state`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}

/**
 * A quick accessibility pass on the page as shown (PLAN.md §5): names on every control, labels
 * on every field, unique ids, one h1, no skipped heading levels, alt text, and no sideways
 * scrolling. Not a full audit; it catches the mistakes whatGamesNext's tests missed.
 */
async function audit(page: import('playwright').Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const visible = (el: Element) => {
      const r = (el as HTMLElement).getBoundingClientRect();
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && (r.width > 0 || r.height > 0);
    };
    const nameOf = (el: Element): string => {
      const labelled = el.getAttribute('aria-labelledby');
      if (labelled)
        return labelled
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? '')
          .join(' ')
          .trim();
      const aria = el.getAttribute('aria-label');
      if (aria?.trim()) return aria.trim();
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLSelectElement ||
        el instanceof HTMLTextAreaElement
      ) {
        const own = el.labels?.[0]?.textContent?.trim();
        if (own) return own;
        if (el instanceof HTMLInputElement && ['submit', 'button'].includes(el.type))
          return el.value;
        return el.getAttribute('title') ?? '';
      }
      const alt = [...el.querySelectorAll('img[alt]')].map((i) => i.getAttribute('alt')).join(' ');
      return `${el.textContent ?? ''} ${alt}`.trim();
    };
    const desc = (el: Element) =>
      `<${el.tagName.toLowerCase()}${el.id ? ` id="${el.id}"` : ''}> "${(el.textContent ?? '').trim().slice(0, 40)}"`;
    for (const el of document.querySelectorAll('button, a[href], [role=button]'))
      if (visible(el) && !nameOf(el)) out.push(`no accessible name: ${desc(el)}`);
    for (const el of document.querySelectorAll('input, select, textarea')) {
      if (el instanceof HTMLInputElement && ['hidden', 'submit', 'button'].includes(el.type))
        continue;
      if (!nameOf(el)) out.push(`field without a label: ${desc(el)}`);
    }
    const ids = new Map<string, number>();
    for (const el of document.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
    for (const [id, n] of ids) if (n > 1) out.push(`id "${id}" used ${n} times`);
    const h1 = [...document.querySelectorAll('h1')].filter(visible).length;
    if (h1 !== 1) out.push(`${h1} visible h1 headings`);
    let last = 1;
    for (const h of document.querySelectorAll(
      'main h1, main h2, main h3, main h4, main h5, main h6',
    )) {
      if (!visible(h)) continue;
      const level = Number(h.tagName[1]);
      if (level > last + 1) out.push(`heading jumps from h${last} to h${level}: ${desc(h)}`);
      last = level;
    }
    for (const img of document.querySelectorAll('img:not([alt])'))
      out.push(`image without alt: ${desc(img)}`);
    if (document.documentElement.scrollWidth > window.innerWidth + 1)
      out.push(`page scrolls sideways (${document.documentElement.scrollWidth}px wide)`);
    return out;
  });
}

const server = spawn(process.execPath, ['server/src/main.ts'], {
  cwd: ROOT,
  env: { ...process.env, DEMO: '1', PORT: String(PORT), WBN_DATA_DIR: path.join(OUT, '.data') },
  stdio: 'inherit',
});

try {
  fs.mkdirSync(OUT, { recursive: true });
  await waitForServer();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const shots: [string, string, (p: import('playwright').Page) => Promise<void>][] = [
    ['next', '/', async () => {}],
    ['next-finish-within', '/?time=30&mode=finish_within', async () => {}],
    // Audiobooks: Listen on What next, an audiobook of several files, one that can also be
    // read, an Audible title being added, and the audiobook folders in Settings.
    ['next-listen', '/?medium=listen', async () => {}],
    [
      'item-audiobook',
      '/?view=library&q=weather',
      async (p) => {
        await p
          .getByRole('link', { name: /Weather Clerk/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Files' }).waitFor();
        await p.locator('details.audio-parts summary').click();
      },
    ],
    [
      'item-read-or-listen',
      '/?view=library&q=mapmaker',
      async (p) => {
        await p
          .getByRole('link', { name: /Mapmaker/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Files' }).waitFor();
      },
    ],
    [
      'item-audible-length',
      '/?view=library&q=lamplighter',
      async (p) => {
        await p
          .getByRole('link', { name: /Lamplighter/ })
          .first()
          .click();
        await p.getByRole('button', { name: 'Change length', exact: true }).click();
        await p.getByLabel('Hours', { exact: true }).fill('8');
        await p.getByLabel('Minutes', { exact: true }).fill('22');
        await p.getByRole('button', { name: 'Save length', exact: true }).click();
        await p.getByText('Length in Audible: 8 h 22 min.', { exact: true }).waitFor();
        await p.getByRole('button', { name: 'Remove length', exact: true }).click();
        await p.getByText('Length in Audible: unknown.', { exact: true }).waitFor();
        await p.getByRole('button', { name: 'Add length', exact: true }).click();
        await p.getByLabel('Hours', { exact: true }).fill('7');
        await p.getByLabel('Minutes', { exact: true }).fill('11');
        await p.getByRole('button', { name: 'Save length', exact: true }).click();
        await p.getByText('Length in Audible: 7 h 11 min.', { exact: true }).waitFor();
        await p.getByRole('button', { name: 'Change length', exact: true }).click();
        await p.getByRole('button', { name: 'Save length', exact: true }).scrollIntoViewIfNeeded();
      },
    ],
    [
      'item-add-audible',
      '/?view=library&q=mapmaker',
      async (p) => {
        await p
          .getByRole('link', { name: /Mapmaker/ })
          .first()
          .click();
        await p.getByLabel('Also in').selectOption('audible');
        await p.getByLabel('Hours', { exact: true }).fill('9');
        await p.getByLabel('Minutes', { exact: true }).fill('12');
        await p.getByLabel('Also in').scrollIntoViewIfNeeded();
      },
    ],
    [
      'library-add-audible',
      '/?view=library',
      async (p) => {
        await p.getByRole('button', { name: 'Add a store book…' }).click();
        await p.getByLabel('Where').selectOption('audible');
        await p.getByRole('button', { name: 'Type it in' }).click();
      },
    ],
    [
      'settings-audiobooks',
      '/?view=settings',
      async (p) => void (await p.getByLabel('Add a folder of audiobooks').scrollIntoViewIfNeeded()),
    ],
    [
      'series',
      '/?view=series',
      async (p) => void (await p.locator('.series-index li').first().waitFor()),
    ],
    [
      'series-one',
      '/?view=series',
      async (p) => {
        await p.getByRole('link', { name: 'Copperline', exact: true }).click();
        await p.getByRole('heading', { level: 1, name: 'Copperline' }).waitFor();
      },
    ],
    [
      'next-why-not',
      '/?show=books',
      async (p) => {
        await p.locator('.why-not-finder summary').click();
        await p.getByLabel('Find the book').fill('Copperline #4');
        await p.getByRole('button', { name: 'Search' }).click();
        await p.locator('.why-found button').first().click();
        await p.locator('.why-not').waitFor();
      },
    ],
    [
      'next-not-this',
      '/?time=120',
      async (p) => {
        await p.getByRole('button', { name: 'Not this, because…' }).first().click();
      },
    ],
    // M5: every mode populated, a truthful empty case, and the new pages.
    ...(
      [
        'continue',
        'next_in_series',
        'one_sitting',
        'waiting',
        'hidden_gems',
        'classics',
        'still_relevant',
        'surprise',
      ] as const
    ).map(
      (m) =>
        [`mode-${m}`, `/?m=${m}`, async () => {}] as [
          string,
          string,
          (p: import('playwright').Page) => Promise<void>,
        ],
    ),
    ['mode-mood-learn', '/?m=mood&mood=learn', async () => {}],
    ['mode-mood-skim', '/?m=mood&mood=skim', async () => {}],
    ['mode-complete-only', '/?complete=1', async () => {}],
    ['mode-empty-classics-comics', '/?m=classics&show=comics', async () => {}],
    [
      'mode-still-reading-dnf',
      '/?m=continue',
      async (p) => {
        await p.getByRole('button', { name: 'Did not finish' }).first().click();
      },
    ],
    ['tune', '/?view=tune', async () => {}],
    [
      'triage-bulk-preview',
      '/?view=triage&bulk=1',
      async (p) => {
        await p.getByRole('checkbox').nth(1).check();
        await p.getByRole('checkbox').nth(2).check();
        await p.getByRole('button', { name: /^Already read/ }).click();
        await p.getByRole('heading', { name: /^Mark 2 books/ }).waitFor();
      },
    ],
    ['triage-folder', '/?view=triage&source=folder', async () => {}],
    ['triage', '/?view=triage', async () => {}],
    ['library', '/?view=library', async () => {}],
    ['library-filtered', '/?view=library&ready=1&kind=comic', async () => {}],
    ['library-online-rating', '/?view=library&sort=community&dir=desc', async () => {}],
    [
      'item-tie',
      '/?view=library&q=puddles',
      async (p) => {
        await p
          .getByRole('link', { name: /Field Guide to Puddles/i })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Ratings and details' }).waitFor();
      },
    ],
    [
      'item',
      '/?view=library',
      async (p) => {
        await p.getByRole('link', { name: /^Glass Harbor$/ }).click();
        await p.getByRole('heading', { level: 1 }).waitFor();
      },
    ],
    [
      'item-rating-unconfirmed',
      '/?view=library&q=river',
      async (p) => {
        await p
          .getByRole('link', { name: /River of Clocks/ })
          .first()
          .click();
        const confirm = p.getByRole('link', { name: 'Check and confirm this match' });
        await confirm.focus();
        await p.keyboard.press('Enter');
        await p.locator('#possible-matches[open]').waitFor();
        await p
          .getByRole('button', { name: /^This is it:/ })
          .first()
          .waitFor();
      },
    ],
    [
      'item-from-each-source',
      '/?view=library&q=glass',
      async (p) => {
        await p
          .getByRole('link', { name: /Glass Harbor/ })
          .first()
          .click();
        await p.getByText(/^From each source/).click();
        await p.locator('.from-each-source[open] .source-entry').first().waitFor();
      },
    ],
    [
      'item-from-each-source-unconfirmed',
      '/?view=library&q=starfall',
      async (p) => {
        await p
          .getByRole('link', { name: /Starfall Academy/ })
          .first()
          .click();
        await p.getByText(/^From each source/).click();
        await p.getByRole('button', { name: 'This is the right book' }).first().waitFor();
      },
    ],
    [
      'item-rating-series',
      '/?view=library&q=starfall',
      async (p) => {
        await p
          .getByRole('link', { name: /Starfall Academy/ })
          .first()
          .click();
        await p.getByRole('link', { name: 'Check and confirm this match' }).waitFor();
        await p.getByText('rating is for the whole series', { exact: false }).waitFor();
      },
    ],
    [
      'item-search',
      '/?view=library&q=glass',
      async (p) => {
        await p
          .getByRole('link', { name: /^Glass Harbor$/ })
          .first()
          .click();
        await p.getByRole('button', { name: 'Search for the right match…' }).click();
        await p.getByLabel('Title (for a comic: series and number)').fill('Glass Harbor');
        await p.getByLabel('Author (optional)').waitFor();
      },
    ],
    [
      'item-detail-disagreement',
      '/?view=library&q=glass',
      async (p) => {
        // UI-only invented response; selection and stored facts are covered by app.details.test.ts.
        await p.route('**/api/items/*/online', async (route) => {
          const response = await route.fetch();
          const data = await response.json();
          const years = [1990, 1994].map((year, n) => ({
            value: year,
            source: 'demo',
            sourceId: `invented-year-${n}`,
            label: `Invented source ${n + 1}`,
            reason: 'earliest_trusted_year',
          }));
          data.firstPublishYear = 1990;
          data.details.firstPublishYear = years[0];
          data.details.years = years;
          data.details.yearDisagreement = true;
          data.description =
            'An invented description shown as plain text after removing formatting.';
          data.details.description = {
            value: data.description,
            source: 'demo',
            sourceId: 'invented-description',
            label: 'Invented source 1',
            reason: 'longest_description',
          };
          await route.fulfill({ response, json: data });
        });
        await p
          .getByRole('link', { name: /^Glass Harbor$/ })
          .first()
          .click();
        await p.getByText(/Sources disagree: 1990/).waitFor();
        await p.getByText('Description', { exact: true }).click();
        await p.unroute('**/api/items/*/online');
      },
    ],
    [
      'item-online-only',
      '/?view=library',
      async (p) => {
        await p.getByRole('link', { name: 'Night Orchard' }).click();
        await p.getByRole('button', { name: 'Open nightorchard.epub' }).click();
        await p.getByRole('alertdialog').waitFor();
      },
    ],
    [
      'item-series',
      '/?view=library&q=copperline',
      async (p) => {
        await p.getByRole('link', { name: /Copperline #2/ }).click();
        await p.getByRole('heading', { name: 'Series' }).waitFor();
        await p.getByRole('button', { name: 'Correct series or number' }).click();
      },
    ],
    [
      'item-series-finished',
      '/?view=library&q=clocks',
      async (p) => {
        await p
          .getByRole('link', { name: /River of Clocks/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Series' }).waitFor();
      },
    ],
    [
      'item-collects',
      '/?view=library&q=copperline',
      async (p) => {
        await p
          .getByRole('link', { name: /Copperline Vol\. 2/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Collects' }).waitFor();
      },
    ],
    [
      'item-published-volumes',
      '/?view=library&q=copperline',
      async (p) => {
        await p
          .getByRole('link', { name: /Copperline Vol\. 1/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Published volumes' }).waitFor();
        await p.getByText(/Published volumes not recorded as owned or read: volumes 3–4/).waitFor();
        await p.getByText('Show the 2 missing published volumes').click();
      },
    ],
    [
      'item-merge',
      '/?view=library&q=river',
      async (p) => {
        // The demo's River of Clocks is an EPUB on the drive and a PDF in iCloud: one book.
        await p
          .getByRole('link', { name: /River of Clocks/ })
          .first()
          .click();
        await p.getByRole('button', { name: 'Merge with another entry…' }).click();
        await p.getByLabel('Find the other entry').fill('river');
        await p.locator('#merge-h ~ form button[type=submit]').click();
        await p.locator('.plain-list button').first().click();
        await p.getByRole('button', { name: 'Merge', exact: true }).waitFor();
      },
    ],
    [
      'item-split',
      '/?view=library&q=glass',
      async (p) => {
        await p
          .getByRole('link', { name: /Glass Harbor/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'Not all the same book?' }).waitFor();
        await p.locator('.checks input').last().check();
        await p.getByRole('button', { name: 'Preview the split…' }).click();
        await p.getByRole('button', { name: 'Split', exact: true }).waitFor();
      },
    ],
    [
      'library-add-store',
      '/?view=library',
      async (p) => {
        await p.getByRole('button', { name: 'Add a store book…' }).click();
        await p.getByRole('button', { name: 'Type it in' }).click();
      },
    ],
    [
      'item-store',
      '/?view=library&q=cartographer',
      async (p) => {
        await p
          .getByRole('link', { name: /Cartographer of Small Rains/ })
          .first()
          .click();
        await p.getByRole('heading', { name: 'In a store app' }).waitFor();
      },
    ],
    [
      // Store links: the owner changes a store copy's link (an invented one).
      'item-store-link',
      '/?view=library&q=cartographer',
      async (p) => {
        await p
          .getByRole('link', { name: /Cartographer of Small Rains/ })
          .first()
          .click();
        await p.getByRole('button', { name: 'Change link' }).click();
      },
    ],
    ['library-store-links', '/?view=library&q=cartographer', async () => {}],
    // The Store filter (owner decision 2026-11-12): only the Kindle books, with each store's count.
    ['library-store-filter', '/?view=library&store=kindle', async () => {}],
    [
      'settings-csv',
      '/?view=settings',
      async (p) => {
        await p.getByLabel('CSV file', { exact: true }).setInputFiles({
          name: 'my-kindle-books.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from(
            'title,author,store,progress,rating\n' +
              'The Cartographer of Small Rains,Wenna Holloway,Kindle,read,4/5\n' +
              'Glass Harbor,Mira Vantongeren,Apple Books,,\n' +
              'The Orchard Ledger,Pim Arkwright,Kindle,to-read,\n',
          ),
        });
        await p.getByRole('button', { name: 'Import', exact: true }).waitFor();
        await p
          .getByRole('heading', { name: 'Store books from a spreadsheet' })
          .scrollIntoViewIfNeeded();
      },
    ],
    [
      // Import store purchases: the Kindle steps, then an invented collector file's preview.
      'settings-store-purchases',
      '/?view=settings',
      async (p) => {
        await p.getByLabel('The file the script downloaded').setInputFiles({
          name: 'whatbooksnext-kindle-2026-11-11.json',
          mimeType: 'application/json',
          buffer: Buffer.from(
            JSON.stringify({
              format: 'whatBooksNext-store-purchases',
              formatVersion: 1,
              service: 'kindle',
              adapterVersion: '1',
              source: { type: 'collector' },
              collectedAt: '2026-11-11T12:00:00.000Z',
              region: 'read.amazon.com',
              completion: { status: 'complete', reason: 'finished', text: 'Done.' },
              counts: {
                seen: 6,
                included: 3,
                uncertain: 1,
                excluded: { sample: 1, subscription: 1 },
              },
              records: [
                [
                  'INVENTED-DEMO-1',
                  'The Cartographer of Small Rains',
                  'Wenna Holloway',
                  'purchase',
                ],
                ['INVENTED-DEMO-2', 'The Orchard Ledger', 'Pim Arkwright', 'purchase'],
                ['INVENTED-DEMO-3', 'Glass Harbor', 'Mira Vantongeren', 'purchase'],
                ['INVENTED-DEMO-4', 'Shared Shelf Stories', 'Tobiah Renn', 'uncertain'],
              ].map(([id, title, name, type]) => ({
                storeRecordId: id,
                idKind: 'asin',
                title,
                creators: [{ name, role: 'author' }],
                unit: 'book',
                acquisition: {
                  type,
                  evidence: `originType ${type === 'purchase' ? 'PURCHASE' : 'FAMILY_SHARE'}`,
                },
                readUrl: `https://read.amazon.com/?asin=${id}`,
              })),
            }),
          ),
        });
        await p.getByRole('button', { name: 'Import selected books' }).waitFor();
        await p.getByRole('heading', { name: 'Import store purchases' }).scrollIntoViewIfNeeded();
      },
    ],
    [
      // Google Play Books: its own script and steps (purchases only).
      'settings-store-google',
      '/?view=settings',
      async (p) => {
        await p.getByRole('radio', { name: /Google Play Books/ }).check();
        // The bookmark button: its address is set after render, so wait for it.
        await p.locator('a.bookmarklet[href^="javascript:"]').waitFor();
        await p.getByRole('heading', { name: 'Import store purchases' }).scrollIntoViewIfNeeded();
      },
    ],
    ...(['goodreads', 'storygraph'] as const).map(
      (source): [string, string, (p: import('playwright').Page) => Promise<void>] => [
        `settings-history-${source}`,
        '/?view=settings',
        async (p) => {
          await p.getByLabel('History source').selectOption(source);
          await p
            .getByLabel('Reading history CSV file')
            .setInputFiles(path.join(ROOT, 'fixtures', 'imports', `${source}.csv`));
          await p.getByRole('button', { name: 'Import reading history', exact: true }).waitFor();
          await p.getByRole('button', { name: 'Cancel history import' }).click();
          await p
            .getByLabel('Reading history CSV file')
            .setInputFiles(path.join(ROOT, 'fixtures', 'imports', `${source}.csv`));
          await p.getByRole('button', { name: 'Import reading history', exact: true }).waitFor();
          await p.locator('#history-import-h').scrollIntoViewIfNeeded();
        },
      ],
    ),
    ['shortlist', '/?view=shortlist', async () => {}],
    [
      'keyboard-focus',
      '/?view=shortlist',
      async (p) => {
        // Skip link, brand, then the nav: focus must be visible at every stop.
        for (let i = 0; i < 3; i++) await p.keyboard.press('Tab');
      },
    ],
    [
      'item-comic-pdf',
      '/?view=library',
      async (p) => {
        await p.getByRole('link', { name: /Shadow Service/ }).click();
        await p.getByRole('heading', { level: 1 }).waitFor();
      },
    ],
    [
      'review',
      '/?view=review',
      async (p) => {
        await p.locator('details.tier4 > summary').click(); // tier 4 is collapsed by default
      },
    ],
    // "Which run?": the demo has no tied comic runs, so this invents one group. Behaviour is
    // covered by app.comics.test.ts.
    [
      'review-runs',
      '/?view=review',
      async (p) => {
        // An invented cover: a plain coloured page, as a data address (allowed by the CSP).
        const cover = (fill: string) =>
          `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="${fill}"/></svg>`)}`;
        await p.route('**/api/review/runs', (route) =>
          route.fulfill({
            json: {
              groups: [
                {
                  key: 'invented-run-group',
                  series: 'Copperline v4',
                  folder: 'Comics/Copperline',
                  itemIds: ['a', 'b', 'c'],
                  numbers: ['1', '2', '3'],
                  runs: [
                    {
                      source: 'metron',
                      seriesId: '1',
                      name: 'Copperline',
                      startYear: 2001,
                      volume: 4,
                      publisher: 'Invented Press',
                      issues: 3,
                      example: {
                        title: 'Copperline #1',
                        year: 2001,
                        coverUrl: cover('#3d6b8f'),
                        url: 'https://metron.cloud/series/invented-copperline-2001/',
                      },
                    },
                    {
                      source: 'metron',
                      seriesId: '2',
                      name: 'Copperline',
                      startYear: 1984,
                      volume: 1,
                      publisher: 'Invented Press',
                      issues: 3,
                      example: { title: 'Copperline #1', year: 1984 },
                    },
                  ],
                },
              ],
            },
          }),
        );
        await p.reload();
        await p.getByRole('heading', { name: 'Which run is it?' }).waitFor();
        await p.unroute('**/api/review/runs');
      },
    ],
    ['health', '/?view=health', async () => {}],
    ['settings', '/?view=settings', async () => {}],
    ['diagnostics', '/?view=diagnostics', async () => {}],
    // Ratings plan stage 4: the demo never refreshes, so Settings shows an invented status here.
    // Behaviour is covered by app.refresh.test.ts.
    [
      'settings-refresh',
      '/?view=settings',
      async (p) => {
        await p.route('**/api/refresh', (route) =>
          route.fulfill({
            json: {
              enabled: true,
              demo: false,
              paused: false,
              running: false,
              lastCheckAt: '2026-11-11T10:20:00.000Z',
              lastBatch: {
                at: '2026-11-11T10:20:00.000Z',
                books: 9,
                requests: 24,
                bySource: { openlibrary: 9, hardcover: 15 },
                stopped: null,
              },
              dueBooks: 41,
              fresh: null,
              sources: [],
              intervals: { active: 7, open: 30, settled: 90 },
            },
          }),
        );
        await p.route('**/api/lookups/fresh', (route) =>
          route.fulfill({
            json: {
              estimate: { books: 3214, requests: 9642, hours: 2.1, days: 2 },
              snapshot: true,
            },
          }),
        );
        await p.reload();
        await p.waitForLoadState('networkidle');
        await p.getByRole('button', { name: 'Look up all books again…' }).click();
        await p.getByText(/^Look up all 3,214 books again/).waitFor();
        await p.locator('.refresh-settings').scrollIntoViewIfNeeded();
        await p.unroute('**/api/refresh');
        await p.unroute('**/api/lookups/fresh');
      },
    ],
    // Reading devices (stages 1–2): the demo never goes online, so the card is shown with an
    // invented connection. Behaviour is covered by app.readerDevices.test.ts.
    ...(['off', 'on'] as const).map(
      (state) =>
        [
          `settings-reader-devices-${state}`,
          '/?view=settings',
          async (p: import('playwright').Page) => {
            const base = {
              connected: false,
              server: null,
              username: null,
              defaultServer: 'https://sync.crosspointreader.com',
              demo: false,
              lastCheckAt: null,
              lastOkAt: null,
              lastError: null,
              checking: false,
              counts: {
                onServer: 0,
                inLibrary: 0,
                byFingerprint: 0,
                byFilename: 0,
                byOwner: 0,
                ambiguous: 0,
                notInLibrary: 0,
                sameNameDifferentFile: 0,
              },
              fingerprints: { done: 3120, of: 3214 },
              waiting: { toConfirm: 0, toMatch: 0 },
            };
            const json =
              state === 'off'
                ? base
                : {
                    ...base,
                    connected: true,
                    server: 'https://sync.crosspointreader.com',
                    username: 'reader',
                    lastCheckAt: '2026-12-04T09:40:00.000Z',
                    lastOkAt: '2026-12-04T09:40:00.000Z',
                    counts: {
                      onServer: 312,
                      inLibrary: 140,
                      byFingerprint: 138,
                      byFilename: 2,
                      byOwner: 0,
                      ambiguous: 0,
                      notInLibrary: 172,
                      sameNameDifferentFile: 6,
                    },
                  };
            const change = (
              id: string,
              title: string,
              to: string,
              pct: number,
              undone = false,
            ) => ({
              id,
              itemId: id,
              title,
              kind: 'progress',
              from: 'not_started',
              to,
              device: 'CrossPoint',
              percentage: pct,
              readAt: 1796380000,
              appliedAt: '2026-12-04T09:40:00.000Z',
              undoneAt: undone ? '2026-12-04T09:45:00.000Z' : null,
              canUndo: !undone,
            });
            const changes = [
              change('c1', 'The Lantern Orchard', 'halfway', 0.52),
              change('c2', 'Quiet Harbour', 'nearly_done', 0.91),
              change('c3', 'A Map of Small Rivers', 'sampled', 0.03, true),
            ];
            await p.route('**/api/reader-devices', (route) => route.fulfill({ json }));
            await p.route('**/api/reader-devices/changes', (route) =>
              route.fulfill({ json: { changes } }),
            );
            await p.reload();
            await p.waitForLoadState('networkidle');
            await p.locator('#reader-devices-h').scrollIntoViewIfNeeded();
            await p.unroute('**/api/reader-devices');
            await p.unroute('**/api/reader-devices/changes');
          },
        ] as [string, string, (p: import('playwright').Page) => Promise<void>],
    ),
    // From your reader (reading devices, stage 3): an invented review, since the demo never
    // goes online. Behaviour is covered by app.readerDevices.test.ts and FromYourReader.test.tsx.
    ...(['confirm', 'match', 'not-owned'] as const).map(
      (tab) =>
        [
          `reader-${tab}`,
          `/?view=reader&tab=${tab}`,
          async (p: import('playwright').Page) => {
            const counts = {
              onServer: 312,
              inLibrary: 140,
              byFingerprint: 138,
              byFilename: 0,
              byOwner: 2,
              ambiguous: 0,
              notInLibrary: 172,
              sameNameDifferentFile: 6,
            };
            const summary = {
              connected: true,
              server: 'https://sync.crosspointreader.com',
              username: 'reader',
              defaultServer: 'https://sync.crosspointreader.com',
              demo: false,
              lastCheckAt: '2026-12-04T09:40:00.000Z',
              lastOkAt: '2026-12-04T09:40:00.000Z',
              lastError: null,
              checking: false,
              counts,
              fingerprints: { done: 3214, of: 3214 },
              waiting: { toConfirm: 4, toMatch: 2 },
            };
            const book = (id: string, title: string, author: string) => ({
              id,
              title,
              creators: [{ name: author }],
              kind: 'fiction',
              coverFileId: null,
              coverItemId: null,
              progress: 'nearly_done',
              fileName: `${title}.epub`,
            });
            const items = Object.fromEntries(
              [
                book('r1', 'The Lantern Orchard', 'Ida Invented'),
                book('r2', 'A Map of Small Rivers', 'Tomas Madeup'),
                book('r3', 'Quiet Harbour', 'Ola Pennant'),
                book('r4', 'The Glass Cartographer', 'Ida Invented'),
                book('r5', 'Salt and Signal', 'Ren Notreal'),
                book('r6', 'Salt and Signal: Second Edition', 'Ren Notreal'),
              ].map((b) => [b.id, b]),
            );
            const finish = (
              itemId: string,
              percentage: number,
              day: string,
              precision: string,
              extra = {},
            ) => ({
              itemId,
              kind: 'finished',
              percentage,
              device: 'CrossPoint',
              readAt: 1796380000,
              markedOnServer: false,
              finishedOn: { value: day, precision },
              startedOn: '2026-11-20',
              ...extra,
            });
            const server = (document: string, title: string, author: string, pct: number) => ({
              document,
              title,
              author,
              filename: `${title.toLowerCase().replaceAll(' ', '-')}.epub`,
              percentage: pct,
              device: 'Readest',
              readAt: 1796300000,
            });
            const review = {
              summary,
              toConfirm: [
                finish('r1', 1, '2026-12-03', 'exact'),
                finish('r2', 0.99, '2026-12-01', 'approximate'),
                finish('r3', 0.91, '2026-11-29', 'approximate', {
                  markedOnServer: true,
                  device: 'Readest',
                }),
                {
                  ...finish('r4', 0.35, '', 'approximate'),
                  kind: 'dnf',
                  markedOnServer: true,
                  finishedOn: null,
                },
              ],
              toMatch: [
                {
                  book: server('d1', 'Quiet Harbour', 'Ola Pennant', 0.42),
                  itemIds: ['r3'],
                  why: 'title',
                },
                {
                  book: server('d2', 'Salt and Signal', 'Ren Notreal', 0.12),
                  itemIds: ['r5', 'r6'],
                  why: 'title',
                },
              ],
              notInLibrary: [
                server('d3', 'A Borrowed Atlas', 'Noor Pretend', 0.2),
                server('d4', 'Winter Library Loan', 'Sam Imaginary', 0.64),
                {
                  ...server('d5', '', '', 0.05),
                  title: null,
                  author: null,
                  filename: 'unnamed-sample.epub',
                },
              ],
              items,
              changes: [],
            };
            await p.route('**/api/reader-devices/review', (route) =>
              route.fulfill({ json: review }),
            );
            await p.route('**/api/state', async (route) => {
              const res = await route.fetch();
              route.fulfill({ response: res, json: { ...(await res.json()), readerWaiting: 6 } });
            });
            await p.reload();
            await p.waitForLoadState('networkidle');
            await p.unroute('**/api/reader-devices/review');
            await p.unroute('**/api/state');
          },
        ] as [string, string, (p: import('playwright').Page) => Promise<void>],
    ),
    [
      'item-look-up-again',
      '/?view=library&q=glass',
      async (p) => {
        await p
          .getByRole('link', { name: /^Glass Harbor$/ })
          .first()
          .click();
        await p.getByRole('button', { name: 'Look up again' }).click();
        await p.getByText(/^Looked up again/).waitFor();
      },
    ],
    // M6: Stats, the export section with a full snapshot taken.
    ['stats', '/?view=stats', async () => {}],
    [
      'settings-export',
      '/?view=settings',
      async (p) => {
        await p.getByRole('button', { name: 'Take a full snapshot' }).click();
        await p.getByText(/^Saved in /).waitFor();
        await p.locator('#export-h').scrollIntoViewIfNeeded();
      },
    ],
  ];
  const problems: string[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    for (const [width, label] of [
      [1280, 'desktop'],
      [390, 'phone'],
    ] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
      });
      // SHOTS=next,tune takes only those (names start with these).
      const only = (process.env.SHOTS ?? '').split(',').filter(Boolean);
      for (const [name, url, act] of shots) {
        if (only.length && !only.some((o) => name.startsWith(o))) continue;
        await page.goto(BASE + url);
        await page.waitForLoadState('networkidle');
        await act(page);
        await page.waitForTimeout(150);
        for (const x of await audit(page)) problems.push(`${name} (${label}, ${scheme}): ${x}`);
        await page.screenshot({
          path: path.join(OUT, `${name}-${label}-${scheme}.png`),
          fullPage: true,
        });
      }
      await page.close();
    }
  }
  await browser.close();
  console.log(`Screenshots in ${OUT}`);
  const unique = [...new Set(problems)];
  if (unique.length) {
    console.log(`\nAccessibility checks found ${unique.length} problem(s):`);
    for (const x of unique) console.log(`  - ${x}`);
    process.exitCode = 1;
  } else console.log('Accessibility checks: no problems found.');
} finally {
  server.kill();
}
