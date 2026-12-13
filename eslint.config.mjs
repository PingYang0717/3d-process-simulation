import tseslint from 'typescript-eslint';
import hooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'bench/results'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      // 熱迴圈（如 labelBrick）與示範資料刻意用逗號運算式；不為了過檢查改核心寫法
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
  {
    // react-hooks 只管畫面層；套到 src/core/ 會把 useBuf 這類名稱誤判成 hook
    files: ['src/pages/**', 'src/ui/**'],
    plugins: { 'react-hooks': hooks },
    rules: hooks.configs.recommended.rules,
  },
  {
    // 分層：核心不得依賴畫面
    files: ['src/core/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '(^|/)(pages|ui)(/|$)', message: 'src/core/ 不得 import src/pages/ 或 src/ui/' },
          ],
        },
      ],
    },
  },
  {
    // 分層：store 是最底層，不得依賴 struct、edit、mesh、worker
    files: ['src/core/store/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '(^|/)(pages|ui)(/|$)', message: 'src/core/ 不得 import src/pages/ 或 src/ui/' },
            { regex: '(^|/)(struct|edit|mesh|worker)(/|$)', message: 'src/core/store/ 不得 import struct、edit、mesh、worker' },
          ],
        },
      ],
    },
  },
  {
    // 分層：struct、mesh 不得依賴 edit（共用的型別放 core/types.ts 或 core/store/）
    files: ['src/core/struct/**', 'src/core/mesh/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '(^|/)(pages|ui)(/|$)', message: 'src/core/ 不得 import src/pages/ 或 src/ui/' },
            { regex: '(^|/)edit(/|$)', message: 'src/core/struct/、src/core/mesh/ 不得 import edit/；共用的型別放 core/types.ts 或 core/store/' },
          ],
        },
      ],
    },
  },
);
