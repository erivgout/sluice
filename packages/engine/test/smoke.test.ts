import { describe, expect, it } from 'vitest';
import { ENGINE_PROTOCOL_VERSION } from '../src/index';

describe('engine package wiring', () => {
  it('resolves through the workspace', () => {
    expect(ENGINE_PROTOCOL_VERSION).toBe(1);
  });
});
