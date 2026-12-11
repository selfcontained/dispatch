import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type {
  Res,
  RunnerSignInEvent,
  GitHubSignInEvent,
} from "@dispatch/runner-protocol/contract";
import type { OpenHandlers } from "../handlers.js";

type EngineSource = {
  onLoginUpdate?(
    listener: (login: Res<"engine.login.start">) => void
  ): () => void;
};
type GitHubSource = {
  onLoginUpdate?(listener: (event: GitHubSignInEvent) => void): () => void;
};

/** Each connection subscribes after installing its reader; producers replay current state. */
export function signInReportHandlers(
  engines?: EngineSource,
  github?: GitHubSource
): OpenHandlers {
  return {
    "runner.signin.watch": async (_request, context) => {
      const cleanups: Array<() => void> = [];
      const decoder = new StringDecoder("utf8");
      let input = "";
      let subscribed = false;
      const send = (event: RunnerSignInEvent) => {
        if (
          !channel.destroyed &&
          !channel.push(Buffer.from(JSON.stringify(event) + "\n"))
        )
          channel.destroy();
      };
      const channel = new Duplex({
        readableHighWaterMark: 64 * 1024,
        read() {},
        write(chunk, _encoding, done) {
          input += decoder.write(Buffer.from(chunk));
          if (input.length > 256) {
            channel.destroy();
            done();
            return;
          }
          const newline = input.indexOf("\n");
          if (newline >= 0) {
            const line = input.slice(0, newline);
            input = input.slice(newline + 1);
            let message: unknown;
            try {
              message = JSON.parse(line);
            } catch {
              channel.destroy();
              done();
              return;
            }
            if (
              !subscribed &&
              message &&
              typeof message === "object" &&
              "type" in message &&
              message.type === "subscribe"
            ) {
              subscribed = true;
              const engineOff = engines?.onLoginUpdate?.((login) =>
                send({ type: "login_update", login })
              );
              if (engineOff) cleanups.push(engineOff);
              const githubOff = github?.onLoginUpdate?.(send);
              if (githubOff) cleanups.push(githubOff);
              if (channel.destroyed)
                for (const off of cleanups.splice(0)) off();
            } else channel.destroy();
          }
          done();
        },
        destroy(error, done) {
          for (const off of cleanups.splice(0)) off();
          context.signal?.removeEventListener("abort", abort);
          done(error);
        },
      });
      const abort = () => channel.destroy();
      channel.on("error", () => {});
      context.signal?.addEventListener("abort", abort, { once: true });
      if (context.signal?.aborted) channel.destroy();
      return { info: {}, channel };
    },
  };
}
