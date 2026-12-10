import toast from 'react-hot-toast';
import useCallStore from '../store/useCallStore';
import useSocketStore from '../store/useSocketStore';
import { canUseAppCalling } from '../hooks/useWebRTC';
import { telHref } from './phone';

// Re-exported for the pages that already import it from here.
export { telHref };

/**
 * The one entry point for every "Call" button on a trip.
 *
 * Prefers the in-app (WebRTC) call. Falls back to the phone dialer when
 * in-app calling can't work here (insecure context, unsupported browser, or
 * socket offline) and a number is known — and, via `useWebRTC`, when an
 * in-app call is attempted but the microphone or the media path fails.
 */
export function placeCall({ bookingId, name, photo, phone }) {
  const { startCall, callState } = useCallStore.getState();
  if (callState !== 'idle') {
    // Without this the button would appear dead while a call is up.
    toast('You are already on a call', { icon: '\ud83d\udcde' });
    return;
  }

  const socketReady = Boolean(useSocketStore.getState().socket?.connected);
  if (bookingId && startCall && canUseAppCalling() && socketReady) {
    // `phone` is handed over too: if the in-app call can't be set up or the
    // media never connects, useWebRTC falls back to the phone dialer.
    startCall(bookingId, name, photo, phone);
    return;
  }

  const href = telHref(phone);
  if (href) {
    window.location.href = href;
    return;
  }
  toast.error(socketReady ? 'Calling is not available on this device.' : 'You are offline. Reconnecting…');
}
