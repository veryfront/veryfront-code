import { types as nodeUtilTypes } from "node:util";

/** Capture the native predicate before project code can replace it. */
export const isProxy = nodeUtilTypes.isProxy;
