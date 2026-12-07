import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Input } from 'antd';

const SEARCH_DEBOUNCE_MS = 300;

type DeferredSearchInputProps = Omit<
  ComponentProps<typeof Input>,
  'value' | 'onChange' | 'onPressEnter'
> & {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  /**
   * When the typed text reaches the list. `pause` (the default) — after a short pause in typing.
   * `enter` — only on Enter or the search button, which the field then shows (owner, 07.12.2026,
   * X4: lists searched by a whole number or name, where every pause would fetch a useless page).
   * Enter also applies at once in `pause` mode. Emptying the field applies at once only in `enter`
   * mode, where it is the one edit that needs no submit key; in `pause` mode the clear cross is an
   * ordinary edit and waits for the same timer as typing.
   */
  applyOn?: 'pause' | 'enter';
};

/** Keep the draft visible while a server list catches up with the submitted search. */
export function DeferredSearchInput({
  value,
  onChange,
  applyOn = 'pause',
  ...inputProps
}: DeferredSearchInputProps) {
  const [text, setText] = useState(value ?? '');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const submitted = useRef<string | undefined>(value);

  // Acknowledging our own trimmed query must not erase a space typed after the last pause.
  useEffect(() => {
    if (value !== submitted.current) {
      clearTimeout(timer.current);
      submitted.current = value;
      setText(value ?? '');
    }
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const send = (raw: string) => {
    const next = raw.trim() || undefined;
    if (next === submitted.current) return;
    submitted.current = next;
    onChange(next);
  };

  if (applyOn === 'enter') {
    return (
      <Input.Search
        {...inputProps}
        allowClear
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          if (event.target.value === '') send('');
        }}
        onSearch={(typed) => send(typed)}
      />
    );
  }

  return (
    <Input
      {...inputProps}
      allowClear
      value={text}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => send(next), SEARCH_DEBOUNCE_MS);
      }}
      onPressEnter={() => {
        clearTimeout(timer.current);
        send(text);
      }}
    />
  );
}
