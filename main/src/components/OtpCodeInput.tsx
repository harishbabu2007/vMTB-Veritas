import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';

/**
 * The shared 6-box OTP input (issue #71).
 *
 * Replaces five hand-rolled copies of the same widget -- each with its own
 * digit/backspace/paste handlers and its own input markup, already drifting
 * (two different box sizes, one copy with `maxLength={6}`, paste handled in
 * two different places). Behaviour is the same everywhere: digits only, one
 * digit per box, Backspace steps back, pasted digits fill the remaining
 * boxes, first box autofocused.
 */

export interface OtpCodeInputHandle {
  /** Focus one box; defaults to the first. */
  focus: (index?: number) => void;
}

type OtpSize = 'sm' | 'md' | 'lg';

export interface OtpCodeInputProps {
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Box size; `sm` is the profile dialog, `md`/`lg` the full-page flows. */
  size?: OtpSize;
  /** Defaults to a centered row, which is what every full-page flow uses. */
  containerClassName?: string;
  /** Prefix for input ids/aria labels so several flows can coexist. */
  idPrefix?: string;
}

const SIZE_CLASSES: Record<OtpSize, string> = {
  // `min-w-0` so the boxes can shrink: the profile dialog puts this row in a
  // half-width grid column, and six `w-9` boxes plus gaps are wider than that
  // at the `sm` breakpoint — without it they overflowed into the next column.
  // They only shrink when the row is too wide; otherwise they stay `w-9`.
  sm: 'w-9 min-w-0 h-10 text-sm font-semibold',
  md: 'w-11 h-12 text-xl font-bold transition',
  lg: 'w-12 h-12 text-lg font-semibold',
};

const DEFAULT_CONTAINER: Record<OtpSize, string> = {
  sm: 'flex gap-1.5',
  md: 'flex justify-center gap-2',
  lg: 'flex justify-center gap-2',
};

export const OtpCodeInput = forwardRef<OtpCodeInputHandle, OtpCodeInputProps>(
  function OtpCodeInput(
    { value, onChange, disabled, autoFocus, size = 'lg', containerClassName, idPrefix = 'otp' },
    ref
  ) {
    const inputsRef = useRef<(HTMLInputElement | null)[]>([]);

    const focusBox = useCallback((index: number) => {
      inputsRef.current[Math.max(0, Math.min(5, index))]?.focus();
    }, []);

    // The boxes are disabled while a verify is in flight, and browsers blur a
    // focused input the moment it becomes disabled -- without putting focus
    // back when it is enabled again. So after a wrong code every box was left
    // unfocused and the user had to click one before typing. Track that
    // transition and put focus back on the first empty box (box 0 when the
    // wrong code is still filling all six). Guarded by the ref so it never
    // fires on mount or while simply typing.
    const wasDisabled = useRef(false);

    useEffect(() => {
      if (wasDisabled.current && !disabled) {
        const firstEmpty = value.findIndex((digit) => !digit);
        focusBox(firstEmpty === -1 ? 0 : firstEmpty);
      }
      wasDisabled.current = !!disabled;
    }, [disabled, value, focusBox]);

    useImperativeHandle(ref, () => ({ focus: (index = 0) => focusBox(index) }), [focusBox]);

    const commit = useCallback(
      (next: string[], focusIndex: number) => {
        onChange(next);
        focusBox(focusIndex);
      },
      [onChange, focusBox]
    );

    const handleChange = (index: number, raw: string) => {
      const digits = raw.replace(/\D/g, '');

      // More than one digit in a single change event is a paste that the
      // browser resolved into the box: fill from this box onward.
      if (digits.length > 1) {
        const next = [...value];
        let written = 0;
        for (let i = 0; i < digits.length && index + i < 6; i++) {
          next[index + i] = digits[i];
          written++;
        }
        commit(next, Math.min(index + written, 5));
        return;
      }

      const next = [...value];
      next[index] = digits.slice(-1);
      commit(next, digits ? Math.min(index + 1, 5) : index);
    };

    const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Backspace' && !value[index] && index > 0) {
        focusBox(index - 1);
      }
    };

    const handlePaste = (e: React.ClipboardEvent) => {
      e.preventDefault();
      const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
      if (!pasted) return;
      const next = [...value];
      for (let i = 0; i < pasted.length; i++) {
        next[i] = pasted[i];
      }
      commit(next, Math.min(pasted.length, 5));
    };

    return (
      <div className={containerClassName ?? DEFAULT_CONTAINER[size]} onPaste={handlePaste}>
        {value.map((digit, index) => (
          <input
            key={index}
            id={`${idPrefix}-${index}`}
            ref={(el) => {
              inputsRef.current[index] = el;
            }}
            type="text"
            inputMode="numeric"
            maxLength={1}
            value={digit}
            aria-label={`Digit ${index + 1} of 6`}
            onChange={(e) => handleChange(index, e.target.value)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            // Select the digit on focus: after a failed verify the boxes
            // still hold the wrong code, and with maxLength={1} the browser
            // won't type into a filled box unless its content is selected —
            // so the keystroke replaces the old digit, commit moves focus
            // (and selection) to the next box, and the new code can be typed
            // straight over the old one.
            onFocus={(e) => e.target.select()}
            disabled={disabled}
            autoFocus={autoFocus && index === 0}
            className={`${SIZE_CLASSES[size]} text-center border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-0`}
          />
        ))}
      </div>
    );
  }
);
