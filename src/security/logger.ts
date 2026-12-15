import { pino, type DestinationStream } from "pino";
// Never pass arbitrary messages, provider payloads or errors to Pino.
const events = [
  "startup",
  "shutdown",
  "config_invalid",
  "provider_error",
] as const;
type EventName = (typeof events)[number];
export function createLogger(output: DestinationStream = process.stdout) {
  const logger = pino({ base: null }, output);
  return (event: EventName, details?: { status?: number }) => {
    if (!events.includes(event)) throw new Error("Unsupported log event");
    const status = details?.status;
    const fields =
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
        ? { event, status }
        : { event };
    if (event === "config_invalid" || event === "provider_error")
      logger.error(fields);
    else logger.info(fields);
  };
}
