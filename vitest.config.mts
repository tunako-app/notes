import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not esbuild) so `emitDecoratorMetadata` works: Nest resolves constructor injection from it.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2022',
      },
    }),
  ],
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    // One real stack (Postgres, NATS, OpenFGA), each file owns its own database and store.
    fileParallelism: false,
  },
});
