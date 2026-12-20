import fs from 'fs';
import path from 'path';
import express from 'express';
import { env } from './config/env.js';
import { runMigrations } from './database/migrations/run.js';
import { seedMarketplace } from './database/seeds/seed.js';
import { createApp } from './app.js';

async function start() {
  const adminState = runMigrations();
  seedMarketplace();

  console.log(`[BGLCart DB] Path: ${adminState.path}`);
  console.log(`[BGLCart DB] Existed before boot: ${adminState.existedBeforeBoot}`);
  console.log(`[BGLCart DB] Super Admin status: ${adminState.adminStatus}`);
  if (adminState.adminStatus === 'missing_db_needs_setup') {
    console.log('[BGLCart DB] NOTE: No pre-existing SQLite database was found. Use the first-run Super Admin setup form in the UI or attach your existing bglcart.sqlite at server/database/bglcart.sqlite.');
  }

  const app = createApp();

  // Serve bundled React client in production or Vite middleware when client/dist isn't built
  const hasDist = fs.existsSync(path.join(env.clientDistDir, 'index.html'));
  const imagesDir = path.join(env.clientRootDir, 'src', 'assets', 'images');
  if (fs.existsSync(imagesDir)) {
    app.use('/assets/images', express.static(imagesDir));
  }

  if (env.isProd && hasDist) {
    app.use(express.static(env.clientDistDir));
    app.get(/^(?!\/api|\/uploads).*/, (_req, res) => {
      res.sendFile(path.join(env.clientDistDir, 'index.html'));
    });
  } else if (fs.existsSync(path.join(env.clientRootDir, 'index.html'))) {
    // Dynamically mount Vite dev middleware so port 3000 serves both API and React SPA
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        root: env.clientRootDir,
        configFile: path.join(env.clientRootDir, 'vite.config.js'),
        server: {
          middlewareMode: true,
          hmr: false,
          watch: process.env.DISABLE_HMR === 'true' ? null : {},
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.warn('[BGLCart] Vite middleware skipped; falling back to static dist if present.', err.message);
      if (hasDist) {
        app.use(express.static(env.clientDistDir));
        app.get(/^(?!\/api|\/uploads).*/, (_req, res) => {
          res.sendFile(path.join(env.clientDistDir, 'index.html'));
        });
      }
    }
  }

  app.listen(env.port, '0.0.0.0', () => {
    console.log(`[BGLCart Server] Running at http://localhost:${env.port}`);
  });
}

start().catch((err) => {
  console.error('[BGLCart Boot Failure]', err);
  process.exit(1);
});
