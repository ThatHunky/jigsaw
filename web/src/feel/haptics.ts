// Haptics. Android/Chrome: the Vibration API with tuned patterns.
// iOS Safari has no Vibration API; toggling a hidden <input switch> produces
// the system "tick" on iOS 18+. That trick is best-effort and must be checked
// on a real device (see the on-device checklist).

export type Haptic = 'pickup' | 'magnet' | 'snap' | 'impact' | 'merge' | 'edge' | 'complete' | 'ui';

const canVibrate = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1);

let enabled = true;
let iosLabel: HTMLLabelElement | null = null;

export function setHaptics(on: boolean) {
  enabled = on;
}

export function hapticsSupported() {
  return canVibrate || isIOS;
}

function iosTick() {
  if (!iosLabel) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    label.append(input);
    label.setAttribute('aria-hidden', 'true');
    label.style.cssText = 'position:fixed;left:-200px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.append(label);
    iosLabel = label;
  }
  iosLabel.click();
}

function iosPattern(times: number[]) {
  for (const t of times) {
    if (t === 0) iosTick();
    else setTimeout(iosTick, t);
  }
}

/** `strength` 0..1 scales impact-type feedback. */
export function haptic(kind: Haptic, strength = 1) {
  if (!enabled) return;
  if (canVibrate) {
    switch (kind) {
      case 'pickup': navigator.vibrate(9); break;
      case 'magnet': navigator.vibrate(5); break;
      case 'snap': navigator.vibrate(12); break;
      case 'impact': navigator.vibrate(Math.round(12 + strength * 26)); break;
      case 'merge': navigator.vibrate([16, 38, 24]); break;
      case 'edge': navigator.vibrate([18, 60, 18, 60, 34]); break;
      case 'complete': navigator.vibrate([30, 70, 30, 70, 30, 70, 140]); break;
      case 'ui': navigator.vibrate(6); break;
    }
  } else if (isIOS) {
    switch (kind) {
      case 'pickup': case 'impact': case 'ui': case 'magnet': iosPattern([0]); break;
      case 'snap': break; // the landing impact carries the snap on iOS
      case 'merge': iosPattern([0, 90]); break;
      case 'edge': iosPattern([0, 110, 220]); break;
      case 'complete': iosPattern([0, 100, 200, 300, 480]); break;
    }
  }
}
