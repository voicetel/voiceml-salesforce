import { defineConfig } from 'vite';

export default defineConfig({
    appType: 'mpa',
    build: {
        rollupOptions: {
            input: {
                connector: new URL('./index.html', import.meta.url).pathname,
                login: new URL('./login.html', import.meta.url).pathname,
                messages: new URL('./messages.html', import.meta.url).pathname,
                utility: new URL('./utility.html', import.meta.url).pathname,
            },
        },
    },
    server: {
        host: '127.0.0.1',
        port: 8080,
        strictPort: true,
        proxy: {
            '/api': 'http://127.0.0.1:3030',
        },
    },
});
