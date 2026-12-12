import { useCallback, useEffect, useState } from 'react';
import { MicOff } from 'lucide-react';
import toast from 'react-hot-toast';
import { canUseAppCalling } from '../hooks/useWebRTC';
import { isNativeWebView } from '../utils/nativeMic';
import { acquireMicrophone, micErrorMessage } from '../utils/micAccess';

/**
 * In-app calls need the microphone, and the moment to discover it is missing
 * is *not* when a customer is waiting on the other end. This checks quietly
 * and only renders when there is something to fix:
 *
 *   - permission already denied → tell them where to change it
 *   - native wrapper, not yet granted → one tap to grant it up front
 *
 * In a plain browser with an un-asked permission it renders nothing: the
 * browser's own prompt at call time is the better experience.
 */
export default function MicPermissionBanner({ className = '' }) {
  // unknown|granted|denied|prompt|unsupported
  const [state, setState] = useState(() => (canUseAppCalling() ? 'unknown' : 'unsupported'));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (state === 'unsupported') return undefined;
    let status;
    let cancelled = false;
    const onChange = () => !cancelled && setState(status.state);
    (async () => {
      try {
        status = await navigator.permissions.query({ name: 'microphone' });
        if (cancelled) return;
        setState(status.state);
        status.addEventListener?.('change', onChange);
      } catch {
        // Safari and most WebViews don't expose the microphone permission.
        if (!cancelled) setState(isNativeWebView() ? 'prompt' : 'granted');
      }
    })();
    return () => {
      cancelled = true;
      status?.removeEventListener?.('change', onChange);
    };
    // Runs once: `state` is only read here to skip unsupported devices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const grant = useCallback(async () => {
    setBusy(true);
    try {
      // `probe` releases the device again straight away: holding it here is
      // what makes the real call fail with "mic in use by another app".
      await acquireMicrophone({ probe: true });
      setState('granted');
      toast.success('Microphone enabled — in-app calls are ready.');
    } catch (err) {
      // A busy device is not a blocked one — don't tell them to go to
      // Settings when the fix is to close the other app and tap again.
      const blocked = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      setState(blocked ? 'denied' : 'prompt');
      toast.error(micErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const showGrant = state === 'prompt' && isNativeWebView();
  if (state !== 'denied' && !showGrant) return null;

  return (
    <div
      className={`flex items-start gap-3 rounded-2xl bg-amber-50 border border-amber-200 p-3 ${className}`}
    >
      <MicOff className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <p className="text-xs font-bold text-amber-900">
          {state === 'denied' ? 'Microphone is blocked' : 'Enable in-app calling'}
        </p>
        <p className="text-[11px] text-amber-800 mt-0.5">
          {state === 'denied'
            ? 'In-app calls need the microphone. Allow it in your app/browser settings — until then, Call uses your phone dialer.'
            : 'Allow microphone access so you can talk inside the app.'}
        </p>
      </div>
      {showGrant ? (
        <button
          type="button"
          onClick={grant}
          disabled={busy}
          className="shrink-0 px-3 py-1.5 rounded-xl bg-amber-600 text-white text-xs font-bold disabled:opacity-60"
        >
          {busy ? 'Asking…' : 'Allow'}
        </button>
      ) : null}
    </div>
  );
}
