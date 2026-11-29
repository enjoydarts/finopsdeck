import { runCollection, runScheduler } from './lib/server/collector.ts';

export default {
  async scheduled(_controller, env) {
    await runScheduler(env);
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        await runCollection(env, message.body);
        message.ack();
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
  }
} satisfies Pick<ExportedHandler<Env>, 'scheduled' | 'queue'>;
