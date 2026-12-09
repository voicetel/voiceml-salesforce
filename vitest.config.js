import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['tests/**/*.test.js'],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html'],
            include: ['src/**/*.js', 'server/**/*.js'],
            exclude: ['server/index.js', 'src/main.js', 'src/login.js'],
        },
    },
});
