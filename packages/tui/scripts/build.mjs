// Bundles src/tui.tsx to dist/tui.js: one file. The JSX is compiled for OpenTUI (babel-preset-solid, universal output into
// @opentui/solid), and OpenCode's own copies of the UI libraries stay external: it resolves them when it loads the plugin.
import { transformAsync } from '@babel/core';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

const solid = {
  name: 'solid-opentui',
  setup(b) {
    b.onLoad({ filter: /\.tsx$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      const result = await transformAsync(source, {
        filename: args.path,
        babelrc: false,
        configFile: false,
        presets: [
          ['babel-preset-solid', { moduleName: '@opentui/solid', generate: 'universal' }],
          ['@babel/preset-typescript', { isTSX: true, allExtensions: true }],
        ],
      });
      return { contents: result?.code ?? '', loader: 'js' };
    });
  },
};

await build({
  entryPoints: ['src/tui.tsx'],
  outfile: 'dist/tui.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  plugins: [solid],
  external: ['@opencode/plugin/tui', '@opencode/plugin', '@opentui/solid', '@opentui/core', 'solid-js', 'solid-js/*', '@opentui/solid/*', 'node:*'],
  logLevel: 'info',
});
