import type { ServiceObservations } from "./service_observations.ts";
import type { GatewayResult } from "./ui/monitor_types.ts";

// Only publish while holding the exclusive receiver reservation. A waiting
// supervisor can be replaced and may only stop its own last observation.
export function connectionObservation(observations: ServiceObservations) {
  let last: ReturnType<ServiceObservations["watch"]> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let state: GatewayResult = "gatewayConnecting";
  const write = (result: GatewayResult | "unavailable", grace = 0) => {
    const watch = observations.watch(
      "discordGateway",
      Math.min(2147483647, 60000 + grace),
    );
    if (watch.start()(result)) last = watch;
  };
  function record(next: GatewayResult) {
    state = next;
    write(state);
  }
  function end() {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }
  return {
    start() {
      end();
      record("gatewayConnecting");
      timer = setInterval(() => write(state), 30000);
    },
    record,
    finish(
      result: "gatewayWaiting" | "gatewayDenied" | "unavailable" | undefined,
      grace = 0,
    ) {
      end();
      if (result) write(result, grace);
      if (result !== "gatewayWaiting") last?.stop();
    },
    stop() {
      end();
      last?.stop();
    },
  };
}
