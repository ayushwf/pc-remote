// ESLint flat config for the whole monorepo: type-aware TypeScript rules everywhere,
// React hooks rules for the phone app. Run with `npm run lint` (zero warnings allowed).
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/dev-dist/',
    '**/release/',
    '**/coverage/',
    'agent/.check/',
    'server/src/generated/',
    'server/test/.tmp/',
  ]),
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
      parserOptions: {
        // Each file is checked with the nearest tsconfig.json (every package has one).
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Async functions without `await` are fine (Fastify plugins, interface implementations);
      // the rules that catch real promise bugs (no-floating-promises, no-misused-promises) stay on.
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    // Browser code: the phone app and the agent's renderer windows.
    files: ['web/src/**/*.{ts,tsx}', 'web/test/**/*.{ts,tsx}', 'web/public/**/*.js', 'agent/src/renderer/**/*.ts', 'agent/src/preload/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['web/**/*.{ts,tsx}'],
    ...reactHooks.configs.flat.recommended,
  },
  {
    // Tests: vitest's asymmetric matchers (expect.any, expect.stringContaining) are typed `any`,
    // and asserting on mocked methods (expect(obj.method).toHaveBeenCalled()) is intended.
    files: ['**/test/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    // Command-line scripts print progress on purpose.
    files: ['scripts/**', 'e2e/**', 'agent/scripts/**', 'server/scripts/**'],
    rules: { 'no-console': 'off' },
  },
  {
    // Plain JavaScript files (build scripts, this config) are not part of a TypeScript project.
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
