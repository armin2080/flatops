import { useEffect, useRef, useState } from 'react';
import { copyText } from '../lib/clipboard';

interface Props {
  value: string;
  label?: string;
  /** Accessible description of what is being copied. */
  title?: string;
}

/**
 * A small "Copy" button that copies `value` to the clipboard and briefly
 * confirms it. Used to move a computed amount into another app by hand.
 */
export default function CopyButton({ value, label = 'Copy', title }: Props) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);

  const onClick = async () => {
    const ok = await copyText(value);
    setState(ok ? 'ok' : 'fail');
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1600);
  };

  return (
    <button
      type="button"
      className={`copy-btn ${state === 'ok' ? 'copy-btn--ok' : ''} ${state === 'fail' ? 'copy-btn--fail' : ''}`}
      onClick={onClick}
      title={title || `Copy ${value}`}
      aria-label={title || `Copy ${value}`}
    >
      {state === 'ok' ? '✓ Copied' : state === 'fail' ? 'Copy failed' : `⧉ ${label}`}
    </button>
  );
}
