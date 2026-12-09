import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import path from 'node:path';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

function localVercelApiPlugin() {
  return {
    name: 'local-vercel-api-middleware',
    configureServer(server: {
      middlewares: {
        use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void;
      };
      ssrLoadModule: (url: string) => Promise<Record<string, unknown>>;
    }) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? '';
        if (!url.startsWith('/api/')) {
          return next();
        }
        try {
          const apiRoot = path.resolve(process.cwd(), 'api');
          const handlersRoot = path.resolve(apiRoot, '_handlers');
          const cleanPath = url.split('?')[0].replace(/^\/api\//, '');
          const segments = cleanPath.split('/').filter((s) => s && s !== '.' && s !== '..');
          const safeRel = segments.join('/');
          const candidates = [
            path.resolve(apiRoot, `${safeRel}.ts`),
            path.resolve(handlersRoot, `${safeRel}.ts`),
            path.resolve(handlersRoot, safeRel, 'index.ts'),
          ];
          let dynamicId: string | undefined;
          let targetFile = candidates.find(
            (p) => p.startsWith(apiRoot + path.sep) && fs.existsSync(p)
          );
          if (!targetFile && segments.length >= 2) {
            const parentDir = segments.slice(0, -1).join('/');
            const dynCandidate = path.resolve(handlersRoot, parentDir, '[id].ts');
            if (dynCandidate.startsWith(handlersRoot + path.sep) && fs.existsSync(dynCandidate)) {
              targetFile = dynCandidate;
              dynamicId = segments[segments.length - 1];
            }
          }
          if (!targetFile) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }

          const chunks: Buffer[] = [];
          await new Promise<void>((resolve, reject) => {
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => resolve());
            req.on('error', reject);
          });
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody: unknown = undefined;
          if (rawBody) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = rawBody;
            }
          }

          const parsedUrl = new URL(url, 'http://localhost');
          const query: Record<string, string | string[]> = {};
          if (dynamicId) {
            query.id = dynamicId;
          }
          parsedUrl.searchParams.forEach((value, key) => {
            const prev = query[key];
            if (prev === undefined) {
              query[key] = value;
            } else if (Array.isArray(prev)) {
              prev.push(value);
            } else {
              query[key] = [prev, value];
            }
          });

          const cookies: Record<string, string> = {};
          const cookieHeader = req.headers.cookie;
          if (cookieHeader) {
            for (const part of cookieHeader.split(';')) {
              const idx = part.indexOf('=');
              if (idx > 0) {
                cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
              }
            }
          }

          const vercelReq = Object.assign(req, {
            body: parsedBody,
            query,
            cookies,
          });

          const vercelRes = Object.assign(res, {
            status(code: number) {
              res.statusCode = code;
              return vercelRes;
            },
            json(data: unknown) {
              if (!res.headersSent) {
                res.setHeader('Content-Type', 'application/json');
              }
              res.end(JSON.stringify(data));
              return vercelRes;
            },
            send(data: unknown) {
              if (typeof data === 'object' && data !== null && !Buffer.isBuffer(data)) {
                return vercelRes.json(data);
              }
              res.end(data);
              return vercelRes;
            },
          });

          const securityMod = await server.ssrLoadModule('/api/_lib/security.ts');
          const verifyGate = securityMod.verifyApiRequestGate as (
            r: unknown,
            o?: { allowImageDest?: boolean }
          ) => boolean;
          if (!verifyGate(vercelReq, { allowImageDest: cleanPath === 'media/tenor-asset' })) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
          }

          const mod = await server.ssrLoadModule(targetFile);
          const handler = mod.default as (r: unknown, s: unknown) => Promise<void> | void;
          if (typeof handler !== 'function') {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: 'Invalid API handler' }));
            return;
          }
          await handler(vercelReq, vercelRes);
        } catch (err) {
          console.error('[local-api-error]', err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Internal server error' }));
          }
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  for (const [k, v] of Object.entries(env)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
  const enableMobileHttps = process.argv.includes('--host') || env.DEV_HTTPS === 'true';
  return {
    plugins: [
      react(),
      tailwindcss(),
      ...(enableMobileHttps ? [basicSsl()] : []),
      localVercelApiPlugin(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return;
            if (id.includes('@supabase')) return 'supabase';
            if (id.includes('framer-motion')) return 'motion';
            if (id.includes('lucide-react')) return 'icons';
            if (id.includes('@noble')) return 'crypto';
            if (/[/\\](react|react-dom|scheduler|zustand)[/\\]/.test(id)) return 'react';
          },
        },
      },
    },
    server: {
      port: 5173,
      strictPort: false,
      allowedHosts: true,
    },
  };
});
