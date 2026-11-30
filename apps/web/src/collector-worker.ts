import { collectionRetrySeconds, runCollection, runScheduler } from './lib/server/collector.ts';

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
        message.retry({ delaySeconds: collectionRetrySeconds });
      }
    }
  }
} satisfies Pick<ExportedHandler<Env>, 'scheduled' | 'queue'>;
