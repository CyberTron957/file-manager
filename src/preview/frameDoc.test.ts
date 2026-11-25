import { describe, expect, it } from 'vitest';
import { framedDocument, isPinchMessage, PINCH_FORWARDER } from './frameDoc';

describe('framed preview documents', () => {
  it('puts the base and forwarder first in an existing head', () => {
    const out = framedDocument('<html><head><title>x</title></head><body>hi</body></html>', 'asset://localhost/d/');
    expect(out).toBe(`<html><head><base href="asset://localhost/d/">${PINCH_FORWARDER}<title>x</title></head><body>hi</body></html>`);
  });

  it('adds a head when there is none, and copes with a bare fragment', () => {
    expect(framedDocument('<html lang="en"><body>x</body></html>', null))
      .toBe(`<html lang="en"><head>${PINCH_FORWARDER}</head><body>x</body></html>`);
    expect(framedDocument('<p>x</p>', null)).toBe(`${PINCH_FORWARDER}<p>x</p>`);
  });

  it('escapes the base URL', () => {
    expect(framedDocument('<head></head>', 'a"b&c')).toContain('<base href="a&quot;b&amp;c">');
  });

  it('recognises only its own messages', () => {
    expect(isPinchMessage({ __pz: 'change', v: 1.2 })).toBe(true);
    expect(isPinchMessage({ type: 'other' })).toBe(false);
    expect(isPinchMessage(null)).toBe(false);
    expect(isPinchMessage('x')).toBe(false);
  });
});
