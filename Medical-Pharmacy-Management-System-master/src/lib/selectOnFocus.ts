import type React from 'react';

/**
 * Selects a quantity field's whole value when the user moves into it, so the next digit replaces it
 * (1 then 5 gives 5, not 15). Keyboard focus (Tab) selects on focus. A mouse click focuses the field on
 * mouse-down, and the mouse-up that follows moves the cursor and undoes that selection in Chromium, so
 * after the click that focused the field the value is selected again. Later clicks inside a focused field
 * place the cursor as usual. Only `select()` is used: it works on number inputs, `setSelectionRange()`
 * does not. Events only: no value, validation or state.
 */
const focusedByClick = new WeakSet<HTMLInputElement>();

export const selectOnFocus = {
  onMouseDown: (e: React.MouseEvent<HTMLInputElement>) => {
    if (document.activeElement !== e.currentTarget) focusedByClick.add(e.currentTarget);
  },
  onFocus: (e: React.FocusEvent<HTMLInputElement>) => {
    e.currentTarget.select();
  },
  onMouseUp: (e: React.MouseEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    if (!focusedByClick.has(el)) return;
    focusedByClick.delete(el);
    setTimeout(() => { if (document.activeElement === el) el.select(); }, 0);
  },
  onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
    focusedByClick.delete(e.currentTarget);
  },
};
