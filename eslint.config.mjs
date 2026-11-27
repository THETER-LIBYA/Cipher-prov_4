import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const nextConfigEntry = require.resolve('eslint-config-next');
const resolveFromNext = (pkg) => {
  try {
    return require(require.resolve(pkg, { paths: [path.dirname(nextConfigEntry), process.cwd()] }));
  } catch {
    return require(pkg);
  }
};

const nextPlugin = resolveFromNext('@next/eslint-plugin-next');
const tsParser = resolveFromNext('@typescript-eslint/parser');
const tsPlugin = resolveFromNext('@typescript-eslint/eslint-plugin');
const reactHooksPlugin = resolveFromNext('eslint-plugin-react-hooks');

const config = [
  {
    ignores: ['.next-dev/**', '.next/**', 'node_modules/**', 'out/**'],
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      '@next/next': nextPlugin,
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooksPlugin,
    },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
];

export default config;
