import { CONTRACT_RUNTIME } from '../core/contracts/runtime.js';
import { transpile } from './typescript.js';

describe('the generated event validator', () => {
  test('counts an emoji as one character', () => {
    const module = { exports: {} as Record<string, any> };
    new Function('exports', 'module', transpile(CONTRACT_RUNTIME).code)(module.exports, module);
    const check = (value: string, limits: object) => module.exports['check']({ root: { k: 'type', t: 'string', ...limits }, defs: {} }, value);
    expect(check('\u{1F600}\u{1F600}', { maxLen: 2 })).toBeUndefined();
    expect(check('\u{1F600}', { minLen: 2 })).toContain('at least 2 characters');
    expect(check('abc', { maxLen: 2 })).toContain('at most 2 characters');
  });
});
