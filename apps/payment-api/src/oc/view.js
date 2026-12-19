/** One place that decides what a session means to a customer, an admin and the main website. */
import { PaymentStatus } from '@youpi/common';

/** A UPI ID (VPA), lower-case: name@handle. */
export const VPA = /^[a-z0-9._-]{2,64}@[a-z0-9]{2,32}$/;

export const PHASES = ['PAY', 'REFERENCE_ONLY', 'VERIFYING', 'UNDER_REVIEW', 'CONFIRMED', 'FAILED', 'EXPIRED'];

export function phaseOf(session, config, now = Date.now()) {
  switch (session.status) {
    case PaymentStatus.RECONCILED:
      return 'CONFIRMED';
    case PaymentStatus.MANUAL_REVIEW:
      return session.manualReviewReason ? 'UNDER_REVIEW' : 'VERIFYING';
    case PaymentStatus.FAILED:
      return 'FAILED';
    case PaymentStatus.EXPIRED:
    case PaymentStatus.CANCELLED:
      return 'EXPIRED';
    case PaymentStatus.ACTIVE: {
      if (session.expiresAt.getTime() <= now) return 'EXPIRED';
      return payDeadline(session, config) > now ? 'PAY' : 'REFERENCE_ONLY';
    }
    default:
      // Unexpected for OC (for example an observer match): never call it paid.
      return 'UNDER_REVIEW';
  }
}

export function payDeadline(session, config) {
  return session.expiresAt.getTime() - config.referenceGraceMinutes * 60_000;
}

/** Status values used in the integration contract. */
export function integrationStatus(phase) {
  return {
    PAY: 'AWAITING_PAYMENT',
    REFERENCE_ONLY: 'AWAITING_PAYMENT',
    VERIFYING: 'PENDING_VERIFICATION'
  }[phase] || phase;
}

export const paymentCode = sessionId => `OC-${sessionId.replace(/-/g, '').slice(0, 10).toUpperCase()}`;
export const verificationStatus = status => (status === PaymentStatus.RECONCILED ? 'RECONCILED' : 'NOT_RECONCILED');
