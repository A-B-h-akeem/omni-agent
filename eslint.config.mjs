import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'out/**', 'out-test/**', 'node_modules/**', 'media/vendor/**', '.vscode-test/**'] },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    rules: {
      // The model/tool boundary is JSON from LLMs; `any` there is deliberate.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      '@typescript-eslint/no-require-imports': 'off',
      'no-constant-condition': ['error', { checkLoops: false }],
      eqeqeq: ['error', 'smart'],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['media/*.js', 'test/vscode/*.js', 'test/fixtures/**/*.js', 'esbuild.mjs'],
    languageOptions: {
      globals: { window: 'readonly', document: 'readonly', console: 'readonly', require: 'readonly', module: 'writable', process: 'readonly', __dirname: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', fetch: 'readonly', Blob: 'readonly', URL: 'readonly', Image: 'readonly', FileReader: 'readonly', AudioContext: 'readonly', OfflineAudioContext: 'readonly', AudioBuffer: 'readonly', customElements: 'readonly', getComputedStyle: 'readonly', requestAnimationFrame: 'readonly', MediaRecorder: 'readonly', performance: 'readonly', Audio: 'readonly', Event: 'readonly', exports: 'writable' },
    },
    rules: { '@typescript-eslint/ban-ts-comment': 'off', '@typescript-eslint/no-require-imports': 'off', '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }], 'no-eval': 'error', 'no-new-func': 'error' },
  },
);
