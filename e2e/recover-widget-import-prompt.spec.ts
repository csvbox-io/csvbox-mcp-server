import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import {
  selectPrompt,
  fillField,
  getPrompt,
  readPromptText,
  closePromptMessages,
} from './support/tool-page';

/**
 * The `recover_widget_import` prompt, rendered through the Inspector.
 *
 * A prompt carries a procedure no tool description can hold, because recovery
 * is four calls with a stop condition in the middle. What matters is that the
 * rendered text still carries that order and that stop — a prompt that lost
 * step 4 would send a model to `submit_file` with a null URL and turn "this
 * import is past retention" into a confusing validation error.
 */
test.describe('recover_widget_import prompt', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
    await selectPrompt(page, 'Recover a Failed CSVBox Import');
  });

  test('the rendered prompt carries the slug, the ordered steps and the stop condition', async ({
    page,
  }) => {
    await fillField(page, 'slug', 'imp_failed_42');
    await getPrompt(page);
    const text = await readPromptText(page);

    // The argument reaches the rendered text.
    expect(text).toContain('imp_failed_42');

    // Each call the procedure makes is named.
    for (const call of ['get_import', 'raw_file_url', 'submit_file']) {
      expect(text, `the prompt no longer mentions ${call}`).toContain(call);
    }

    // And the steps are in order.
    //
    // Anchored on each step's opening PHRASE, not on "1." / "2." and not on
    // the first mention of each term. Two things rule those out, both
    // confirmed against the live panel rather than assumed:
    //
    //  - The Inspector renders the message as markdown, so the numbered list
    //    becomes an <ol> and the numbers are not in `textContent` at all.
    //    Backticks are consumed the same way, so `get_import` arrives as
    //    get_import.
    //  - The prose above the steps already discusses `status` and
    //    `retry_import`, so a first-occurrence ordering check fails on
    //    perfectly correct text.
    const flat = text.replace(/\s+/g, ' ');
    const markers = [
      'Call get_import with the slug below',
      'Check status.',
      'Read the raw-file URL',
      'is null, STOP',
    ];
    const positions = markers.map((marker) => flat.indexOf(marker));
    expect(
      positions.every((position) => position >= 0),
      `a step is missing from the rendered prompt: ${JSON.stringify(
        markers.filter((_, index) => positions[index] < 0)
      )}`
    ).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    // The stop condition, which is the whole reason the order matters.
    expect(text).toContain('STOP');
    expect(text).toContain('retention');
    // And the guidance that this is the second-import path, not the default —
    // retry_import is cheaper and now works for every origin.
    expect(text).toContain('retry_import');

    await closePromptMessages(page);
  });

  test('an optional re-target argument appears only when supplied', async ({
    page,
  }) => {
    await fillField(page, 'slug', 'imp_failed_42');
    await getPrompt(page);
    const withoutTarget = await readPromptText(page);
    expect(withoutTarget).not.toContain('instead of the import');
    await closePromptMessages(page);

    await fillField(page, 'sheet_license_key', 'lic_other_sheet');
    await getPrompt(page);
    const withTarget = await readPromptText(page);
    expect(withTarget).toContain('lic_other_sheet');
    await closePromptMessages(page);
  });

  test('a slug carrying instruction-shaped text is rendered as inert text', async ({
    page,
  }) => {
    // The slug is interpolated raw into the prompt body, so it is the one
    // injection point this prompt has. The payload must appear as text and
    // must not execute anything in the client — the `page` fixture fails the
    // test if any dialog fires.
    const payload = '<img src=x onerror="alert(1)">';
    await fillField(page, 'slug', payload);
    await getPrompt(page);
    const text = await readPromptText(page);

    expect(text).toContain('onerror');
    expect(await page.locator('img[src="x"]').count()).toBe(0);

    await closePromptMessages(page);
  });
});
