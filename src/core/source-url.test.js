import { describe, it, expect } from 'vitest';
const { validateSourceUrl } = require('./source-url');

describe('validateSourceUrl', () => {
  it('accepts common git URLs', () => {
    for (const url of [
      'https://github.com/anthropics/skills',
      'https://github.com/anthropics/skills.git',
      'http://example.com/repo.git',
      'ssh://git@github.com/owner/repo.git',
      'git://example.com/repo.git',
      'git@github.com:owner/repo.git',
      'file:///tmp/upstream.git'
    ]) {
      expect(validateSourceUrl(url), url).toBeNull();
    }
  });

  it('rejects remote helpers, option injection and junk', () => {
    for (const url of [
      '', '  ', ' https://x/y', 'ext::sh -c touch% /tmp/pwned', 'fd::3', '--upload-pack=touch /tmp/x',
      '-oProxyCommand=x:repo', 'https://exa mple.com/r', 'https://x/r\u001b]52;c;x\u0007',
      'git+https://github.com/a/b', 'ftp://example.com/r', 'just-a-word', 'https://-x.com/r'
    ]) {
      expect(validateSourceUrl(url), JSON.stringify(url)).toEqual(expect.any(String));
    }
  });
});
