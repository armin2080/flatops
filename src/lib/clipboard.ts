// clipboard.ts — copy text to the clipboard inside a Telegram Mini App webview.
//
// `navigator.clipboard` is not available in every Telegram webview (and requires
// a secure context + user gesture), so fall back to the legacy
// textarea + execCommand approach.

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }

  try {
    const area = document.createElement('textarea');
    area.value = text;
    // Keep it out of view but focusable.
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);

    const selection = document.getSelection();
    const previous = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');

    document.body.removeChild(area);
    if (previous && selection) {
      selection.removeAllRanges();
      selection.addRange(previous);
    }
    return ok;
  } catch {
    return false;
  }
}

/**
 * Format an integer cents value as a plain decimal for pasting into a payment
 * amount field, e.g. 2412 -> "24.12".
 */
export function centsToPlainAmount(cents: number): string {
  const v = Math.abs(Math.round(cents));
  return `${Math.floor(v / 100)}.${String(v % 100).padStart(2, '0')}`;
}
