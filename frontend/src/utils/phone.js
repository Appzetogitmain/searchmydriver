/**
 * Phone-number helpers, kept in their own module so both `placeCall` and
 * `useWebRTC` can use them without importing each other.
 */

/** `tel:` link for an Indian mobile (adds +91 to bare 10-digit numbers). */
export function telHref(phone) {
  if (!phone) return null;
  const raw = String(phone).trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (raw.startsWith('+')) return `tel:+${digits}`;
  if (digits.length === 10) return `tel:+91${digits}`;
  return `tel:+${digits}`;
}
