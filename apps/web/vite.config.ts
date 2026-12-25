import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // `npm run web:dev` with the stack running: API calls go to Caddy's local port.
  server: { proxy: { '/api': 'http://127.0.0.1:3000' } },
});
