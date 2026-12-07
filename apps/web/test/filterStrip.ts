import { expect } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';

/**
 * Reading the desktop filter strip of a list the way a characterization test needs it (FSD §3.3).
 *
 * The strip is drawn from filter descriptors by a renderer, and the renderer is what a refactor of
 * the strip replaces. So the shape below is taken from the rendered DOM, not from the descriptors:
 * a control that changed its kind, width, placeholder, order or state shows up here even when every
 * descriptor stayed the same.
 */

export interface StripControl {
  /** What the control is, by the antd root class it renders. */
  kind: 'select' | 'multiSelect' | 'range' | 'checkbox' | 'input' | 'button' | 'other';
  /** Placeholder text; the two boundary hints for a range. */
  placeholder?: string | string[];
  /** Inline width, as written into the control's style. */
  width?: string;
  /** The visible text of a checkbox or a button. */
  text?: string;
  checked?: boolean;
  disabled?: boolean;
  /** A select's own search box: the strip's selects are searchable or not by design. */
  searchable?: boolean;
}

function strip(): HTMLElement {
  const found = document.querySelector<HTMLElement>('.page-layout__filters');
  if (!found) throw new Error('на экране нет полосы фильтров десктопа');
  return found;
}

/**
 * The control a strip item holds. A `Space` item wraps exactly one control, and the control's root
 * element is the first one inside it.
 */
function shapeOf(root: Element): StripControl {
  const cls = root.classList;
  const width = (root as HTMLElement).style?.width || undefined;
  const disabled = [...cls].some((c) => c.endsWith('-disabled')) || undefined;
  if (cls.contains('ant-select')) {
    const multiple = cls.contains('ant-select-multiple');
    const placeholder =
      root.querySelector('.ant-select-placeholder')?.textContent ??
      root.querySelector('input')?.getAttribute('placeholder') ??
      undefined;
    return {
      kind: multiple ? 'multiSelect' : 'select',
      placeholder: placeholder || undefined,
      width,
      disabled,
      searchable: cls.contains('ant-select-show-search'),
    };
  }
  if (cls.contains('ant-picker')) {
    const hints = [...root.querySelectorAll('input')].map(
      (i) => i.getAttribute('placeholder') ?? '',
    );
    return { kind: 'range', placeholder: hints, width, disabled };
  }
  if (cls.contains('ant-checkbox-wrapper')) {
    const input = root.querySelector<HTMLInputElement>('input[type="checkbox"]');
    return {
      kind: 'checkbox',
      text: root.textContent?.trim(),
      checked: input?.checked ?? false,
      disabled,
    };
  }
  if (cls.contains('ant-btn')) {
    return { kind: 'button', text: root.textContent?.trim(), disabled };
  }
  const input = root.matches('input') ? root : root.querySelector('input');
  if (input) {
    return {
      kind: 'input',
      placeholder: input.getAttribute('placeholder') ?? undefined,
      width,
      disabled,
    };
  }
  return { kind: 'other', text: root.textContent?.trim() };
}

/**
 * The strip's controls in their order on screen, undefined fields dropped. A select that holds the
 * focus puts its screen-reader announcer (`aria-live`) in front of itself, so that one is skipped.
 */
export function stripShape(): StripControl[] {
  const items = strip().querySelectorAll(':scope .ant-space-item');
  return [...items]
    .map((item) => [...item.children].find((el) => !el.matches('[aria-live]')))
    .filter((el): el is Element => el != null)
    .map(shapeOf)
    .map(
      (shape) =>
        Object.fromEntries(
          Object.entries(shape).filter(([, value]) => value !== undefined),
        ) as StripControl,
    );
}

/**
 * A strip select by the placeholder it shows while empty, or by the chosen option it shows: a
 * select that holds an «all» stand-in (X5) has no empty state.
 */
function stripSelect(placeholder: string): HTMLElement {
  const found = [...strip().querySelectorAll('.ant-select')].find(
    (el) =>
      el.querySelector('.ant-select-placeholder')?.textContent === placeholder ||
      el.querySelector('input')?.getAttribute('placeholder') === placeholder ||
      el.querySelector('.ant-select-content-has-value')?.textContent === placeholder,
  );
  if (!found) throw new Error(`в полосе нет поля с подсказкой «${placeholder}»`);
  return found as HTMLElement;
}

/**
 * Open a strip select and click one of its options. Every open dropdown is searched and the last
 * match wins: a dropdown opened earlier stays in the document (its closing animation never ends in
 * jsdom), and the test setup gives every field the same generated id, so neither visibility nor
 * `aria-controls` tells the dropdowns apart.
 */
export async function pickInStrip(placeholder: string, optionText: string): Promise<void> {
  const field = stripSelect(placeholder);
  fireEvent.mouseDown(field.querySelector('.ant-select-content') ?? field);
  const option = await waitFor(() => {
    const found = [
      ...document.querySelectorAll<HTMLElement>(
        '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
      ),
    ].filter((o) => o.textContent === optionText);
    if (found.length === 0) throw new Error(`варианта «${optionText}» в списке нет`);
    return found.at(-1)!;
  });
  fireEvent.click(option);
}

/** The chosen option each strip select shows, in strip order; `undefined` for an empty one. */
export function stripSelectValues(): (string | undefined)[] {
  return [...strip().querySelectorAll('.ant-select:not(.ant-select-multiple)')].map(
    (el) => el.querySelector('.ant-select-content-has-value')?.textContent ?? undefined,
  );
}

/** Tick a strip checkbox by its label. */
export function clickStripCheckbox(label: string): void {
  const wrapper = [...strip().querySelectorAll('.ant-checkbox-wrapper')].find(
    (el) => el.textContent?.trim() === label,
  );
  if (!wrapper) throw new Error(`в полосе нет флажка «${label}»`);
  fireEvent.click(wrapper.querySelector('input')!);
}

/**
 * Type both boundaries of the strip's period. The calendar does not open with a mouse in jsdom;
 * antd takes a typed value on Enter (the same way as `users-audit.test.tsx`).
 */
export function typeStripRange(from: string, to: string): void {
  const inputs = [...strip().querySelectorAll<HTMLInputElement>('.ant-picker-input input')];
  expect(inputs.length, 'поля периода').toBe(2);
  for (const [index, text] of [from, to].entries()) {
    const input = inputs[index]!;
    fireEvent.mouseDown(input);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
  }
}

/** One row of the phone filter sheet as a person reads it. */
export interface SheetRow {
  /** The caption above the field, or a checkbox's own text. */
  label: string;
  kind: 'select' | 'multiSelect' | 'range' | 'switch' | 'checkbox' | 'input' | 'other';
  placeholder?: string;
}

/**
 * Open the phone filter sheet and read its rows in order. Pins what the phone shows from the same
 * descriptors the desktop strip now draws: a migration that changes a label or a kind there shows
 * up here.
 */
export async function sheetShape(): Promise<SheetRow[]> {
  fireEvent.click(await screen.findByRole('button', { name: /Фильтры/ }));
  const rows = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('.filter-sheet__row')];
    if (found.length === 0) throw new Error('шит фильтров не открылся');
    return found;
  });
  return rows.map((row) => {
    const caption = row.querySelector('.filter-sheet__label')?.textContent?.trim();
    const select = row.querySelector('.ant-select');
    if (select) {
      const placeholder = select.querySelector('.ant-select-placeholder')?.textContent ?? undefined;
      return {
        label: caption ?? '',
        kind: select.classList.contains('ant-select-multiple') ? 'multiSelect' : 'select',
        ...(placeholder ? { placeholder } : {}),
      };
    }
    if (row.querySelector('.ant-picker')) return { label: caption ?? '', kind: 'range' };
    if (row.querySelector('.ant-switch')) return { label: caption ?? '', kind: 'switch' };
    const checkbox = row.querySelector('.ant-checkbox-wrapper');
    if (checkbox) return { label: caption ?? checkbox.textContent?.trim() ?? '', kind: 'checkbox' };
    const input = row.querySelector('input');
    if (input) {
      const placeholder = input.getAttribute('placeholder') ?? undefined;
      return { label: caption ?? '', kind: 'input', ...(placeholder ? { placeholder } : {}) };
    }
    return { label: caption ?? '', kind: 'other' };
  });
}

/**
 * The options a phone sheet select offers, by the caption above it, in the order listed. The sheet
 * must already be open (`sheetShape`). A dropdown that was opened earlier stays in the document in
 * jsdom (its closing animation never ends), so the read is only unambiguous while this is the one
 * select opened in the render; with two dropdowns open it fails instead of mixing their options.
 */
export async function sheetOptions(caption: string): Promise<string[]> {
  const row = [...document.querySelectorAll<HTMLElement>('.filter-sheet__row')].find(
    (el) => el.querySelector('.filter-sheet__label')?.textContent?.trim() === caption,
  );
  const field = row?.querySelector('.ant-select');
  if (!field) throw new Error(`в шите нет поля «${caption}»`);
  fireEvent.mouseDown(field.querySelector('.ant-select-content') ?? field);
  return waitFor(() => {
    const open = document.querySelectorAll<HTMLElement>(
      '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
    );
    if (open.length === 0) throw new Error(`список поля «${caption}» не открылся`);
    if (open.length > 1) {
      throw new Error(`открыто ${open.length} списков: открывайте в одном рендере один список`);
    }
    return [...open[0]!.querySelectorAll<HTMLElement>('.ant-select-item-option')].map(
      (o) => o.textContent ?? '',
    );
  });
}

/** The phone panel's search field: its hint and whether it waits for the submit button (X4). */
export function panelSearch(): { placeholder: string | null; submit: boolean } {
  const field = document.querySelector<HTMLInputElement>('.list-toolbar input');
  if (!field) throw new Error('на панели телефона нет поиска');
  return {
    placeholder: field.getAttribute('placeholder'),
    submit: !!document.querySelector('.list-toolbar .ant-input-search-btn'),
  };
}

function stripInput(placeholder: string): HTMLInputElement {
  const input = strip().querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
  if (!input) throw new Error(`в полосе нет поля ввода с подсказкой «${placeholder}»`);
  return input;
}

/** Type into a strip text field found by its hint, without submitting. */
export function typeInStrip(placeholder: string, text: string): void {
  fireEvent.change(stripInput(placeholder), { target: { value: text } });
}

/**
 * Press Enter in a strip text field. Enter applies a search in both modes (X4), so a test that
 * pins «only on Enter» must type, wait out the pause (`DeferredSearchInput` waits 300 ms), see
 * no request, and only then call this.
 */
export function pressEnterInStrip(placeholder: string): void {
  fireEvent.keyDown(stripInput(placeholder), { key: 'Enter', code: 'Enter', charCode: 13 });
}

/** Longer than the search's pause in typing, so a field that applies on a pause has applied. */
export const PAST_SEARCH_PAUSE_MS = 500;
