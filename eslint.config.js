import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules/**', 'lib/**', 'out/**', 'cache/**', 'evidence/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['cli/**/*.ts', 'demo/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
);
