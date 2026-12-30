import bank from "./bank.wasm"
import { hemo } from "hemo"

const { Instance, worker } = hemo(bank)
export { Instance }

export default {
  ...worker,
  // Whatever is outside the model listens to a queue. This one gets every event of every account, maybe twice.
  queue(batch) {
    for (const { body } of batch.messages) console.log(JSON.stringify({ audit: `${body.meta.stream} ${body.meta.seq}` }))
  },
}
