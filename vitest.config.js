const { defineConfig, configDefaults } = require('vitest/config');

module.exports = defineConfig({
  test: {
    // Agent/editor worktrees nested in the repo must not be picked up as tests.
    exclude: [...configDefaults.exclude, '.claude/**', '.antigravity/**']
  }
});
