import type { Pool } from "pg";

/** Model process death without allowing its suspended SQL continuations to run. */
export function controllerDatabase(pool: Pool) {
  let dead = false;
  const pending = new Set<Promise<void>>();
  const abandoned = new Promise<never>(() => {});
  const database = new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "query") return Reflect.get(target, property, receiver);
      return (...args: unknown[]) => {
        if (dead) return abandoned;
        const query = Reflect.apply(target.query, target, args);
        const finished = Promise.resolve(query).then(
          () => {},
          () => {}
        );
        pending.add(finished);
        void finished.then(() => pending.delete(finished));
        return Promise.resolve(query).then(
          (result) => (dead ? abandoned : result),
          (error) => {
            if (dead) return abandoned;
            throw error;
          }
        );
      };
    },
  });
  return {
    database,
    kill() {
      dead = true;
      // PostgreSQL can finish an already submitted statement after process death.
      // Wait for that boundary before a replacement reads its recovery cursor.
      return Promise.all([...pending]).then(() => {});
    },
  };
}
