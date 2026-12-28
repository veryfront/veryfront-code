import { serverLogger } from "#veryfront/utils";
import { serializeProps as serialize } from "../serializable-props.ts";
export { isSafeSerializedPropName, stringifyProps } from "../serializable-props.ts";

const logger = serverLogger.component("rsc");

export function serializeProps(props: Record<string, unknown>): Record<string, unknown> {
  return serialize(props, (message) => logger.warn(message));
}
