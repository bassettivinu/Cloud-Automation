import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 80, // Change this to 443 for HTTPS
    host: true, // Allow external connections
  },
})
