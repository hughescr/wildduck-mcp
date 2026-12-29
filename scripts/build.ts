import { chmod, mkdir, rm, utimes } from 'node:fs/promises';

const files = ['dist/handler.mjs', 'dist/handler.mjs.map'];

await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/handler.ts'], outdir: 'dist', target: 'node', format: 'esm', naming: 'handler.mjs', sourcemap: 'external', minify: true });
if (!result.success) {
    throw new AggregateError(result.logs, 'Lambda build failed');
}

// The deployment names the zip by its sha256, so the same source must give the same bytes: the
// zip records file times (as local time) and modes, and adding to an existing archive keeps its
// old entries. Lambda needs files that everyone may read, whatever the umask of the build is.
const fixedTime = new Date('2000-01-01T00:00:00Z');
await Promise.all(files.map(async (file) => {
    await chmod(file, 0o644);
    await utimes(file, fixedTime, fixedTime);
}));
await rm('dist/function.zip', { force: true });
const archive = Bun.spawn(['zip', '-q', '-j', '-X', 'dist/function.zip', ...files], { stdout: 'inherit', stderr: 'inherit', env: { ...process.env, TZ: 'UTC' } });
if (await archive.exited !== 0) {
    throw new Error('Creating the Lambda deployment zip failed');
}
