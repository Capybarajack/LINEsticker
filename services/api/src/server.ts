import Fastify from 'fastify';

const app = Fastify({ logger: true });
const port = Number(process.env.API_PORT ?? 8787);

app.get('/health', async () => {
  return {
    status: 'ok',
    service: 'api',
    timestamp: new Date().toISOString(),
  };
});

app.get('/ready', async () => {
  // Phase 0: shallow readiness. Deep checks (redis/postgres/minio/rembg) in Phase 1.
  return {
    status: 'ready',
    checks: {
      process: 'ok',
    },
  };
});

app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
