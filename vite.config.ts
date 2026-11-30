import { defineConfig } from 'vite';

export default defineConfig({
  // 哔哩哔哩 Toy 会将静态包托管在子路径下，必须使用相对路径
  base: './',
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    emptyOutDir: true,
    target: 'es2020',
  },
});
