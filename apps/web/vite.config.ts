import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, defineConfig } from 'vite';

const cloudflare = adapter({ platformProxy: { remoteBindings: false } });

export default defineConfig({
  plugins: [
    tailwindcss(),
    {
      name: 'finopsdeck-mcp-protocol',
      apply: 'build',
      applyToEnvironment: (environment) => environment.name === 'ssr',
      buildStart() {
        this.emitFile({ type: 'chunk', fileName: 'mcp-oauth-protocol.js', preserveSignature: 'strict',
          id: fileURLToPath(new URL('./src/mcp-oauth-protocol.ts', import.meta.url)) });
      }
    },
    sveltekit({
      compilerOptions: { runes: true },
      alias: { $lib: 'src/lib' },
      adapter: {
        ...cloudflare,
        async adapt(builder) {
          await cloudflare.adapt(builder);
          const directory = join(builder.getBuildDirectory('cloudflare'), 'worker');
          const configPath = join(directory, 'wrangler.json');
          await chmod(join(directory, '.dev.vars'), 0o600).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          const config = JSON.parse(await readFile(configPath, 'utf8'));
          const entry = JSON.stringify(`./${config.main}`);

          await build({
            configFile: false,
            envDir: false,
            publicDir: false,
            logLevel: 'warn',
            build: {
              outDir: directory,
              emptyOutDir: false,
              lib: {
                entry: fileURLToPath(new URL('./src/collector-worker.ts', import.meta.url)),
                formats: ['es'],
                fileName: 'collector'
              }
            }
          });

          await writeFile(join(directory, 'finopsdeck.js'),
            `import web from ${entry};\nimport collector from './collector.js';\nimport { oauthProtocol } from './server/mcp-oauth-protocol.js';\nexport * from ${entry};\nexport default { ...web, ...collector, fetch(request, env, ctx) { return oauthProtocol(request, env, ctx, () => web.fetch(request, env, ctx)); } };\n`);
          config.main = 'finopsdeck.js';
          await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
        }
      },
      csp: { mode: 'auto', directives: { 'default-src': ['self'], 'script-src': ['self'], 'style-src': ['self', 'unsafe-inline'], 'frame-ancestors': ['none'], 'form-action': ['self'] } }
    })
  ],
  server: { fs: { deny: ['.env*', '.dev.vars*', '**/.git/**', '**/.finopsdeck/**', '**/.wrangler/**', '*.{key,pem,p12}'] } }
});
