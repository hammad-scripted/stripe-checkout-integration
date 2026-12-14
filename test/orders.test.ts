import { describe, expect, it } from 'vitest';
import { canTransition } from '../src/orders.js';

describe('order state machine', () => {
  it('allows the happy path', () => {
    expect(canTransition('pending', 'paid')).toBe(true);
    expect(canTransition('paid', 'refunded')).toBe(true);
  });

  it('never downgrades a paid order when a late "expired" event arrives', () => {
    expect(canTransition('paid', 'expired')).toBe(false);
    expect(canTransition('paid', 'pending')).toBe(false);
  });

  it('lets a failed delayed payment succeed later', () => {
    expect(canTransition('failed', 'paid')).toBe(true);
  });

  it('treats expired and refunded as final', () => {
    expect(canTransition('expired', 'paid')).toBe(false);
    expect(canTransition('refunded', 'paid')).toBe(false);
  });
});
