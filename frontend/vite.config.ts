import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // In development, send API calls to the FastAPI server.
  server: { proxy: { '/api': 'http://localhost:8000' } },
})
