/// <reference types="jest" />
import {
  isAllowedTransition,
  isPaymentStatus,
  resolveTargetStatus,
} from './payment-status';

describe('payment-status state machine', () => {
  describe('resolveTargetStatus', () => {
    it('maps AUTHORISATION success to authorized', () => {
      expect(resolveTargetStatus('AUTHORISATION', true)).toBe('authorized');
    });

    it('maps AUTHORISATION failure to failed', () => {
      expect(resolveTargetStatus('AUTHORISATION', false)).toBe('failed');
    });

    it('maps CAPTURE success to captured', () => {
      expect(resolveTargetStatus('CAPTURE', true)).toBe('captured');
    });

    it('maps REFUND success to refunded', () => {
      expect(resolveTargetStatus('REFUND', true)).toBe('refunded');
    });

    it('returns null for unsupported event types', () => {
      expect(resolveTargetStatus('CHARGEBACK', true)).toBeNull();
      expect(resolveTargetStatus('CANCEL_OR_REFUND', true)).toBeNull();
    });

    it('returns null for CAPTURE/REFUND failures (not modelled)', () => {
      expect(resolveTargetStatus('CAPTURE', false)).toBeNull();
      expect(resolveTargetStatus('REFUND', false)).toBeNull();
    });
  });

  describe('isAllowedTransition', () => {
    it('allows the happy-path lifecycle', () => {
      expect(isAllowedTransition('created', 'authorized')).toBe(true);
      expect(isAllowedTransition('authorized', 'captured')).toBe(true);
      expect(isAllowedTransition('captured', 'refund_pending')).toBe(true);
      expect(isAllowedTransition('refund_pending', 'refunded')).toBe(true);
    });

    it('allows created -> failed (auth failure)', () => {
      expect(isAllowedTransition('created', 'failed')).toBe(true);
    });

    it('allows the refund safety-net transitions', () => {
      // partial refund completes back to captured so more refunds can follow
      expect(isAllowedTransition('refund_pending', 'captured')).toBe(true);
      // webhook landing before refund_pending persists can finalize directly
      expect(isAllowedTransition('captured', 'refunded')).toBe(true);
    });

    it('rejects terminal -> anything and illegal moves', () => {
      expect(isAllowedTransition('failed', 'authorized')).toBe(false);
      expect(isAllowedTransition('refunded', 'captured')).toBe(false);
      expect(isAllowedTransition('authorized', 'refunded')).toBe(false);
      expect(isAllowedTransition('captured', 'failed')).toBe(false);
      expect(isAllowedTransition('created', 'captured')).toBe(false);
    });
  });

  describe('isPaymentStatus', () => {
    it('recognises known statuses', () => {
      expect(isPaymentStatus('captured')).toBe(true);
      expect(isPaymentStatus('refunded')).toBe(true);
    });

    it('rejects unknown statuses', () => {
      expect(isPaymentStatus('settled')).toBe(false);
      expect(isPaymentStatus('')).toBe(false);
    });
  });
});
