// The offline workerd harness supplies the pinned list and the clock.
import { loadPsl } from "@domains/names";
import { fail, finish, json } from "../src/answer.ts";
import { NewQueryError, parseNewQuery } from "../src/routes/new-query.ts";

export default {
  async fetch(request: Request, env: { PSL: string; NOW: number }): Promise<Response> {
    const psl = await loadPsl(env.PSL);
    try {
      return finish(request.method, json(200, parseNewQuery(request, psl, env.NOW)));
    } catch (error) {
      if (!(error instanceof NewQueryError)) throw error;
      return finish(request.method, fail(error.status, error.reason, error.message));
    }
  },
};
