import { expect } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';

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

/** The strip's controls in their order on screen, undefined fields dropped. */
export function stripShape(): StripControl[] {
  const items = strip().querySelectorAll(':scope .ant-space-item');
  return [...items]
    .map((item) => item.firstElementChild)
    .filter((el): el is Element => el != null)
    .map(shapeOf)
    .map(
      (shape) =>
        Object.fromEntries(
          Object.entries(shape).filter(([, value]) => value !== undefined),
        ) as StripControl,
    );
}

/** A strip select by the placeholder it shows while empty. */
function stripSelect(placeholder: string): HTMLElement {
  const found = [...strip().querySelectorAll('.ant-select')].find(
    (el) =>
      el.querySelector('.ant-select-placeholder')?.textContent === placeholder ||
      el.querySelector('input')?.getAttribute('placeholder') === placeholder,
  );
  if (!found) throw new Error(`в полосе нет поля с подсказкой «${placeholder}»`);
  return found as HTMLElement;
}

/** Open a strip select and click one of its options. */
export async function pickInStrip(placeholder: string, optionText: string): Promise<void> {
  const field = stripSelect(placeholder);
  fireEvent.mouseDown(field.querySelector('.ant-select-content') ?? field);
  const option = await waitFor(() => {
    const dropdown = [...document.querySelectorAll('.ant-select-dropdown')].find(
      (d) => !d.classList.contains('ant-select-dropdown-hidden'),
    );
    const found = [
      ...(dropdown?.querySelectorAll<HTMLElement>('.ant-select-item-option') ?? []),
    ].find((o) => o.textContent === optionText);
    if (!found) throw new Error(`варианта «${optionText}» в списке нет`);
    return found;
  });
  fireEvent.click(option);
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
